import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { firstBriefPrompt, stallPrompt, wakePrompt } from "./prompts.ts";
import { isQuotaError, runPiAgent, summarizeToolCall } from "./runner.ts";
import { BoardStore, boardDigest, MAIN, nowTs, parseChannels, parseMentions, parseTargets, type Viewer } from "./store.ts";
import {
	emptyUsage,
	type MemberRole,
	type MemberState,
	type SwarmMember,
	type SwarmMeta,
	type SwarmPost,
	type Usage,
	type WakeMode,
} from "./types.ts";

type AnyCtx = any;

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const CHANNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** Names the board reserves for itself. */
const RESERVED = new Set(["all", "everyone", "swarm", "coordinator", "user", "you", MAIN]);

/** Wall-clock budget for a whole swarm, from creation. The coordinator is told to wrap up when it runs out. */
const DEFAULT_BUDGET_MS = 40 * 60_000;

/** How long the whole swarm must be quiet before the stall nudge. */
const DEFAULT_QUIET_MS = 120_000;

/** A member posting faster than this is flooding the board. */
const MIN_POST_GAP_MS = 800;

/**
 * Swarm state lives inside the workspace, so a `git add -A` by a member would drag board files
 * and other members' working copies into a commit. Add a local exclude (not the user's .gitignore).
 */
function ensureGitExcluded(cwd: string): void {
	const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, encoding: "utf8" });
	if (inside.status !== 0 || inside.stdout.trim() !== "true") return;
	const excludes = spawnSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd, encoding: "utf8" });
	if (excludes.status !== 0) return;
	const excludePath = excludes.stdout.trim();
	if (!excludePath) return;
	const absolute = excludePath.startsWith("/") ? excludePath : join(cwd, excludePath);
	try {
		const body = existsSync(absolute) ? readFileSync(absolute, "utf8") : "";
		if (/^\.pi\/swarm\/?$/m.test(body)) return;
		const suffix = body.endsWith("\n") || body === "" ? "" : "\n";
		writeFileSync(absolute, `${body}${suffix}.pi/swarm/\n`, "utf8");
	} catch {
		// A read-only .git is not worth failing a swarm for; ".pi/swarm/" in .gitignore still works.
	}
}

const WORKER_TOOLS = ["read", "grep", "find", "ls", "bash", "edit", "write", "swarm_worker"];

export const COORDINATOR_TOOLS = ["swarm", "post_message", "read_board", "swarm_wait"];

export interface AddMemberInput {
	name: string;
	brief: string;
	role?: MemberRole;
	model?: string;
	thinking?: string;
	group?: string;
	channels?: string[];
	wakeMode?: WakeMode;
	workspace?: "inherit" | "share" | "branch";
	fork?: string;
}

/**
 * Workers default to `medium` thinking when the coordinator runs `high`/`xhigh`, cutting worker
 * turn latency 2–3x while keeping high-level planning sharp. Override globally with
 * `PI_SWARM_WORKER_THINKING` or per member via `add{thinking}`.
 */
export function resolveWorkerThinking(memberThinking?: string, swarmThinking?: string): string | undefined {
	const explicit = memberThinking?.trim();
	if (explicit) return explicit;
	const env = process.env.PI_SWARM_WORKER_THINKING?.trim();
	if (env) return env;
	const base = swarmThinking?.trim().toLowerCase();
	if (base === "high" || base === "xhigh") return "medium";
	return swarmThinking?.trim() || undefined;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function clip(text: string, max: number): string {
	const flat = text.trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 45s · 12m30s · 1h05m — short enough to sit in a status line. */
export function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return seconds % 60 ? `${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return minutes % 60 ? `${hours}h${String(minutes % 60).padStart(2, "0")}m` : `${hours}h`;
}

/** `2 working · 3 parked` — the widget line counts, in the pane's vocabulary. */
function memberBits(members: SwarmMember[]): string[] {
	const words: Record<MemberState, string> = { working: "working", waiting: "parked", stopped: "stopped", killed: "killed" };
	const counts = new Map<MemberState, number>();
	for (const m of members) counts.set(m.state, (counts.get(m.state) ?? 0) + 1);
	const order: MemberState[] = ["working", "waiting", "stopped", "killed"];
	const bits: string[] = [];
	for (const state of order) {
		const n = counts.get(state) ?? 0;
		if (n) bits.push(`${n} ${words[state]}`);
	}
	return bits.length ? bits : ["no members"];
}

export interface WaitResult {
	reason: "posts" | "idle" | "timeout" | "aborted";
	posts: SwarmPost[];
	detail?: string;
}

export class SwarmManager {
	private store: BoardStore | null = null;
	private ctx: AnyCtx | undefined;
	private runs = new Map<string, { stop: () => void; startedAt: number }>();
	private ringing = new Map<string, { timer: NodeJS.Timeout; reason: string }>();
	private lastPostAt = new Map<string, number>();
	private memberEvents = new Map<string, { ts: number; label: string }[]>();
	private webUrl: string | undefined;
	private syncTimer?: NodeJS.Timeout;
	private tickTimer?: NodeJS.Timeout;
	private boardWatcher?: FSWatcher;
	private watchDebounce?: NodeJS.Timeout;
	private listeners = new Set<() => void>();
	private savedTools: string[] | null = null;
	private lastSignature = "";

	constructor(
		private pi: any,
		private extensionEntry: string,
	) {}

	// ---------------------------------------------------------------- lifecycle

	get swarm(): SwarmMeta | null {
		return this.store?.meta ?? null;
	}

	get posts(): SwarmPost[] {
		return this.store?.posts ?? [];
	}

	get head(): number {
		return this.store?.head() ?? 0;
	}

	get active(): boolean {
		return this.store?.meta.status === "active";
	}

	get activeRuns(): number {
		return this.runs.size;
	}

	get webDashboardUrl(): string | undefined {
		return this.webUrl;
	}

	setWebUrl(url: string | undefined): void {
		this.webUrl = url;
		this.refresh(true);
	}

	recentEvents(name: string): { ts: number; label: string }[] {
		return this.memberEvents.get(name.toLowerCase()) ?? [];
	}

	private recordEvent(name: string, label: string): void {
		const key = name.toLowerCase();
		const list = this.memberEvents.get(key) ?? [];
		const clean = clip(label.replace(/\s+/g, " "), 120);
		if (!clean) return;
		const last = list[list.length - 1];
		if (last && last.label === clean && Date.now() - last.ts < 1500) return;
		list.push({ ts: nowTs(), label: clean });
		if (list.length > 16) list.splice(0, list.length - 16);
		this.memberEvents.set(key, list);
	}

	member(name: string | undefined): SwarmMember | undefined {
		return name && this.store ? this.store.member(name) : undefined;
	}

	attach(ctx: AnyCtx): void {
		this.ctx = ctx;
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// a broken pane must not break the swarm
			}
		}
	}

	private signature(): string {
		if (!this.store) return "none";
		const states = this.store.meta.members.map((m) => `${m.name}:${m.state}:${m.pendingSeq ?? ""}:${m.activity ?? ""}`).join("|");
		return `${this.store.meta.status}|${this.store.posts.length}|${this.runs.size}|${states}`;
	}

	private chrome(): void {
		const ctx = this.ctx;
		const meta = this.swarm;
		if (!ctx?.hasUI) return;
		try {
			if (!meta) {
				ctx.ui.setWidget("pi-swarm", undefined);
				ctx.ui.setStatus("pi-swarm", undefined);
				return;
			}
			const working = meta.members.filter((m) => m.state === "working").length;
			const last = this.posts[this.posts.length - 1];
			const bits = memberBits(meta.members);
			const elapsed = duration(Date.now() - meta.createdAt);
			const budget = duration(meta.monitor.budgetMs ?? DEFAULT_BUDGET_MS);
			bits.push(`${elapsed}/${budget}`);
			if (last) bits.push(`last @${last.from}`);
			if (this.webUrl) bits.push(`web ${this.webUrl}`);
			ctx.ui.setStatus("pi-swarm", `swarm ${working}/${meta.members.length}`);
			ctx.ui.setWidget("pi-swarm", (tui: any, theme: any) => {
				const Text = tui?.Text;
				const line = `${theme.fg("accent", "◎")} ${theme.bold(meta.title)} ${theme.fg("muted", `· ${bits.join(" · ")} · board #${this.posts.length}`)}`;
				if (Text) return new Text(line);
				return { render: () => [line], handleInput() {}, invalidate() {} };
			});
		} catch {
			// chrome is best-effort
		}
	}

	private refresh(force = false): void {
		const sig = this.signature();
		if (!force && sig === this.lastSignature) return;
		this.lastSignature = sig;
		this.chrome();
		this.emit();
	}

	private schedulePoll(): void {
		if (this.watchDebounce) return;
		this.watchDebounce = setTimeout(() => {
			this.watchDebounce = undefined;
			this.poll();
		}, 40);
		this.watchDebounce.unref?.();
	}

	private startTimers(): void {
		this.stopTimers();
		this.syncTimer = setInterval(() => this.poll(), 2500);
		this.syncTimer.unref?.();
		this.tickTimer = setInterval(() => this.tick(), 15_000);
		this.tickTimer.unref?.();
		const dir = this.store?.meta.dir;
		if (dir && existsSync(dir)) {
			try {
				this.boardWatcher = watch(dir, (_event, filename) => {
					if (!filename || String(filename) === "board.jsonl") this.schedulePoll();
				});
				this.boardWatcher.on("error", () => {
					// Fallback timer continues polling if fs.watch errors.
				});
				this.boardWatcher.unref?.();
			} catch {
				// fs.watch is best-effort; fallback timer still covers polling.
			}
		}
	}

	private stopTimers(): void {
		if (this.syncTimer) clearInterval(this.syncTimer);
		if (this.tickTimer) clearInterval(this.tickTimer);
		if (this.watchDebounce) clearTimeout(this.watchDebounce);
		if (this.boardWatcher) {
			try {
				this.boardWatcher.close();
			} catch {
				// ignore
			}
		}
		this.syncTimer = undefined;
		this.tickTimer = undefined;
		this.watchDebounce = undefined;
		this.boardWatcher = undefined;
		for (const entry of this.ringing.values()) clearTimeout(entry.timer);
		this.ringing.clear();
	}

	dispose(): void {
		this.stopTimers();
		for (const run of this.runs.values()) run.stop();
		this.runs.clear();
	}

	// ------------------------------------------------------------------ swarm

	async create(task: string, ctx: AnyCtx, options: { title?: string; maxActive?: number } = {}): Promise<SwarmMeta> {
		if (this.swarm && this.swarm.status === "active") {
			throw new Error(`a swarm is already active ("${this.swarm.title}"). Finish it with swarm{action:"finish"}, or /swarm-stop first.`);
		}
		const cwd = ctx.cwd;
		const id = `s${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}${Math.random().toString(36).slice(2, 6)}`;
		const dir = join(cwd, ".pi", "swarm", id);
		ensureGitExcluded(cwd);
		const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const meta: SwarmMeta = {
			version: 2,
			id,
			title: options.title?.trim() || clip(task.split("\n")[0] ?? "swarm", 60),
			task: task.trim(),
			cwd,
			dir,
			createdAt: nowTs(),
			updatedAt: nowTs(),
			status: "active",
			ownerSessionId: String(ctx.sessionManager?.getSessionId?.() ?? ""),
			model,
			thinking: ctx.thinkingLevel,
			maxActive: Math.max(1, Math.min(16, options.maxActive ?? 8)),
			channels: [{ name: MAIN, topic: "everything the whole swarm needs", createdAt: nowTs() }],
			monitor: { quietMs: DEFAULT_QUIET_MS, lastNudgeAt: 0, budgetMs: DEFAULT_BUDGET_MS },
			members: [],
		};
		this.store = new BoardStore(meta);
		this.store.save();
		this.store.append({ from: "user", kind: "task", text: task.trim(), mentions: [], channel: MAIN });

		if (!this.savedTools) this.savedTools = this.pi.getActiveTools?.() ?? [];
		this.activateCoordinatorTools();
		this.attach(ctx);
		this.startTimers();
		this.refresh(true);
		await this.ensureCoordinatorTurn("Swarm created.");
		return meta;
	}

	private activateCoordinatorTools(): void {
		try {
			const current = this.pi.getActiveTools?.() ?? [];
			const merged = [...current];
			for (const name of COORDINATOR_TOOLS) if (!merged.includes(name)) merged.push(name);
			this.pi.setActiveTools?.(merged);
		} catch {
			// tool activation is best-effort; tools also work when explicitly requested
		}
	}

	private restoreTools(): void {
		if (this.savedTools === null) return;
		try {
			this.pi.setActiveTools?.(this.savedTools);
		} catch {
			// ignore
		}
		this.savedTools = null;
	}

	replaceStore(store: BoardStore): void {
		this.store = store;
	}

	loadFromDisk(ownerSessionId: string): SwarmMeta | null {
		const cwd = this.ctx?.cwd;
		if (!cwd) return null;
		const root = join(cwd, ".pi", "swarm");
		if (!existsSync(root)) return null;
		const candidates = readdirSync(root)
			.filter((entry) => existsSync(join(root, entry, "swarm.json")))
			.map((entry) => BoardStore.open(join(root, entry)))
			.filter((s): s is BoardStore => Boolean(s))
			.filter((s) => s.meta.status === "active" && s.meta.ownerSessionId === ownerSessionId)
			.sort((a, b) => b.meta.createdAt - a.meta.createdAt);
		const store = candidates[0];
		if (!store) return null;
		this.store = store;
		for (const member of store.meta.members) {
			if (member.state === "working") {
				member.state = "stopped";
				member.activity = "sleeping (pi restarted)";
			}
		}
		store.save();
		this.activateCoordinatorTools();
		this.startTimers();
		this.refresh(true);
		return store.meta;
	}

	// --------------------------------------------------------------- channels

	createChannel(name: string, topic?: string): string {
		const store = this.requireStore();
		const channel = name.trim().replace(/^#/, "");
		if (!CHANNEL_NAME_RE.test(channel)) throw new Error(`invalid channel name "${name}": letters, digits, - and _ (max 32).`);
		if (RESERVED.has(channel.toLowerCase())) throw new Error(`channel name "${channel}" is reserved.`);
		if (store.channelExists(channel)) throw new Error(`channel #${channel} already exists.`);
		store.meta.channels.push({ name: channel, topic: topic?.trim() || undefined, createdAt: nowTs() });
		store.save();
		this.refresh(true);
		const topicText = topic?.trim() ? ` — ${topic.trim()}` : "";
		return `Created #${channel}${topicText}. Members are always in #${MAIN}; add a member with channels:["${channel}"] and its posts land there by default.`;
	}

	listChannels(): string {
		const store = this.requireStore();
		const rows = store.meta.channels.map((c) => `#${c.name}${c.topic ? ` — ${c.topic}` : ""}`);
		if (!rows.some((r) => r.startsWith(`#${MAIN}`))) rows.unshift(`#${MAIN} — everything the whole swarm needs`);
		return `Channels (${rows.length}):\n${rows.map((r) => `  ${r}`).join("\n")}`;
	}

	private resolveChannels(names: string[] | undefined): { channels: string[]; homeChannel: string } {
		const store = this.requireStore();
		const wanted = (names ?? []).map((n) => n.trim().replace(/^#/, "")).filter(Boolean);
		for (const name of wanted) {
			if (!store.channelExists(name)) {
				const active = store.meta.channels.map((c) => `#${c.name}`).join(", ");
				throw new Error(`#${name} is not a channel of this swarm (active channels: ${active}).`);
			}
		}
		const channels = [MAIN, ...wanted.filter((n) => n.toLowerCase() !== MAIN)];
		const home = channels.find((c) => c.toLowerCase() !== MAIN) ?? MAIN;
		return { channels, homeChannel: home };
	}

	// ----------------------------------------------------------------- members

	async addMember(input: AddMemberInput, ctx?: AnyCtx): Promise<SwarmMember> {
		const store = this.requireStore();
		if (ctx) this.attach(ctx);
		const name = input.name.trim().replace(/^@/, "");
		if (!NAME_RE.test(name)) throw new Error(`invalid member name "${input.name}": use letters, digits, - and _ (max 32).`);
		if (RESERVED.has(name.toLowerCase())) throw new Error(`"${name}" is reserved by the board.`);
		const existing = store.member(name);
		if (existing) {
			throw new Error(
				existing.state === "killed"
					? `@${name} was killed and cannot be revived; add a new worker instead.`
					: `name already used in this swarm (@${name} is ${existing.state}).`,
			);
		}
		const role: MemberRole = input.role ?? "worker";
		const { channels, homeChannel } = this.resolveChannels(input.channels);
		const sessionId = `swarm-${store.meta.id}-${name.toLowerCase()}`.replace(/[^A-Za-z0-9._-]/g, "-");
		const member = store.addMember({
			name,
			role,
			brief: input.brief.trim(),
			group: input.group?.trim() || undefined,
			model: input.model?.trim() || undefined,
			thinking: input.thinking?.trim() || undefined,
			sessionId,
			wakeMode: input.wakeMode ?? "mentions",
			channels,
			homeChannel,
			lastReadSeq: store.head(),
		});

		if (input.workspace === "share" || input.workspace === "branch") {
			const created = this.createWorktree(member);
			if (created) {
				member.worktree = created.path;
				member.branch = created.branch;
			}
		}

		const forked = input.fork ? this.forkConversation(input.fork, member, store) : null;
		if (forked) member.forkedFrom = forked;

		store.save();

		const header = forked ? `Forked from @${forked}. Brief for @${name} (${role}):` : `Brief for @${name} (${role}):`;
		const post = store.append({
			from: "coordinator",
			kind: "brief",
			channel: homeChannel,
			text: `${header}\n${member.brief}`,
			mentions: [name],
		});
		this.route(post);
		this.refresh(true);
		return member;
	}

	/** `name-1..name-k` in one call: `tasks[]` gives one brief per slice, `n` gives homogeneous copies. */
	async addPool(
		input: {
			name: string;
			brief: string;
			tasks?: string[];
			n?: number;
			role?: MemberRole;
			model?: string;
			thinking?: string;
			channels?: string[];
			workspace?: "inherit" | "share" | "branch";
			fork?: string;
		},
		ctx?: AnyCtx,
	): Promise<SwarmMember[]> {
		const prefix = input.name.trim().replace(/^@/, "");
		const tasks = (input.tasks ?? []).filter((t) => t.trim().length > 0);
		const count = Math.max(1, Math.min(12, Math.floor(tasks.length || input.n || 1)));
		if (count === 1 && !tasks.length) {
			const member = await this.addMember(
				{
					name: prefix,
					brief: input.brief,
					role: input.role,
					model: input.model,
					thinking: input.thinking,
					channels: input.channels,
					workspace: input.workspace,
					fork: input.fork,
				},
				ctx,
			);
			return [member];
		}
		const made: SwarmMember[] = [];
		for (let i = 1; i <= count; i += 1) {
			const slice = tasks[i - 1];
			const brief = slice
				? `${input.brief.trim()}\n\nYour slice (${i} of ${count}):\n${slice.trim()}`
				: `${input.brief.trim().replaceAll("{i}", String(i))}\n\nYou are copy ${i} of ${count} in group "${prefix}". Work only your own copy; never redo a sibling's work.`;
			const member = await this.addMember(
				{
					name: `${prefix}-${i}`,
					brief,
					role: input.role ?? "worker",
					model: input.model,
					thinking: input.thinking,
					group: prefix,
					channels: input.channels,
					workspace: input.workspace,
					fork: input.fork,
				},
				ctx,
			);
			made.push(member);
		}
		return made;
	}

	/**
	 * A new worker can inherit a warm conversation instead of starting cold: copy the source
	 * member's session file under the new session id, so the first turn already knows the files
	 * that were read and the decisions that were made.
	 */
	private forkConversation(source: string, member: SwarmMember, store: BoardStore): string | null {
		const name = source.trim().replace(/^@/, "");
		let fromFile: string | null = null;
		let fromId = "";
		if (name.toLowerCase() === "coordinator") {
			const file = String(this.ctx?.sessionManager?.getSessionFile?.() ?? "");
			if (file && existsSync(file)) {
				fromFile = file;
				fromId = "coordinator";
			}
		} else {
			const src = store.member(name);
			if (!src) throw new Error(`cannot fork from @${name}: no such member.`);
			fromFile = this.sessionFileFor(src.sessionId, store);
			fromId = src.name;
		}
		if (!fromFile) return null;
		try {
			const target = join(store.sessionsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${member.sessionId}.jsonl`);
			const body = readFileSync(fromFile, "utf8").split("\n");
			if (body.length && body[0].includes('"type":"session"')) {
				body[0] = body[0].replace(/"id":"[^"]*"/, `"id":${JSON.stringify(member.sessionId)}`);
			}
			writeFileSync(target, body.join("\n"), "utf8");
			return fromId;
		} catch {
			return null;
		}
	}

	private sessionFileFor(sessionId: string, store: BoardStore): string | null {
		if (!existsSync(store.sessionsDir)) return null;
		const files = readdirSync(store.sessionsDir)
			.filter((f) => f.endsWith(".jsonl") && f.includes(sessionId))
			.map((f) => join(store.sessionsDir, f))
			.sort((a, b) => a.localeCompare(b));
		return files[files.length - 1] ?? null;
	}

	listModels(all = false): string {
		const current = this.swarm?.model ?? (this.ctx?.model ? `${this.ctx.model.provider}/${this.ctx.model.id}` : undefined);
		const found = new Set<string>();
		if (current) found.add(current);
		const reg = this.ctx?.modelRegistry;
		try {
			const raw =
				(all ? reg?.getAll?.() : reg?.getAvailable?.()) ??
				reg?.getAll?.() ??
				reg?.getAvailable?.() ??
				(Array.isArray(reg?.models) ? reg.models : undefined);
			if (Array.isArray(raw)) {
				for (const item of raw) {
					if (typeof item === "string") found.add(item);
					else if (item && typeof item === "object" && item.provider && item.id) found.add(`${item.provider}/${item.id}`);
				}
			}
		} catch {
			// registry inspection is best-effort
		}
		for (const m of this.swarm?.members ?? []) {
			if (m.model) found.add(m.model);
		}
		const list = [...found];
		const shown = all ? list : list.slice(0, 20);
		if (!shown.length) return "No models reported by host; omit `model` on `add` to inherit the coordinator's current model.";
		const header = `Available models (${shown.length}${!all && list.length > shown.length ? ` of ${list.length}; pass all:true for every model` : ""}):`;
		const lines = shown.map((id) => `  - ${id}${id === current ? " (current swarm default)" : ""}`);
		return `${header}\n${lines.join("\n")}`;
	}

	async setModel(name: string, model: string, reason?: string): Promise<string> {
		const store = this.requireStore();
		const member = store.member(name);
		if (!member) throw new Error(`no swarm member named @${name}.`);
		if (member.state === "killed") throw new Error(`@${member.name} was killed and cannot be revived; add a new worker instead.`);
		if (member.state === "working" || this.runs.has(member.name)) {
			throw new Error(`@${member.name} is currently working; wait until it parks before switching its model.`);
		}
		member.model = model.trim() || undefined;
		delete member.error;
		store.save();
		const why = reason?.trim() ? ` (${reason.trim()})` : "";
		const target = member.model ?? "the swarm model";
		const added = store.append({
			from: "coordinator",
			kind: "status",
			channel: member.homeChannel,
			text: `@${member.name} switched to model ${target}${why}. Resume any unfinished work on this model.`,
			mentions: [member.name],
		});
		this.recordEvent(member.name, `model -> ${target}`);
		this.route(added);
		this.refresh(true);
		this.drainRings();
		return `@${member.name} now runs on ${target} and has been woken to resume.`;
	}

	async nudgeMember(name: string, note?: string): Promise<SwarmPost | null> {
		const store = this.requireStore();
		const member = store.member(name);
		if (!member) throw new Error(`no swarm member named @${name}.`);
		if (member.state === "killed") throw new Error(`@${member.name} was killed and cannot be woken.`);
		const body = note?.trim()
			? `@${member.name} ${note.trim()}`
			: `@${member.name} status check — please report your current progress or resume your task.`;
		return this.post("user", {
			text: body,
			channel: member.homeChannel,
			to: member.name,
			kind: "user",
		});
	}

	async setTitle(title: string): Promise<string> {
		const store = this.requireStore();
		const next = title.trim();
		if (!next) throw new Error("a swarm needs a title.");
		store.meta.title = next;
		store.save();
		this.refresh(true);
		return `Swarm is now titled "${next}".`;
	}

	async removeMember(name: string, reason?: string): Promise<string> {
		const store = this.requireStore();
		const member = store.member(name);
		if (!member) throw new Error(`no swarm member named @${name}.`);
		const ring = this.ringing.get(member.name);
		if (ring) {
			clearTimeout(ring.timer);
			this.ringing.delete(member.name);
		}
		const run = this.runs.get(member.name);
		if (run) {
			run.stop();
			this.runs.delete(member.name);
		}
		member.state = "killed";
		member.activity = reason ? `killed: ${clip(reason, 60)}` : "killed";
		member.pendingSeq = null;
		let note = "";
		if (member.worktree) {
			const merged = member.branch ? this.isBranchMerged(member.branch) : false;
			if (!merged) {
				note = ` Its working copy at ${member.worktree} was kept because ${member.branch ?? "its branch"} is not merged; land it or delete the worktree yourself.`;
			} else {
				this.removeWorktree(member);
				note = " Its working copy was deleted.";
			}
		}
		store.save();
		store.append({
			from: "coordinator",
			kind: "status",
			channel: member.homeChannel,
			text: `@${member.name} killed${reason ? `: ${reason}` : "."}`,
			mentions: [],
		});
		this.refresh(true);
		this.drainRings();
		return `Killed @${member.name}.${note}`;
	}

	// ------------------------------------------------------------------ board

	async post(
		from: string,
		input: { text: string; channel?: string; to?: string; kind?: SwarmPost["kind"] },
	): Promise<SwarmPost | null> {
		const store = this.requireStore();
		const text = String(input.text ?? "").trim();
		if (!text) throw new Error("cannot post an empty message");
		const sender = store.member(from);
		const channel = (input.channel ?? sender?.homeChannel ?? MAIN).trim().replace(/^#/, "") || MAIN;
		if (!store.channelExists(channel)) {
			const active = store.meta.channels.map((c) => `#${c.name}`).join(", ");
			throw new Error(`#${channel} is not a channel of this swarm (active channels: ${active}).`);
		}
		if (from !== "coordinator" && from !== "user") {
			const last = this.lastPostAt.get(from.toLowerCase()) ?? 0;
			if (Date.now() - last < MIN_POST_GAP_MS) throw new Error("posting too fast; slow down and retry");
		}
		this.lastPostAt.set(from.toLowerCase(), Date.now());

		const mentions = Array.from(new Set([...parseTargets(input.to), ...parseMentions(text)]));
		const added = store.append({ from, kind: input.kind ?? "report", text, mentions, channel });
		this.route(added);
		this.refresh(true);
		this.drainRings();
		return added[added.length - 1] ?? null;
	}

	/** Ring the people a post is for. A post nobody is named in wakes nobody: the board is read, not pushed. */
	private route(posts: SwarmPost[]): void {
		const store = this.store;
		if (!store) return;
		const meta = store.meta;
		for (const post of posts) {
			const sender = store.member(post.from);
			if (sender) {
				sender.lastPost = post.seq;
				sender.lastReadSeq = Math.max(sender.lastReadSeq, post.seq);
			}
			// `[done] <summary>` with no @ is the terminator: the swarm is converging, stop nudging.
			if (post.from === "coordinator" && post.mentions.length === 0 && /^\s*\[done\]/i.test(post.text)) meta.monitor.muted = true;

			const explicitToCoordinator = post.mentions.some((m) => ["coordinator", "user", "you", "all", "everyone"].includes(m.toLowerCase()));
			for (const target of post.to) {
				if (target.toLowerCase() === "coordinator") {
					this.notifyCoordinator(post, explicitToCoordinator && post.from !== "coordinator");
					continue;
				}
				const member = store.member(target);
				if (!member || member.state === "killed") continue;
				if (member.name.toLowerCase() === post.from.toLowerCase()) continue;
				this.ring(member, post.seq, `mentioned in #${post.seq}`);
			}
			// A member that wants everything in its channels wakes on any post there.
			for (const member of meta.members) {
				if (member.wakeMode !== "anything" || member.state === "killed") continue;
				if (member.name.toLowerCase() === post.from.toLowerCase()) continue;
				if (post.to.some((t) => t.toLowerCase() === member.name.toLowerCase())) continue;
				const subscribed = post.channel === MAIN || member.channels.some((c) => c.toLowerCase() === post.channel.toLowerCase());
				if (subscribed) this.ring(member, post.seq, `new post in #${post.channel}`);
			}
		}
		store.save();
	}

	private ring(member: SwarmMember, seq: number, reason: string): void {
		const meta = this.swarm;
		if (!meta || member.state === "killed") return;
		member.pendingSeq = member.pendingSeq === null ? seq : Math.min(member.pendingSeq, seq);
		if (this.runs.has(member.name) || this.ringing.has(member.name)) return;
		if (this.runs.size >= meta.maxActive) return;
		const timer = setTimeout(() => {
			this.ringing.delete(member.name);
			void this.wake(member.name, reason);
		}, 100);
		timer.unref?.();
		this.ringing.set(member.name, { timer, reason });
	}

	private drainRings(): void {
		const meta = this.swarm;
		if (!meta) return;
		const ready = meta.members
			.filter((m) => m.state !== "killed" && m.pendingSeq !== null && !this.runs.has(m.name) && !this.ringing.has(m.name))
			.sort((a, b) => (a.pendingSeq ?? 0) - (b.pendingSeq ?? 0));
		for (const member of ready) {
			if (this.runs.size >= meta.maxActive) break;
			const timer = setTimeout(() => {
				this.ringing.delete(member.name);
				void this.wake(member.name, `mentioned in #${member.pendingSeq}`);
			}, 0);
			timer.unref?.();
			this.ringing.set(member.name, { timer, reason: `mentioned in #${member.pendingSeq}` });
		}
	}

	private notifyCoordinator(post: SwarmPost, trigger: boolean): void {
		const channel = post.channel === MAIN ? "" : `#${post.channel} `;
		const text = `@${post.from} → @coordinator · ${channel}#${post.seq} · ${post.kind}\n\n${clip(post.text, 4000)}`;
		try {
			const pending = this.pi.sendMessage?.(
				{ customType: "pi-swarm", content: text, display: true, details: { post } },
				trigger ? { triggerTurn: true } : undefined,
			);
			if (pending && typeof pending.catch === "function") pending.catch(() => {});
		} catch {
			// notification is best-effort
		}
		this.emit();
	}

	async ensureCoordinatorTurn(reason: string): Promise<void> {
		try {
			await this.pi.sendMessage?.({
				customType: "pi-swarm",
				content: `Swarm is idle (${reason}). Latest board:\n\n${boardDigest(this.posts, 8, 1500)}`,
				display: true,
				details: { posts: this.posts.slice(-8) },
			});
		} catch {
			// ignore
		}
	}

	private viewerOf(name: string): Viewer | "coordinator" {
		if (name === "coordinator") return "coordinator";
		const member = this.store?.member(name);
		if (!member) return "coordinator";
		return { name: member.name, channels: member.channels };
	}

	/** What this reader has not been handed yet, newest last. */
	unreadFor(name: string, since?: number): SwarmPost[] {
		const store = this.store;
		if (!store) return [];
		const reader = this.viewerOf(name);
		const from = since ?? (reader === "coordinator" ? 0 : (store.member(name)?.lastReadSeq ?? 0));
		return store.unread(reader, from);
	}

	private handoverPosts(member: SwarmMember): SwarmPost[] {
		const from = member.pendingSeq ?? member.lastReadSeq;
		return this.unreadFor(member.name, from);
	}

	// ------------------------------------------------------------------- runs

	private async wake(name: string, reason: string): Promise<void> {
		const store = this.store;
		const meta = this.swarm;
		const member = store?.member(name);
		if (!store || !meta || !member) return;
		if (member.state === "killed" || this.runs.has(name)) return;
		if (this.runs.size >= meta.maxActive) return;

		const unread = this.handoverPosts(member);
		const first = member.runs === 0;
		const prompt = first
			? firstBriefPrompt(meta, member, unread)
			: reason === "stall"
				? stallPrompt(meta, member, boardDigest(this.posts, 12, 2000))
				: wakePrompt(meta, member, unread, reason);

		const delivered = Math.max(member.lastReadSeq, member.pendingSeq ?? 0, ...(unread.length ? unread.map((p) => p.seq) : [0]));
		member.state = "working";
		member.startedAt = nowTs();
		member.waitSince = undefined;
		member.activity = first ? "starting…" : `woken (${reason})`;
		this.recordEvent(name, member.activity);
		member.runs += 1;
		member.pendingSeq = null;
		delete member.error;
		store.save();
		this.refresh(true);

		const run = runPiAgent({
			cwd: member.worktree ?? meta.cwd,
			sessionDir: store.sessionsDir,
			sessionId: member.sessionId,
			prompt,
			model: member.model ?? meta.model,
			thinking: resolveWorkerThinking(member.thinking, meta.thinking),
			extensionEntry: this.extensionEntry,
			tools: WORKER_TOOLS,
			env: {
				PI_SWARM_ID: meta.id,
				PI_SWARM_MEMBER: member.name,
				PI_SWARM_DIR: meta.dir,
				PI_SWARM_CHANNEL: member.homeChannel,
			},
			onEvent: (event) => {
				if (event.type === "tool_execution_start") {
					member.activity = summarizeToolCall(String(event.toolName ?? ""), event.args);
					this.recordEvent(name, member.activity);
					this.emit();
				}
				if (event.type === "message_end") {
					const message = event.message as { role?: string } | undefined;
					if (message?.role === "assistant") member.activity = "thinking…";
				}
			},
		});
		this.runs.set(name, { stop: run.stop, startedAt: Date.now() });

		let result: Awaited<typeof run.promise>;
		try {
			result = await run.promise;
		} finally {
			this.runs.delete(name);
		}

		// A member killed while its run was in flight stays killed: the run ending is not a resurrection.
		if (member.state !== "killed") member.state = "waiting";
		member.finishedAt = nowTs();
		member.waitSince = nowTs();
		member.lastReadSeq = Math.max(member.lastReadSeq, delivered);
		member.activity = "sleeping";
		this.recordEvent(name, result.error && !result.aborted ? `error: ${clip(result.error, 80)}` : "parked");
		addUsageInto(member.usage, result.usage);

		const text = result.finalText.trim();
		if (result.error && !result.aborted) {
			const quota = isQuotaError(result.error) || isQuotaError(result.stderrTail);
			member.error = quota ? "quota or rate limit" : clip(result.error, 300);
			store.append({
				from: member.name,
				kind: "error",
				channel: member.homeChannel,
				text: quota
					? `I hit a quota or rate limit and stopped. I am asleep; wake me after the limit resets or move me to another model.${result.error ? `\n\n${clip(result.error, 500)}` : ""}`
					: `My run failed: ${clip(result.error, 600)}`,
				mentions: ["coordinator"],
			});
		} else if (text && !result.postedSomething) {
			// The member's closing text becomes its report, with no mention: the board is read, not pushed.
			store.append({ from: member.name, kind: member.role === "monitor" ? "monitor" : "report", channel: member.homeChannel, text, mentions: [] });
		} else if (!text && !result.postedSomething && !result.aborted) {
			store.append({
				from: member.name,
				kind: "status",
				channel: member.homeChannel,
				text: "Finished a turn without posting anything.",
				mentions: member.role === "monitor" ? [] : ["coordinator"],
			});
		}
		store.save();
		const fresh = store.sync();
		if (fresh.length) this.route(fresh);
		// Suppress stale pendingSeq if the worker already posted after that seq during this turn.
		if (member.pendingSeq !== null && member.lastPost !== undefined && member.lastPost >= member.pendingSeq) {
			member.pendingSeq = null;
			store.save();
		}
		this.refresh(true);
		this.drainRings();
	}

	// ------------------------------------------------------------------ monitor

	private poll(): void {
		const store = this.store;
		if (!store || store.meta.status !== "active") return;
		const fresh = store.sync();
		if (fresh.length) {
			this.route(fresh);
			this.refresh(true);
			return;
		}
		this.refresh();
	}

	/**
	 * The swarm has a wall-clock budget. Without one nothing forces convergence: every wake can
	 * start another round, so the owner sits in swarm_wait forever. Once it is gone the coordinator
	 * gets one interrupt telling it to collect final statuses and finish.
	 */
	private checkBudget(): void {
		const store = this.store;
		const meta = this.swarm;
		if (!store || !meta || meta.status !== "active" || meta.monitor.budgetWarned) return;
		const budget = meta.monitor.budgetMs ?? DEFAULT_BUDGET_MS;
		const elapsed = Date.now() - meta.createdAt;
		if (elapsed < budget) return;
		meta.monitor.budgetWarned = true;
		const post = store.append({
			from: "coordinator",
			kind: "monitor",
			channel: MAIN,
			text: `Budget spent: this swarm has been running ${duration(elapsed)} (budget ${duration(budget)}). Stop adding work. Collect what each member has, then post [done] and finish with what shipped — or /swarm-stop if it is not worth finishing.`,
			mentions: ["coordinator"],
		});
		store.save();
		const latest = post[post.length - 1];
		if (latest) this.notifyCoordinator(latest, true);
		this.refresh(true);
	}

	/** What is still running, with how long it has been running — the answer to "why is it stuck". */
	runDetail(): string {
		const now = Date.now();
		const parts = [...this.runs.entries()].map(([name, run]) => {
			const member = this.store?.member(name);
			const activity = member?.activity ? ` · ${member.activity}` : "";
			return `@${name} ${duration(now - run.startedAt)}${activity}`;
		});
		return parts.join("  ·  ");
	}

	/** Nobody running, nobody rung, nobody holding unread work. */
	isIdle(): boolean {
		const meta = this.swarm;
		if (!meta) return true;
		if (this.runs.size > 0 || this.ringing.size > 0) return false;
		return meta.members.every((m) => m.state !== "working" && m.pendingSeq === null);
	}

	idleSummary(): { idle: boolean; working: string[]; waiting: string[]; rung: string[] } {
		const meta = this.swarm;
		if (!meta) return { idle: true, working: [], waiting: [], rung: [] };
		const alive = meta.members.filter((m) => m.state !== "killed");
		return {
			idle: this.isIdle(),
			working: alive.filter((m) => m.state === "working").map((m) => `@${m.name}`),
			waiting: alive.filter((m) => m.state === "waiting").map((m) => `@${m.name}`),
			rung: alive.filter((m) => m.pendingSeq !== null).map((m) => `@${m.name}`),
		};
	}

	/**
	 * The stall nudge. The monitor is a member, not a manager feature: ring it and let its own
	 * prompt decide whether the swarm is done, blocked, or just slow. No monitor member? Then the
	 * coordinator hears about it directly.
	 */
	private tick(): void {
		const store = this.store;
		const meta = this.swarm;
		if (!store || !meta || meta.status !== "active") return;
		this.poll();
		this.checkBudget();
		if (meta.monitor.muted) return;
		if (this.runs.size > 0 || this.ringing.size > 0) return;
		if (!this.isIdle()) return;
		const lastActivity = Math.max(
			store.posts[store.posts.length - 1]?.ts ?? meta.createdAt,
			...meta.members.map((m) => m.finishedAt ?? m.startedAt ?? meta.createdAt),
		);
		const quietFor = Date.now() - lastActivity;
		if (quietFor < meta.monitor.quietMs) return;
		if (Date.now() - meta.monitor.lastNudgeAt < meta.monitor.quietMs) return;
		if (!meta.members.some((m) => m.runs > 0)) return;

		meta.monitor.lastNudgeAt = Date.now();
		const monitor = meta.members.find((m) => m.role === "monitor" && m.state !== "killed");
		if (monitor) {
			const post = store.append({
				from: "coordinator",
				kind: "monitor",
				channel: monitor.homeChannel,
				text: `Nobody has moved for ${duration(quietFor)} and the swarm is not finished. @${monitor.name}, check what is actually true.`,
				mentions: [monitor.name],
			});
			store.save();
			this.route(post);
			this.drainRings();
		} else {
			const post = store.append({
				from: "coordinator",
				kind: "monitor",
				channel: MAIN,
				text: `Nobody has moved for ${duration(quietFor)} and the swarm is not finished. No @monitor member exists; read the board and hand out the next step, or post [done] if the work is complete.`,
				mentions: ["coordinator"],
			});
			store.save();
			const last = post[post.length - 1];
			if (last) this.notifyCoordinator(last, true);
		}
		this.refresh(true);
	}

	// -------------------------------------------------------------------- wait

	/**
	 * Park on a sequence number. A member sleeps until something it can see lands after `since`,
	 * so no wake-up can be lost and an idle swarm answers immediately instead of timing out.
	 */
	async wait(
		name: string,
		options: { since?: number; timeoutMs?: number; signal?: AbortSignal; onUpdate?: (text: string) => void } = {},
	): Promise<WaitResult> {
		const store = this.store;
		const meta = this.swarm;
		if (!store || !meta) return { reason: "idle", posts: [] };
		const reader = this.viewerOf(name);
		const since = options.since ?? (reader === "coordinator" ? 0 : (store.member(name)?.lastReadSeq ?? 0));
		const deadline = Date.now() + Math.max(1000, Math.min(900_000, options.timeoutMs ?? 240_000));
		let ticks = 0;
		while (true) {
			if (options.signal?.aborted) return { reason: "aborted", posts: [] };
			store.reload();
			const fresh = store.unread(reader, since);
			if (fresh.length) return { reason: "posts", posts: fresh };
			if (this.isIdle()) return { reason: "idle", posts: [] };
			if (Date.now() >= deadline) return { reason: "timeout", posts: [], detail: this.runDetail() };
			ticks += 1;
			if (options.onUpdate && ticks % 2 === 0) options.onUpdate(this.liveSummary());
			await sleep(400);
		}
	}

	/** Kept for the command path: block until the swarm is idle or the timeout fires. */
	async waitForQuiet(timeoutMs: number, signal?: AbortSignal, onUpdate?: (text: string) => void): Promise<{ quiet: boolean; reason: string; detail?: string }> {
		const deadline = Date.now() + Math.max(1000, timeoutMs);
		let ticks = 0;
		while (Date.now() < deadline) {
			if (signal?.aborted) return { quiet: this.isIdle(), reason: "aborted" };
			if (this.isIdle()) return { quiet: true, reason: "quiet" };
			ticks += 1;
			if (onUpdate && ticks % 2 === 0) onUpdate(this.liveSummary());
			await sleep(500);
		}
		return { quiet: this.isIdle(), reason: this.isIdle() ? "quiet" : "timeout", detail: this.runDetail() };
	}

	// ------------------------------------------------------------------ status

	usage(): Usage {
		const total = emptyUsage();
		for (const member of this.store?.meta.members ?? []) addUsageInto(total, member.usage);
		return total;
	}

	liveSummary(): string {
		const meta = this.swarm;
		if (!meta) return "no swarm";
		const parts = meta.members
			.filter((m) => m.state !== "killed")
			.map((m) => `@${m.name}:${m.state === "working" ? (m.activity ?? "working") : m.state}`);
		return `${parts.join(" · ")} · board #${this.posts.length}`;
	}

	/** `| member | state | parked on | last post |` — the same four columns the pane shows. */
	roster(): string {
		const meta = this.swarm;
		if (!meta) return "no members";
		if (!meta.members.length) return "(no members yet)";
		const rows = meta.members.map((m) => {
			const parked = m.state === "working" ? (m.activity ?? "working") : m.pendingSeq !== null ? `rung by #${m.pendingSeq}` : m.waitSince ? `#${m.lastReadSeq} since ${duration(Date.now() - m.waitSince)}` : `#${m.lastReadSeq}`;
			const last = m.lastPost ? `#${m.lastPost}` : "—";
			const role = m.role === "worker" ? "" : ` ${m.role}`;
			return `| @${m.name}${role} | ${m.state} | ${parked} | ${last} |`;
		});
		return ["| member | state | parked on | last post |", "| --- | --- | --- | --- |", ...rows].join("\n");
	}

	statusText(): string {
		const meta = this.swarm;
		const store = this.store;
		if (!meta || !store) return "No swarm in this session. Start one with /swarm <task>.";
		const lines: string[] = [];
		const budget = meta.monitor.budgetMs ?? DEFAULT_BUDGET_MS;
		const elapsed = duration(Date.now() - meta.createdAt);
		const total = this.usage();
		lines.push(`Swarm "${meta.title}" (${meta.status}) · ${meta.id}`);
		lines.push(
			`board #${store.head()} · ${elapsed} of ${duration(budget)} budget${meta.monitor.budgetWarned ? " (over budget)" : ""}${meta.monitor.muted ? " · converging" : ""} · $${total.cost.toFixed(2)}`,
		);
		if (this.runs.size) lines.push(`running: ${this.runDetail()}`);
		lines.push(`task: ${clip(meta.task, 300)}`);
		lines.push(`workspace: ${meta.cwd} · model ${meta.model ?? "default"} · max ${meta.maxActive} at once`);
		lines.push(`channels: ${meta.channels.map((c) => `#${c.name}`).join(" ")}`);
		lines.push("");
		lines.push(this.roster());
		const idle = this.idleSummary();
		lines.push("");
		if (idle.idle && meta.status === "active") {
			lines.push(`Every member is waiting and nothing is pending: nobody is coming, the swarm is waiting on you.`);
		} else {
			const bits: string[] = [];
			if (idle.working.length) bits.push(`working ${idle.working.join(" ")}`);
			if (idle.rung.length) bits.push(`rung ${idle.rung.join(" ")}`);
			lines.push(bits.join(" · ") || "all quiet");
		}
		return lines.join("\n");
	}

	digest(since = 0, limit = 30, channel?: string): string {
		const store = this.store;
		if (!store) return "No swarm in this session.";
		const posts = store.since(since, channel, limit);
		if (!posts.length) {
			return since ? `No board posts after #${since}${channel ? ` in #${channel}` : ""}.` : "The board is empty.";
		}
		return boardDigest(posts, limit, 2600);
	}

	// ------------------------------------------------------------------ finish

	async finish(summary: string): Promise<string> {
		const store = this.requireStore();
		const meta = store.meta;
		if (meta.status !== "active") return `Swarm is already ${meta.status}.`;
		meta.status = "done";
		meta.monitor.muted = true;
		meta.summary = summary.trim();
		store.append({ from: "coordinator", kind: "done", channel: MAIN, text: `[done] ${summary.trim() || "Swarm finished."}`, mentions: [] });
		for (const member of meta.members) member.pendingSeq = null;
		store.save();
		this.stopTimers();
		for (const run of this.runs.values()) run.stop();
		this.runs.clear();
		this.restoreTools();
		this.refresh(true);
		const total = this.usage();
		return `Swarm finished. ${meta.members.length} members · board #${store.head()} · cost $${total.cost.toFixed(4)}.`;
	}

	async stop(reason = "stopped by user"): Promise<string> {
		const store = this.store;
		if (!store) return "No swarm to stop.";
		const meta = store.meta;
		if (meta.status !== "active") return `Swarm is already ${meta.status}.`;
		meta.status = "stopped";
		meta.monitor.muted = true;
		store.append({ from: "coordinator", kind: "status", channel: MAIN, text: `Swarm ${reason}.`, mentions: [] });
		this.stopTimers();
		for (const run of this.runs.values()) run.stop();
		this.runs.clear();
		for (const member of meta.members) {
			if (member.state === "working") member.state = "waiting";
			member.pendingSeq = null;
		}
		store.save();
		this.restoreTools();
		this.refresh(true);
		return `Swarm stopped (${reason}). Members are asleep, not deleted.`;
	}

	// ------------------------------------------------------------------- git

	createWorktree(member: SwarmMember): { path: string; branch: string } | null {
		const meta = this.swarm;
		if (!meta) return null;
		const branch = `swarm/${meta.id}/${member.name}`;
		const path = join(meta.dir, "wt", member.name);
		const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: meta.cwd, encoding: "utf8" });
		if (inside.status !== 0 || inside.stdout.trim() !== "true") return null;
		const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: meta.cwd, encoding: "utf8" });
		if (head.status !== 0) return null;
		const created = spawnSync("git", ["worktree", "add", "-b", branch, path, "HEAD"], { cwd: meta.cwd, encoding: "utf8" });
		if (created.status !== 0) return null;
		return { path, branch };
	}

	isBranchMerged(branch: string): boolean {
		const meta = this.swarm;
		if (!meta) return false;
		const merged = spawnSync("git", ["branch", "--merged"], { cwd: meta.cwd, encoding: "utf8" });
		if (merged.status !== 0) return false;
		return merged.stdout.split("\n").some((line) => line.replace(/^[* ]\s*/, "").trim() === branch);
	}

	removeWorktree(member: SwarmMember): void {
		const meta = this.swarm;
		if (!meta || !member.worktree) return;
		spawnSync("git", ["worktree", "remove", "--force", member.worktree], { cwd: meta.cwd, encoding: "utf8" });
	}

	async land(name: string): Promise<string> {
		const store = this.requireStore();
		const member = store.member(name);
		if (!member) throw new Error(`no swarm member named @${name}.`);
		if (!member.branch) return `@${member.name} has no working copy, so there is nothing to land. Its changes are already in the shared workspace.`;
		if (this.runs.has(member.name)) return `@${member.name} is still working. Wait for it to finish, then land.`;
		const meta = store.meta;
		const merged = spawnSync("git", ["merge", "--no-ff", member.branch, "-m", `swarm: land @${member.name}`], { cwd: meta.cwd, encoding: "utf8" });
		if (merged.status !== 0) {
			spawnSync("git", ["merge", "--abort"], { cwd: meta.cwd, encoding: "utf8" });
			return `Landing @${member.name} failed; the merge was aborted and the workspace is unchanged.\n\n${clip(`${merged.stdout}\n${merged.stderr}`, 1200)}`;
		}
		this.removeWorktree(member);
		member.worktree = undefined;
		store.append({ from: "coordinator", kind: "status", channel: member.homeChannel, text: `Landed @${member.name}'s changes (${member.branch}).`, mentions: [] });
		store.save();
		this.refresh(true);
		return `Landed @${member.name} into ${meta.cwd}. Branch ${member.branch} remains for audit.`;
	}

	private requireStore(): BoardStore {
		if (!this.store) throw new Error("no swarm in this session — start one with /swarm <task>");
		return this.store;
	}
}

function addUsageInto(target: Usage, usage: Usage | undefined): void {
	if (!usage) return;
	target.input += usage.input;
	target.output += usage.output;
	target.cacheRead += usage.cacheRead;
	target.cacheWrite += usage.cacheWrite;
	target.cost += usage.cost;
}

export { MAIN, parseChannels };
