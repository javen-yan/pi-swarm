import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { duration, type SwarmManager } from "./manager.ts";
import { MAIN } from "./store.ts";
import type { SwarmMember } from "./types.ts";
import {
	buildSwarmSnapshot,
	computeGraph,
	type MemberSnapshot,
	type PostSnapshot,
	type SwarmSnapshot,
} from "./ui-model.ts";

type Tab = "overview" | "board" | "members" | "timeline";

const TABS: { id: Tab; label: string }[] = [
	{ id: "overview", label: "1 Overview" },
	{ id: "board", label: "2 Board" },
	{ id: "members", label: "3 Members" },
	{ id: "timeline", label: "4 Timeline" },
];

/**
 * Overlay geometry. Keep HEIGHT_RATIO in sync with `maxHeight`: the overlay slices the rendered
 * lines to maxHeight, so rendering more lines silently cuts the frame (and the key hints) off.
 */
function sizeEnv(name: string, fallback: string): string {
	const raw = process.env[name]?.trim();
	return raw && /^\d+(?:\.\d+)?%?$/.test(raw) ? raw : fallback;
}

const OVERLAY_WIDTH = sizeEnv("PI_SWARM_UI_WIDTH", "88%");
const OVERLAY_HEIGHT = sizeEnv("PI_SWARM_UI_HEIGHT", "84%");
const HEIGHT_RATIO = OVERLAY_HEIGHT.endsWith("%") ? Number.parseFloat(OVERLAY_HEIGHT) / 100 : 0.84;

export const SWARM_OVERLAY = {
	anchor: "center",
	width: OVERLAY_WIDTH,
	maxHeight: OVERLAY_HEIGHT,
	margin: 1,
	visible: (width: number, height: number) => width >= 40 && height >= 12,
} as const;

const PREVIEW_LINES = 3;
const SPLIT_MIN_INNER = 104;

const KIND_COLOR: Record<string, string> = {
	task: "accent",
	brief: "accent",
	report: "success",
	done: "success",
	test: "success",
	question: "warning",
	answer: "warning",
	diff: "mdLink",
	status: "muted",
	chat: "text",
	user: "accent",
	monitor: "dim",
	error: "error",
};

// --------------------------------------------------------------------- helpers

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function padTo(text: string, width: number): string {
	const w = visibleWidth(text);
	if (w === width) return text;
	if (w > width) return truncateToWidth(text, width, "…", true);
	return text + " ".repeat(width - w);
}

function rightAlign(text: string, width: number): string {
	const w = visibleWidth(text);
	if (w >= width) return truncateToWidth(text, width, "…");
	return " ".repeat(width - w) + text;
}

function stateGlyph(theme: any, state: SwarmMember["state"]): string {
	switch (state) {
		case "working":
			return theme.fg("success", "●");
		case "waiting":
			return theme.fg("muted", "○");
		case "stopped":
			return theme.fg("warning", "◐");
		default:
			return theme.fg("muted", "✕");
	}
}

function compact(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}m`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
	return String(n);
}

function money(cost: number): string {
	if (!cost) return "—";
	return cost >= 0.01 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(3)}`;
}

function clock(ts: number): string {
	const date = new Date(ts);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

function progressBar(theme: any, percent: number, width: number, over = false): string {
	const filled = clamp(Math.round((percent / 100) * width), 0, width);
	const color = over ? "error" : percent >= 80 ? "warning" : "accent";
	return theme.fg(color, "━".repeat(filled)) + theme.fg("borderMuted", "─".repeat(width - filled));
}

function highlightInline(theme: any, line: string): string {
	return line
		.replace(/\[done\]/gi, (m) => theme.fg("success", theme.bold(m)))
		.replace(/\[stall\]/gi, (m) => theme.fg("warning", theme.bold(m)))
		.replace(/(^|[\s([{])(@[A-Za-z0-9_.-]+)/g, (_all, pre, tok) => `${pre}${theme.fg("accent", tok)}`)
		.replace(/(^|[\s([{])(#[A-Za-z0-9_.-]+)/g, (_all, pre, tok) => `${pre}${theme.fg("mdLink", tok)}`);
}

interface Block {
	key: string | number;
	start: number;
	height: number;
}

interface Layout {
	height: number;
	bodyTop: number;
	bodyHeight: number;
	bodyLines: number;
	offset: number;
	leftWidth: number;
	tabHits: { tab: Tab; start: number; end: number }[];
	blockAt: (number | undefined)[];
	memberAt: (string | undefined)[];
}

type ConfirmAction =
	| { kind: "kill"; member: string }
	| { kind: "land"; member: string; branch: string }
	| { kind: "stop" };

export class SwarmPane {
	private tab: Tab = "board";
	private offset = 0;
	private follow = true;
	private memberFilter: string | undefined;
	private channelFilter: string | undefined;
	private alertsOnly = false;
	private cursor = -1; // timeline replay: -1 = live
	private selectedPost: number | undefined;
	private expanded = new Set<number>();
	private selectedMember: string | undefined;
	private reveal = true;
	private playTimer?: NodeJS.Timeout;
	private toast?: { text: string; tone: "info" | "error"; until: number };
	private compose?: { channel: string; text: string };
	private confirm?: ConfirmAction;
	private unsubscribe: () => void;
	private layout?: Layout;

	constructor(
		private manager: SwarmManager,
		private tui: any,
		private theme: any,
		_keybindings: any,
		private done: (value?: string) => void,
		private onOpenWeb?: () => Promise<string>,
	) {
		this.unsubscribe = manager.onChange(() => {
			this.invalidate();
			this.tui.requestRender();
		});
	}

	invalidate(): void {
		// render recomputes from live state each frame
	}

	dispose(): void {
		this.unsubscribe();
		if (this.playTimer) clearInterval(this.playTimer);
		this.playTimer = undefined;
	}

	private close(): void {
		this.dispose();
		this.done("closed");
	}

	private notify(text: string, tone: "info" | "error" = "info"): void {
		this.toast = { text, tone, until: Date.now() + 4500 };
		this.redraw();
	}

	// -------------------------------------------------------------------- input

	handleInput(data: string): void {
		const is = (id: string) => matchesKey(data, id as never);

		// Inline confirmation bar intercepts input first.
		if (this.confirm) {
			if (data === "y" || data === "Y" || is("enter") || is("return")) {
				const pending = this.confirm;
				this.confirm = undefined;
				void this.runConfirmed(pending);
				return;
			}
			if (data === "n" || data === "N" || is("escape") || is("esc") || is("ctrl+c")) {
				this.confirm = undefined;
				this.notify("Cancelled.");
				return;
			}
			return;
		}

		// Inline compose bar intercepts input next.
		if (this.compose) {
			if (is("escape") || is("esc") || is("ctrl+c")) {
				this.compose = undefined;
				return this.redraw();
			}
			if (is("enter") || is("return")) {
				const draft = this.compose;
				this.compose = undefined;
				void this.submitCompose(draft);
				return;
			}
			if (is("backspace") || data === "\x7f" || data === "\b") {
				this.compose.text = this.compose.text.slice(0, -1);
				return this.redraw();
			}
			if (data === "\x15") {
				// Ctrl+U clears line
				this.compose.text = "";
				return this.redraw();
			}
			// Append printable text (including pasted chunks).
			if (data && !data.startsWith("\x1b") && data >= " ") {
				this.compose.text += data.replace(/[\r\n]+/g, " ");
				return this.redraw();
			}
			return;
		}

		if (is("escape") || is("esc") || is("ctrl+c") || data === "q") return this.close();

		if (is("tab")) return this.setTab(TABS[(TABS.findIndex((t) => t.id === this.tab) + 1) % TABS.length].id);
		if (is("shift+tab"))
			return this.setTab(TABS[(TABS.findIndex((t) => t.id === this.tab) + TABS.length - 1) % TABS.length].id);
		if (data === "1") return this.setTab("overview");
		if (data === "2") return this.setTab("board");
		if (data === "3") return this.setTab("members");
		if (data === "4") return this.setTab("timeline");

		if (data === "W" && this.onOpenWeb) {
			void this.onOpenWeb()
				.then((url) => this.notify(`Web dashboard: ${url}`))
				.catch((err) => this.notify(err instanceof Error ? err.message : String(err), "error"));
			return;
		}

		if (data === "S" && this.manager.active) {
			this.confirm = { kind: "stop" };
			return this.redraw();
		}

		if (data === "p" || data === "r") return this.openCompose(data === "r");

		if (this.tab === "members") {
			if (data === "w") return void this.nudgeSelected();
			if (data === "x") return this.promptKillSelected();
			if (data === "m") return this.promptLandSelected();
		}

		if (data === "f") {
			this.follow = !this.follow;
			if (this.follow) this.reveal = true;
			return this.redraw();
		}
		if (data === "g") return this.jump("start");
		if (data === "G") return this.jump("end");

		if (this.tab === "timeline") {
			if (is("left") || data === "h") return this.stepCursor(-1);
			if (is("right") || data === "l") return this.stepCursor(1);
			if (is("space") || data === " ") return this.togglePlay();
			if (data === "L") {
				this.cursor = -1;
				this.stopPlay();
				return this.redraw();
			}
		}

		if (data === "/") return this.cycleMemberFilter();
		if (data === "c" || data === "#") return this.cycleChannelFilter();
		if (data === "e") {
			this.alertsOnly = !this.alertsOnly;
			this.follow = true;
			this.reveal = true;
			return this.redraw();
		}
		if (data === "0") {
			this.memberFilter = undefined;
			this.channelFilter = undefined;
			this.alertsOnly = false;
			this.follow = true;
			this.reveal = true;
			return this.redraw();
		}

		if (is("up") || data === "k") return this.move(-1);
		if (is("down") || data === "j") return this.move(1);
		if (is("pageUp")) return this.scrollBy(-this.pageSize());
		if (is("pageDown")) return this.scrollBy(this.pageSize());
		if (is("home")) return this.jump("start");
		if (is("end")) return this.jump("end");
		if (is("enter") || is("return")) return this.activate();
	}

	handleMouse(event: any): any {
		if (this.compose || this.confirm) return undefined;
		if (event.type === "wheel") {
			const delta = Number(event.wheelDelta ?? 0);
			if (!delta) return { handled: true };
			this.scrollBy(delta);
			return { handled: true };
		}
		if (event.type !== "press" && event.type !== "click") return undefined;
		const layout = this.layout;
		if (!layout) return undefined;

		const x = Number(event.x ?? 0);
		const y = Number(event.y ?? 0);

		if (y === 2) {
			const hit = layout.tabHits.find((h) => x >= h.start && x < h.end);
			if (!hit) return undefined;
			this.setTab(hit.tab);
			return { handled: true };
		}

		const row = y - layout.bodyTop;
		if (row < 0 || row >= layout.bodyHeight) return undefined;
		if (layout.leftWidth && x > layout.leftWidth + 1) return undefined;
		const bodyLine = layout.offset + row;

		if (this.tab === "members") {
			const name = layout.memberAt[bodyLine];
			if (!name) return undefined;
			if (this.selectedMember === name) {
				this.memberFilter = name;
				this.follow = true;
				this.reveal = true;
				this.setTab("board");
			} else {
				this.selectedMember = name;
				this.reveal = true;
				this.redraw();
			}
			return { handled: true };
		}

		if (this.tab !== "board") return undefined;
		const block = layout.blockAt[bodyLine];
		if (block === undefined) return undefined;
		const snap = buildSwarmSnapshot(this.manager);
		const post = this.filteredPosts(snap.posts)[block];
		if (!post) return undefined;
		this.selectedPost = post.seq;
		this.toggleExpanded(post.seq);
		return { handled: true };
	}

	private openCompose(reply: boolean): void {
		if (!this.manager.swarm) return this.notify("No active swarm.", "error");
		const channel = this.channelFilter ?? MAIN;
		let prefix = "";
		if (reply) {
			if (this.tab === "members" && this.selectedMember) {
				prefix = `@${this.selectedMember} `;
			} else if (this.tab === "board" && this.selectedPost !== undefined) {
				const target = this.manager.posts.find((p) => p.seq === this.selectedPost);
				if (target && target.from !== "user") prefix = `@${target.from} `;
			}
		} else if (this.tab === "members" && this.selectedMember) {
			prefix = `@${this.selectedMember} `;
		}
		this.compose = { channel, text: prefix };
		this.redraw();
	}

	private async submitCompose(draft: { channel: string; text: string }): Promise<void> {
		const body = draft.text.trim();
		if (!body) return this.redraw();
		try {
			const post = await this.manager.post("user", {
				text: body,
				channel: draft.channel,
				kind: "user",
			});
			if (post) {
				this.selectedPost = post.seq;
				this.follow = true;
				this.reveal = true;
				this.notify(`Posted #${post.seq} in #${post.channel}`);
			}
		} catch (err) {
			this.notify(err instanceof Error ? err.message : String(err), "error");
		}
	}

	private async nudgeSelected(): Promise<void> {
		if (!this.selectedMember) return;
		try {
			const post = await this.manager.nudgeMember(this.selectedMember);
			this.notify(post ? `Woke @${this.selectedMember} (#${post.seq})` : `Nudged @${this.selectedMember}`);
		} catch (err) {
			this.notify(err instanceof Error ? err.message : String(err), "error");
		}
	}

	private promptKillSelected(): void {
		if (!this.selectedMember) return;
		const member = this.manager.member(this.selectedMember);
		if (!member || member.state === "killed") return this.notify(`@${this.selectedMember} is already killed.`, "error");
		this.confirm = { kind: "kill", member: member.name };
		this.redraw();
	}

	private promptLandSelected(): void {
		if (!this.selectedMember) return;
		const member = this.manager.member(this.selectedMember);
		if (!member?.branch || !member.worktree) return this.notify(`@${this.selectedMember} has no worktree to land.`, "error");
		this.confirm = { kind: "land", member: member.name, branch: member.branch };
		this.redraw();
	}

	private async runConfirmed(action: ConfirmAction): Promise<void> {
		try {
			if (action.kind === "kill") {
				const msg = await this.manager.removeMember(action.member, "killed from /swarm-ui");
				this.notify(msg);
			} else if (action.kind === "land") {
				const msg = await this.manager.land(action.member);
				this.notify(msg, msg.includes("failed") ? "error" : "info");
			} else {
				const msg = await this.manager.stop("stopped from /swarm-ui");
				this.notify(msg);
			}
		} catch (err) {
			this.notify(err instanceof Error ? err.message : String(err), "error");
		}
	}

	private redraw(): void {
		this.invalidate();
		this.tui.requestRender();
	}

	private setTab(tab: Tab): void {
		this.tab = tab;
		this.offset = 0;
		this.follow = tab === "board";
		this.reveal = true;
		if (tab === "members" && this.selectedMember === undefined) {
			this.selectedMember = this.manager.swarm?.members[0]?.name;
		}
		this.redraw();
	}

	private pageSize(): number {
		return Math.max(1, (this.layout?.bodyHeight ?? 12) - 2);
	}

	private scrollBy(delta: number): void {
		this.follow = false;
		this.reveal = false;
		this.offset = Math.max(0, this.offset + delta);
		this.redraw();
	}

	private move(delta: number): void {
		if (this.tab === "members") return this.moveMember(delta);
		if (this.tab === "overview" || this.tab === "timeline") return this.scrollBy(delta);
		return this.movePost(delta);
	}

	private movePost(delta: number): void {
		const snap = buildSwarmSnapshot(this.manager);
		const posts = this.filteredPosts(snap.posts);
		if (!posts.length) return;
		const index = posts.findIndex((p) => p.seq === this.selectedPost);
		const next = index < 0 ? (delta > 0 ? 0 : posts.length - 1) : clamp(index + delta, 0, posts.length - 1);
		this.selectedPost = posts[next].seq;
		this.follow = false;
		this.reveal = true;
		this.redraw();
	}

	private orderedMembers(members: MemberSnapshot[]): MemberSnapshot[] {
		const rank: Record<SwarmMember["state"], number> = { working: 0, waiting: 1, stopped: 2, killed: 3 };
		return [...members].sort((a, b) => rank[a.state] - rank[b.state]);
	}

	private moveMember(delta: number): void {
		const snap = buildSwarmSnapshot(this.manager);
		const members = this.orderedMembers(snap.members);
		if (!members.length) return;
		const index = members.findIndex((m) => m.name === this.selectedMember);
		const next = index < 0 ? (delta > 0 ? 0 : members.length - 1) : clamp(index + delta, 0, members.length - 1);
		this.selectedMember = members[next].name;
		this.follow = false;
		this.reveal = true;
		this.redraw();
	}

	private jump(where: "start" | "end"): void {
		const snap = buildSwarmSnapshot(this.manager);
		if (this.tab === "members") {
			const members = this.orderedMembers(snap.members);
			if (members.length) {
				this.selectedMember = (where === "start" ? members[0] : members[members.length - 1]).name;
				this.reveal = true;
			}
			return this.redraw();
		}
		if (this.tab === "timeline") {
			this.cursor = where === "start" ? 0 : -1;
			this.stopPlay();
			return this.redraw();
		}
		if (this.tab === "overview") {
			this.offset = where === "start" ? 0 : 99999;
			return this.redraw();
		}
		const posts = this.filteredPosts(snap.posts);
		if (!posts.length) return;
		this.selectedPost = (where === "start" ? posts[0] : posts[posts.length - 1]).seq;
		this.follow = where === "end";
		this.reveal = true;
		this.redraw();
	}

	private activate(): void {
		if (this.tab === "board") {
			if (this.selectedPost === undefined) return;
			this.toggleExpanded(this.selectedPost);
			return;
		}
		if (this.tab === "members" && this.selectedMember) {
			this.memberFilter = this.selectedMember;
			this.follow = true;
			this.reveal = true;
			this.setTab("board");
		}
	}

	private toggleExpanded(post: number): void {
		if (this.expanded.has(post)) this.expanded.delete(post);
		else this.expanded.add(post);
		this.reveal = true;
		this.redraw();
	}

	private cycleMemberFilter(): void {
		const names = ["coordinator", "user", ...(this.manager.swarm?.members ?? []).map((m) => m.name)];
		const index = this.memberFilter ? names.findIndex((n) => n.toLowerCase() === this.memberFilter?.toLowerCase()) : -1;
		this.memberFilter = index + 1 >= names.length ? undefined : names[index + 1];
		this.follow = true;
		this.offset = 0;
		this.reveal = true;
		this.redraw();
	}

	private cycleChannelFilter(): void {
		const channels = (this.manager.swarm?.channels ?? []).map((c) => c.name);
		if (!channels.some((c) => c.toLowerCase() === MAIN)) channels.unshift(MAIN);
		if (channels.length <= 1) {
			this.channelFilter = undefined;
			return this.notify("Only #main channel exists.");
		}
		const index = this.channelFilter ? channels.findIndex((c) => c.toLowerCase() === this.channelFilter?.toLowerCase()) : -1;
		this.channelFilter = index + 1 >= channels.length ? undefined : channels[index + 1];
		this.follow = true;
		this.offset = 0;
		this.reveal = true;
		this.redraw();
	}

	private liveCursor(): number {
		return this.manager.posts.length;
	}

	private stepCursor(delta: number): void {
		this.stopPlay();
		const current = this.cursor === -1 ? this.liveCursor() : this.cursor;
		this.cursor = clamp(current + delta, 0, this.liveCursor());
		this.redraw();
	}

	private togglePlay(): void {
		if (this.playTimer) return this.stopPlay();
		this.cursor = 0;
		this.playTimer = setInterval(() => {
			if (this.cursor >= this.liveCursor()) return this.stopPlay();
			this.cursor += 1;
			this.redraw();
		}, 450);
		this.playTimer.unref?.();
		this.redraw();
	}

	private stopPlay(): void {
		if (this.playTimer) clearInterval(this.playTimer);
		this.playTimer = undefined;
		this.redraw();
	}

	private filteredPosts(posts: PostSnapshot[]): PostSnapshot[] {
		return posts.filter((p) => {
			if (this.channelFilter && p.channel.toLowerCase() !== this.channelFilter.toLowerCase()) return false;
			if (this.alertsOnly && p.kind !== "error" && p.kind !== "question") return false;
			if (this.memberFilter) {
				const needle = this.memberFilter.toLowerCase();
				if (p.from.toLowerCase() !== needle && !p.to.some((x) => x.toLowerCase() === needle)) return false;
			}
			return true;
		});
	}

	// ------------------------------------------------------------------- render

	render(width: number): string[] {
		const termRows = Number(this.tui?.terminal?.rows ?? 40);
		const height = Math.max(10, Math.min(Math.floor(termRows * HEIGHT_RATIO), termRows - 2));
		const inner = Math.max(20, width - 2);
		const hasBottomBar = Boolean(this.compose || this.confirm || (this.toast && Date.now() < this.toast.until));
		const bodyHeight = Math.max(1, height - (hasBottomBar ? 5 : 4));
		const t = this.theme;
		const snap = buildSwarmSnapshot(this.manager);

		if (!snap.hasSwarm || !snap.meta) {
			const body: string[] = [
				"",
				t.fg("muted", "  No swarm in this session."),
				"",
				`  ${t.fg("accent", "/swarm <task>")}  ${t.fg("muted", "start a swarm for a task")}`,
				`  ${t.fg("accent", "/swarm-ui")}      ${t.fg("muted", "reopen this TUI console")}`,
				`  ${t.fg("accent", "/swarm-web")}     ${t.fg("muted", "open the local web dashboard")}`,
				`  ${t.fg("accent", "/swarm-stop")}    ${t.fg("muted", "put the workers to sleep")}`,
			];
			while (body.length < bodyHeight) body.push("");
			const lines = [
				this.topBar(inner, `${t.fg("accent", "◎")} ${t.bold("swarm")}`, t.fg("muted", "no swarm")),
				this.row(inner, ""),
				this.separator(inner, t.fg("muted", "start one"), ""),
				...body.slice(0, bodyHeight).map((line) => this.row(inner, line)),
				this.bottomBar(inner, this.footerHint(inner)),
			];
			return lines.map((line) => truncateToWidth(line, width));
		}

		const isSplit = inner >= SPLIT_MIN_INNER && (this.tab === "board" || this.tab === "members");
		const leftWidth = isSplit ? Math.floor(inner * (this.tab === "board" ? 0.56 : 0.48)) : inner;
		const rightWidth = isSplit ? inner - leftWidth - 1 : 0;

		const body = this.buildBody(snap, leftWidth, isSplit);

		// Resolve scroll offset cleanly before slicing.
		const maxOffset = Math.max(0, body.lines.length - bodyHeight);
		if (this.follow) {
			this.offset = this.tab === "board" ? this.cleanBottomOffset(body, bodyHeight) : 0;
		} else {
			this.offset = clamp(this.offset, 0, maxOffset);
		}
		if (this.reveal) {
			if (this.tab === "board" && this.selectedPost !== undefined) {
				this.offset = this.revealBlock(body.blocks, this.selectedPost, bodyHeight, body.lines.length);
			} else if (this.tab === "members" && this.selectedMember !== undefined) {
				this.offset = this.revealBlock(body.blocks, this.selectedMember, bodyHeight, body.lines.length);
			}
			this.reveal = false;
		}

		const visibleLeft = body.lines.slice(this.offset, this.offset + bodyHeight);
		while (visibleLeft.length < bodyHeight) visibleLeft.push("");

		const visibleRight = isSplit ? this.buildDetailPane(snap, rightWidth, bodyHeight) : [];

		const tabs = this.tabBar();
		const state =
			this.tab === "timeline"
				? this.cursor === -1
					? "live"
					: `replay #${this.cursor}/${this.liveCursor()}`
				: this.scrollLabel(body.lines.length, bodyHeight);
		const top = this.topBar(
			inner,
			`${t.fg("accent", "◎")} ${t.bold("swarm")} ${t.fg("dim", "·")} ${t.bold(snap.meta.title)}`,
			this.statusPill(snap.meta.status),
		);
		const metrics = this.metricsLine(snap, inner);
		const sep = this.separator(
			inner,
			tabs.text,
			`${this.filterLabel()} ${t.fg("dim", "·")} ${this.followLabel()} ${t.fg("dim", "·")} ${t.fg("muted", state)}`,
		);

		const frame: string[] = [top, this.row(inner, metrics), sep];
		const divider = t.fg("borderMuted", "│");
		for (let i = 0; i < bodyHeight; i++) {
			const offsetLine = this.offset + i;
			const thumb = this.scrollThumb(offsetLine, body.lines.length, bodyHeight);
			const content = isSplit
				? `${padTo(visibleLeft[i], leftWidth)}${divider}${padTo(visibleRight[i] ?? "", rightWidth)}`
				: visibleLeft[i];
			frame.push(this.row(inner, content, thumb));
		}

		if (hasBottomBar) {
			frame.push(this.row(inner, this.actionBar(inner)));
		}
		frame.push(this.bottomBar(inner, this.footerHint(inner)));

		this.layout = {
			height,
			bodyTop: 3,
			bodyHeight,
			bodyLines: body.lines.length,
			offset: this.offset,
			leftWidth: isSplit ? leftWidth : 0,
			tabHits: tabs.hits.map((h) => ({ ...h, start: h.start + 2, end: h.end + 2 })),
			blockAt: body.blockAt,
			memberAt: body.memberAt,
		};

		return frame.map((line) => truncateToWidth(line, width));
	}

	/** Anchor follow mode to bottom without leaving a single stray wrapped line from an older post at top. */
	private cleanBottomOffset(body: { lines: string[]; blocks: Block[] }, bodyHeight: number): number {
		const maxOffset = Math.max(0, body.lines.length - bodyHeight);
		if (!maxOffset || !body.blocks.length) return maxOffset;
		const hit = body.blocks.find((b) => b.start < maxOffset && b.start + b.height > maxOffset);
		if (hit && hit.start + hit.height - maxOffset <= 1) {
			return clamp(hit.start + hit.height, 0, maxOffset);
		}
		return maxOffset;
	}

	private revealBlock(blocks: Block[], key: string | number, bodyHeight: number, totalLines: number): number {
		const maxOffset = Math.max(0, totalLines - bodyHeight);
		const block = blocks.find((b) => b.key === key);
		if (!block) return clamp(this.offset, 0, maxOffset);
		let offset = this.offset;
		if (block.start < offset) offset = block.start;
		else if (block.start + block.height > offset + bodyHeight) {
			offset = block.height >= bodyHeight ? block.start : block.start + block.height - bodyHeight;
		}
		return clamp(offset, 0, maxOffset);
	}

	private actionBar(inner: number): string {
		const t = this.theme;
		if (this.confirm) {
			const msg =
				this.confirm.kind === "kill"
					? `Kill @${this.confirm.member} permanently?`
					: this.confirm.kind === "land"
						? `Land @${this.confirm.member} (${this.confirm.branch}) into workspace?`
						: "Stop active swarm and park all workers?";
			return padTo(`  ${t.fg("warning", t.bold("CONFIRM"))} ${msg} ${t.fg("accent", "[y/N]")}`, inner);
		}
		if (this.compose) {
			const prefix = `  ${t.fg("accent", `Post #${this.compose.channel}`)} ${t.fg("dim", ">")} `;
			const room = Math.max(10, inner - visibleWidth(prefix) - 2);
			const text = this.compose.text.length > room ? this.compose.text.slice(-room) : this.compose.text;
			return padTo(`${prefix}${text}${t.fg("accent", "▏")}`, inner);
		}
		if (this.toast && Date.now() < this.toast.until) {
			const color = this.toast.tone === "error" ? "error" : "success";
			return padTo(`  ${t.fg(color, "●")} ${truncateToWidth(this.toast.text, inner - 6, "…")}`, inner);
		}
		return padTo("", inner);
	}

	private scrollThumb(line: number, total: number, viewport: number): boolean {
		if (total <= viewport) return false;
		const size = Math.max(1, Math.round((viewport * viewport) / total));
		const maxStart = viewport - size;
		const start = Math.round((maxStart * this.offset) / Math.max(1, total - viewport));
		const local = line - this.offset;
		return local >= start && local < start + size;
	}

	private scrollLabel(total: number, viewport: number): string {
		if (total <= viewport) return "all";
		const top = Math.min(total, this.offset + 1);
		const bottom = Math.min(total, this.offset + viewport);
		return `${top}–${bottom}/${total}`;
	}

	private filterLabel(): string {
		const t = this.theme;
		const parts: string[] = [];
		if (this.channelFilter) parts.push(t.fg("mdLink", `#${this.channelFilter}`));
		if (this.memberFilter) parts.push(t.fg("accent", `@${this.memberFilter}`));
		if (this.alertsOnly) parts.push(t.fg("warning", "alerts"));
		return parts.length ? parts.join(" ") : t.fg("muted", "all");
	}

	private followLabel(): string {
		return this.follow ? this.theme.fg("success", "follow") : this.theme.fg("muted", "paused");
	}

	private statusPill(status: string): string {
		const t = this.theme;
		const active = this.manager.active;
		if (status === "active") return t.fg(active ? "success" : "warning", `${active ? "●" : "◐"} active`);
		if (status === "done") return t.fg("accent", "✓ done");
		return t.fg("muted", "■ stopped");
	}

	private metricsLine(snap: SwarmSnapshot, inner: number): string {
		const t = this.theme;
		const dot = t.fg("borderMuted", " · ");
		const parts: string[] = [];
		const add = (part: string) => {
			if (parts.length && visibleWidth(parts.join(dot)) + visibleWidth(dot) + visibleWidth(part) > inner - 2) return;
			parts.push(part);
		};
		if (snap.counts.working) add(`${t.fg("success", "●")} ${t.bold(String(snap.counts.working))} ${t.fg("muted", "working")}`);
		if (snap.counts.parked) add(`${t.fg("muted", "○")} ${t.bold(String(snap.counts.parked))} ${t.fg("muted", "parked")}`);
		if (snap.counts.stopped) add(`${t.fg("warning", "◐")} ${t.fg("warning", `${snap.counts.stopped} stopped`)}`);
		if (snap.counts.killed) add(`${t.fg("muted", "✕")} ${t.fg("muted", `${snap.counts.killed} killed`)}`);
		add(`${t.fg("muted", "board")} ${t.bold(`#${snap.counts.posts}`)}`);
		if (snap.budget) {
			const bColor = snap.budget.overBudget ? "error" : snap.budget.percent >= 80 ? "warning" : "muted";
			add(t.fg(bColor, `${snap.budget.elapsedLabel}/${snap.budget.budgetLabel}`));
		}
		if (snap.usage.input || snap.usage.output) add(t.fg("muted", `↑${compact(snap.usage.input)} ↓${compact(snap.usage.output)}`));
		if (snap.usage.cost) add(t.fg("muted", money(snap.usage.cost)));
		if (snap.webUrl) add(t.fg("mdLink", snap.webUrl));
		if (!parts.length) parts.push(t.fg("muted", "no members"));
		return padTo(` ${parts.join(dot)}`, inner);
	}

	private footerHint(inner = 200): string {
		const t = this.theme;
		const hint = (keys: string, label: string) => `${t.fg("accent", keys)} ${t.fg("muted", label)}`;
		const common = [hint("p", "post"), hint("W", "web"), hint("tab", "views"), hint("q", "close")];
		const hints =
			this.tab === "board"
				? [hint("↑↓", "select"), hint("r", "reply"), hint("/", "@member"), hint("c", "#chan"), hint("e", "alerts"), ...common]
				: this.tab === "members"
					? [hint("↑↓", "select"), hint("enter", "posts"), hint("w", "wake"), hint("m", "land"), hint("x", "kill"), ...common]
					: this.tab === "timeline"
						? [hint("←→", "replay"), hint("space", "play"), hint("L", "live"), ...common]
						: [hint("↑↓", "scroll"), hint("S", "stop"), ...common];
		const sep = t.fg("borderMuted", " · ");
		while (hints.length > 1 && visibleWidth(hints.join(sep)) > inner - 2) hints.splice(hints.length - 2, 1);
		return hints.join(sep);
	}

	// --------------------------------------------------------------------- frame

	private topBar(inner: number, left: string, right: string): string {
		const t = this.theme;
		return `${t.fg("border", "┌")}${this.bar(left, right, inner, t.fg("borderMuted", "─"))}${t.fg("border", "┐")}`;
	}

	private separator(inner: number, left: string, right: string): string {
		const t = this.theme;
		return `${t.fg("border", "├")}${this.bar(left, right, inner, t.fg("borderMuted", "─"))}${t.fg("border", "┤")}`;
	}

	private bottomBar(inner: number, left: string): string {
		const t = this.theme;
		return `${t.fg("border", "└")}${this.bar(left, "", inner, t.fg("borderMuted", "─"))}${t.fg("border", "┘")}`;
	}

	private bar(left: string, right: string, inner: number, fill: string): string {
		const r = right ? ` ${right} ` : "";
		const rw = visibleWidth(r);
		let label = left ? ` ${left} ` : "";
		if (visibleWidth(label) + rw > inner) {
			label = ` ${truncateToWidth(left, Math.max(0, inner - rw - 2), "…")} `;
		}
		const gap = Math.max(0, inner - visibleWidth(label) - rw);
		return label + fill.repeat(gap) + r;
	}

	private row(inner: number, content: string, thumb = false): string {
		const t = this.theme;
		const edge = thumb ? t.fg("scrollbarThumb", "┃") : t.fg("border", "│");
		return `${t.fg("border", "│")}${padTo(content, inner)}${edge}`;
	}

	private tabBar(): { text: string; hits: { tab: Tab; start: number; end: number }[] } {
		const t = this.theme;
		let text = "";
		const hits: { tab: Tab; start: number; end: number }[] = [];
		TABS.forEach((tab, index) => {
			if (index) text += t.fg("borderMuted", " ");
			const label = ` ${tab.label} `;
			const start = visibleWidth(text);
			text += tab.id === this.tab ? t.fg("accent", t.bold(label)) : t.fg("muted", label);
			hits.push({ tab: tab.id, start, end: start + visibleWidth(label) });
		});
		return { text, hits };
	}

	// ---------------------------------------------------------------------- body

	private buildBody(
		snap: SwarmSnapshot,
		width: number,
		isSplit: boolean,
	): {
		lines: string[];
		blocks: Block[];
		memberAt: (string | undefined)[];
		blockAt: (number | undefined)[];
	} {
		if (this.tab === "overview") return { lines: this.overviewLines(snap, width), blocks: [], memberAt: [], blockAt: [] };
		if (this.tab === "members") return this.memberLines(snap, width, isSplit);
		if (this.tab === "timeline") return { lines: this.timelineLines(snap, width), blocks: [], memberAt: [], blockAt: [] };
		return this.boardLines(snap, width, isSplit);
	}

	private overviewLines(snap: SwarmSnapshot, width: number): string[] {
		const t = this.theme;
		const meta = snap.meta!;
		const lines: string[] = [""];

		// Goal
		lines.push(`  ${t.fg("accent", t.bold("GOAL"))}`);
		for (const line of wrapTextWithAnsi(meta.task || "(no task)", Math.max(12, width - 6)).slice(0, 5)) {
			lines.push(`  ${line}`);
		}
		lines.push("");

		// Budget & Progress
		if (snap.budget) {
			const barWidth = clamp(Math.floor(width * 0.3), 12, 28);
			const bar = progressBar(t, snap.budget.percent, barWidth, snap.budget.overBudget);
			const statusNote = snap.budget.overBudget ? t.fg("error", " OVER BUDGET") : snap.budget.muted ? t.fg("success", " converging") : "";
			lines.push(
				`  ${t.fg("accent", t.bold("BUDGET"))}  ${bar} ${t.bold(`${snap.budget.elapsedLabel}`)} / ${snap.budget.budgetLabel} (${snap.budget.percent}%)${statusNote}`,
			);
			lines.push(
				`  ${t.fg("muted", "STATS ")}  ${plural(snap.counts.total, "member")} · ${plural(snap.counts.posts, "post")} · ${plural(snap.counts.doneMilestones, "milestone")} · ${plural(snap.counts.worktrees, "worktree")} · ${money(snap.usage.cost)}`,
			);
			lines.push("");
		}

		// Work Groups / Channels
		lines.push(`  ${t.fg("accent", t.bold("WORK GROUPS & CHANNELS"))}`);
		if (snap.groups.length) {
			for (const g of snap.groups) {
				const stats = [
					g.working ? t.fg("success", `${g.working} working`) : "",
					g.parked ? t.fg("muted", `${g.parked} parked`) : "",
					g.done ? t.fg("accent", `${g.done} done`) : "",
					t.fg("dim", `${g.postCount} posts`),
				]
					.filter(Boolean)
					.join(" · ");
				lines.push(`  ${t.bold(g.label)}  ${stats}`);
				if (g.topic) lines.push(`    ${t.fg("muted", truncateToWidth(g.topic, width - 8, "…"))}`);
			}
		} else {
			for (const ch of snap.channels) {
				lines.push(`  ${t.fg("mdLink", `#${ch.name}`)}  ${t.fg("muted", `${ch.postCount} posts · ${ch.memberNames.length} members`)}`);
			}
		}
		lines.push("");

		// Milestones ([done])
		const donePosts = snap.posts.filter((p) => p.isDone).slice(-5);
		lines.push(`  ${t.fg("accent", t.bold("MILESTONES"))} ${t.fg("muted", `(${donePosts.length})`)}`);
		if (!donePosts.length) {
			lines.push(t.fg("muted", "  No [done] reports yet."));
		} else {
			for (const p of donePosts) {
				const firstLine = p.text.split("\n")[0] ?? "";
				lines.push(`  ${t.fg("success", "✓")} ${t.fg("accent", `#${p.seq}`)} ${t.bold(`@${p.from}`)} ${truncateToWidth(firstLine, Math.max(10, width - 22), "…")}`);
			}
		}
		lines.push("");

		// Artifacts / Screenshots
		if (snap.artifacts.length) {
			lines.push(`  ${t.fg("accent", t.bold("ARTIFACTS & SCREENSHOTS"))} ${t.fg("muted", `(${snap.artifacts.length})`)}`);
			for (const a of snap.artifacts.slice(0, 6)) {
				const tag = a.isImage ? t.fg("accent", "[img]") : t.fg("muted", "[file]");
				const ok = a.exists ? "" : t.fg("warning", " (missing)");
				lines.push(`  ${tag} ${truncateToWidth(a.rawPath, Math.max(10, width - 28), "…")} ${t.fg("dim", `#${a.seq} @${a.from}`)}${ok}`);
			}
			lines.push("");
		}

		// Web dashboard link
		if (snap.webUrl) {
			lines.push(`  ${t.fg("accent", t.bold("WEB DASHBOARD"))}  ${t.fg("mdLink", snap.webUrl)}`);
		} else {
			lines.push(`  ${t.fg("muted", "Tip: press W (or run /swarm-web) to open the local visual dashboard with SVG graph & image preview.")}`);
		}
		return lines;
	}

	private boardLines(
		snap: SwarmSnapshot,
		width: number,
		isSplit: boolean,
	): {
		lines: string[];
		blocks: Block[];
		memberAt: (string | undefined)[];
		blockAt: (number | undefined)[];
	} {
		const t = this.theme;
		const posts = this.filteredPosts(snap.posts);
		const lines: string[] = [];
		const blocks: Block[] = [];
		const blockAt: (number | undefined)[] = [];

		if (!posts.length) {
			const status = snap.meta?.status;
			const hasFilter = Boolean(this.memberFilter || this.channelFilter || this.alertsOnly);
			const reason = hasFilter
				? ["No posts match the current filter.", "Press 0 to reset filters, / for member, c for channel."]
				: status === "done"
					? ["No posts on this board.", "The swarm finished without a board record."]
					: status === "stopped"
						? ["No posts on this board.", "The swarm was stopped before anyone wrote."]
						: ["No posts yet.", "The coordinator is splitting the work."];
			return { lines: ["", t.fg("muted", `  ${reason[0]}`), t.fg("muted", `  ${reason[1]}`)], blocks, memberAt: [], blockAt: [] };
		}

		if (this.selectedPost === undefined || !posts.some((p) => p.seq === this.selectedPost)) {
			this.selectedPost = posts[posts.length - 1].seq;
		}

		const push = (line: string, blockIdx?: number) => {
			lines.push(line);
			blockAt.push(blockIdx ?? blocks.length);
		};

		const previewLimit = isSplit ? 1 : PREVIEW_LINES;

		for (const post of posts) {
			const start = lines.length;
			const selected = post.seq === this.selectedPost;
			push(this.postHeader(post, width, selected));

			const body = (post.text || "(empty)").replace(/\t/g, "  ");
			if (isSplit) {
				const firstLine = body.split("\n").map((l) => l.trim()).find(Boolean) ?? "(empty)";
				push(`    ${highlightInline(t, truncateToWidth(firstLine, Math.max(8, width - 6), "…"))}`);
			} else {
				const wrapped = wrapTextWithAnsi(body, Math.max(8, width - 6));
				const expanded = this.expanded.has(post.seq);
				const hidden = wrapped.length - previewLimit;
				const shown = !expanded && hidden > 0 ? wrapped.slice(0, previewLimit) : wrapped;
				for (const line of shown) {
					push(`    ${highlightInline(t, truncateToWidth(line, width - 5, ""))}`);
				}
				if (!expanded && hidden > 0) {
					push(t.fg("muted", `    … ${plural(hidden, "more line")} · enter`));
				}
			}

			blocks.push({ key: post.seq, start, height: lines.length - start });
			push("");
		}

		if (this.follow && posts.length) {
			lines.pop();
			blockAt.pop();
		}

		return { lines, blocks, memberAt: [], blockAt };
	}

	private postHeader(post: PostSnapshot, width: number, selected: boolean): string {
		const t = this.theme;
		const gutter = selected ? t.fg("accent", "▎") : " ";
		const wide = width - 2;

		const name = post.from === "coordinator" || post.from === "user" ? t.bold(t.fg("accent", `@${post.from}`)) : t.bold(`@${post.from}`);
		const chan = post.channel && post.channel !== MAIN ? `${t.fg("mdLink", `#${post.channel}`)} ` : "";
		const badge = post.isDone ? `${t.fg("success", "✓")} ` : "";
		const base = `${badge}${t.fg("accent", `#${post.seq}`)} ${chan}${name}`;
		const kind = t.fg(KIND_COLOR[post.kind] ?? "muted", post.kind);
		const right = `${kind} ${t.fg("muted", clock(post.ts))}`;

		const room = Math.max(0, wide - visibleWidth(right) - 2);
		const head = `${base} ${t.fg("dim", "→")} ${this.recipientLabel(post)}`;
		const clipped = truncateToWidth(head, room, "…");
		const gap = Math.max(1, wide - visibleWidth(clipped) - visibleWidth(right));
		return `${gutter} ${clipped}${" ".repeat(gap)}${right}`;
	}

	private recipientLabel(post: PostSnapshot): string {
		if (!post.to.length) return this.theme.fg("muted", "nobody");
		const names = post.to.map((name) => `@${name}`);
		if (names.length <= 2) return names.join(" ");
		return `${names.slice(0, 2).join(" ")} ${this.theme.fg("muted", `+${names.length - 2}`)}`;
	}

	private memberLines(
		snap: SwarmSnapshot,
		width: number,
		isSplit: boolean,
	): {
		lines: string[];
		blocks: Block[];
		memberAt: (string | undefined)[];
		blockAt: (number | undefined)[];
	} {
		const t = this.theme;
		const lines: string[] = [];
		const blocks: Block[] = [];
		const memberAt: (string | undefined)[] = [];

		if (!snap.members.length) {
			return { lines: ["", t.fg("muted", "  No members yet — ask the coordinator to add some.")], blocks, memberAt, blockAt: [] };
		}

		const ordered = this.orderedMembers(snap.members);
		if (!this.selectedMember || !ordered.some((m) => m.name === this.selectedMember)) {
			this.selectedMember = ordered[0].name;
		}

		const names = ordered.map((m) => `@${m.name}`);
		const nameWidth = clamp(Math.max(10, ...names.map((n) => visibleWidth(n))), 10, 18);
		const showRole = width >= 54;
		const showCost = width >= 60;
		const roleWidth = showRole ? 8 : 0;
		const costWidth = showCost ? 7 : 0;
		const fixed = 4 + (nameWidth + 1) + (showRole ? roleWidth + 1 : 0) + 7 + costWidth;
		const activityWidth = Math.max(6, width - 2 - fixed);

		const push = (line: string, owner?: string) => {
			lines.push(line);
			memberAt.push(owner);
		};

		const header = [
			"    ",
			padTo(t.fg("muted", "MEMBER"), nameWidth + 1),
			showRole ? padTo(t.fg("muted", "ROLE"), roleWidth + 1) : "",
			padTo(t.fg("muted", "ACTIVITY"), activityWidth),
			rightAlign(t.fg("muted", "LAST"), 7),
			showCost ? rightAlign(t.fg("muted", "COST"), costWidth) : "",
		].join("");
		push("");
		push(truncateToWidth(header, width - 2, ""));
		push("");

		const row = (member: MemberSnapshot) => {
			const start = lines.length;
			const selected = member.name === this.selectedMember;
			const gutter = selected ? t.fg("accent", "▎") : " ";
			const glyph = stateGlyph(t, member.state);
			const wt = member.worktree ? t.fg("mdLink", "⎇") : "";
			const name = padTo(
				selected ? t.bold(t.fg("accent", `@${member.name}${wt}`)) : t.bold(`@${member.name}${wt}`),
				nameWidth + 1,
			);
			const role = showRole ? padTo(t.fg("muted", member.role), roleWidth + 1) : "";
			const activity = padTo(t.fg(member.state === "working" ? "text" : "dim", member.activityLabel), activityWidth);
			const last = rightAlign(
				member.pendingSeq ? t.fg("warning", `#${member.pendingSeq}`) : member.lastPost ? t.fg("muted", `#${member.lastPost}`) : t.fg("muted", "—"),
				7,
			);
			const cost = showCost ? rightAlign(t.fg("muted", money(member.usage.cost)), costWidth) : "";
			push(truncateToWidth(`${gutter} ${glyph} ${name}${role}${activity}${last}${cost}`, width - 2, ""), member.name);
			blocks.push({ key: member.name, start, height: 1 });
		};

		const section = (label: string, list: MemberSnapshot[], color: string) => {
			if (!list.length) return;
			push(`  ${t.fg(color, label.toUpperCase())} ${t.fg("muted", String(list.length))}`);
			for (const member of list) row(member);
			push("");
		};

		section("working", ordered.filter((m) => m.state === "working"), "success");
		section("parked", ordered.filter((m) => m.state === "waiting"), "muted");
		section("stopped", ordered.filter((m) => m.state === "stopped"), "warning");
		section("killed", ordered.filter((m) => m.state === "killed"), "dim");

		if (!isSplit) {
			const sel = ordered.find((m) => m.name === this.selectedMember);
			if (sel) {
				push(t.fg("borderMuted", `  ${"─".repeat(Math.max(8, width - 4))}`));
				push(`  ${t.bold(t.fg("accent", `@${sel.name}`))} ${t.fg("muted", `· ${sel.role} · ${sel.stateLabel} · ${sel.channels.map((c) => `#${c}`).join(" ")}`)}`);
				if (sel.branch) push(`  ${t.fg("mdLink", `branch ${sel.branch}`)}${sel.worktree ? t.fg("dim", ` (${sel.worktree})`) : ""}`);
				for (const bl of wrapTextWithAnsi(sel.brief, Math.max(10, width - 6)).slice(0, 4)) {
					push(`  ${t.fg("muted", bl)}`);
				}
			}
		}

		return { lines, blocks, memberAt, blockAt: [] };
	}

	private buildDetailPane(snap: SwarmSnapshot, width: number, height: number): string[] {
		const t = this.theme;
		const out: string[] = [];
		const push = (line: string) => {
			if (out.length < height) out.push(truncateToWidth(line, width, "…"));
		};

		if (this.tab === "board") {
			const posts = this.filteredPosts(snap.posts);
			const post = posts.find((p) => p.seq === this.selectedPost) ?? posts[posts.length - 1];
			if (!post) {
				push("");
				push(t.fg("muted", "  Select a post to inspect."));
				return out;
			}
			push("");
			push(`  ${t.fg("accent", t.bold(`#${post.seq}`))} ${t.fg("mdLink", `#${post.channel}`)} ${t.bold(`@${post.from}`)} ${t.fg("dim", "→")} ${this.recipientLabel(post)}`);
			push(`  ${t.fg(KIND_COLOR[post.kind] ?? "muted", post.kind)} ${t.fg("muted", `· ${clock(post.ts)}`)} ${post.isDone ? t.fg("success", "· [done]") : ""}`);
			push(t.fg("borderMuted", `  ${"─".repeat(Math.max(4, width - 4))}`));
			const wrapped = wrapTextWithAnsi((post.text || "(empty)").replace(/\t/g, "  "), Math.max(10, width - 5));
			for (const line of wrapped) {
				if (out.length >= height - (post.artifacts.length ? 2 : 0)) break;
				push(`  ${highlightInline(t, line)}`);
			}
			if (post.artifacts.length && out.length < height) {
				push(t.fg("mdLink", `  📎 ${post.artifacts.join(", ")}`));
			}
			return out;
		}

		if (this.tab === "members") {
			const member = snap.members.find((m) => m.name === this.selectedMember) ?? snap.members[0];
			if (!member) {
				push("");
				push(t.fg("muted", "  Select a member to inspect."));
				return out;
			}
			push("");
			push(`  ${stateGlyph(t, member.state)} ${t.bold(t.fg("accent", `@${member.name}`))} ${t.fg("muted", `(${member.role} · ${member.stateLabel})`)}`);
			const metaBits = [
				member.model ? `model ${member.model}` : "default model",
				`runs ${member.runs}`,
				member.parkedDurationMs ? `parked ${duration(member.parkedDurationMs)}` : "",
			].filter(Boolean);
			push(`  ${t.fg("muted", metaBits.join(" · "))}`);
			push(`  ${t.fg("mdLink", member.channels.map((c) => `#${c}`).join(" "))} ${t.fg("dim", `(home #${member.homeChannel})`)}`);
			push(
				`  ${t.fg("muted", `tokens ↑${compact(member.usage.input)} ↓${compact(member.usage.output)} cache ${compact(member.usage.cacheRead)} · ${money(member.usage.cost)}`)}`,
			);
			if (member.branch) {
				push(`  ${t.fg("mdLink", `⎇ ${member.branch}`)}${member.worktree ? t.fg("success", " (worktree active)") : t.fg("dim", " (landed)")}`);
			}
			if (member.error) {
				push(`  ${t.fg("error", `error: ${member.error}`)}`);
			}
			push(t.fg("borderMuted", `  ${"─".repeat(Math.max(4, width - 4))}`));

			if (member.recentEvents.length && out.length < height - 2) {
				push(`  ${t.fg("accent", t.bold("RECENT ACTIVITY"))}`);
				for (const ev of member.recentEvents.slice(-6).reverse()) {
					push(`  ${t.fg("dim", clock(ev.ts))} ${ev.label}`);
				}
				push("");
			}

			const recentPosts = snap.posts.filter((p) => p.from.toLowerCase() === member.name.toLowerCase()).slice(-3).reverse();
			if (recentPosts.length && out.length < height - 2) {
				push(`  ${t.fg("accent", t.bold("LATEST POSTS"))}`);
				for (const p of recentPosts) {
					const first = (p.text.split("\n")[0] ?? "").trim();
					push(`  ${t.fg("accent", `#${p.seq}`)} ${t.fg("muted", p.kind)} ${first}`);
				}
				push("");
			}

			if (out.length < height - 2) {
				push(`  ${t.fg("accent", t.bold("BRIEF"))}`);
				const briefLines = wrapTextWithAnsi(member.brief || "(empty)", Math.max(10, width - 5));
				const room = Math.max(2, height - out.length - 1);
				for (const bl of briefLines.slice(0, room)) push(`  ${t.fg("muted", bl)}`);
				if (briefLines.length > room) push(t.fg("dim", `  … (${briefLines.length - room} more lines)`));
			}
			return out;
		}

		return out;
	}

	private timelineLines(snap: SwarmSnapshot, width: number): string[] {
		const t = this.theme;
		const all = snap.posts;
		const cursor = this.cursor === -1 ? all.length : clamp(this.cursor, 0, all.length);
		const graph = computeGraph(all, snap.members, cursor);
		const out: string[] = [""];

		const posLabel = this.cursor === -1 ? t.fg("success", "LIVE") : t.fg("warning", `REPLAY #${cursor}/${all.length}`);
		const barWidth = clamp(Math.floor(width * 0.35), 10, 32);
		const pct = all.length ? Math.round((cursor / all.length) * 100) : 100;
		out.push(`  ${t.fg("accent", t.bold("TIMELINE"))}  ${progressBar(t, pct, barWidth)}  ${posLabel}  ${t.fg("muted", `${plural(cursor, "post")} · ${plural(graph.totalMentions, "mention")}`)}`);
		out.push("");

		// Top communication edges (readable full names, no cryptic 3-char matrix).
		out.push(`  ${t.fg("accent", t.bold("COMMUNICATION FLOW"))}`);
		if (!graph.edges.length) {
			out.push(t.fg("muted", "  No direct mentions up to this point — posts addressed to nobody draw no link."));
		} else {
			const maxCount = Math.max(1, ...graph.edges.map((e) => e.count));
			const flowBarMax = clamp(Math.floor(width * 0.25), 8, 22);
			for (const edge of graph.edges.slice(0, 8)) {
				const filled = Math.max(1, Math.round((edge.count / maxCount) * flowBarMax));
				const color = edge.count >= 5 ? "accent" : edge.count >= 3 ? "warning" : "success";
				const bar = t.fg(color, "━".repeat(filled)) + t.fg("borderMuted", "─".repeat(flowBarMax - filled));
				const label = padTo(`${t.bold(`@${edge.from}`)} ${t.fg("dim", "→")} ${t.bold(`@${edge.to}`)}`, clamp(Math.floor(width * 0.4), 20, 34));
				out.push(`  ${label}  ${bar}  ${t.bold(String(edge.count))} ${t.fg("dim", `(last #${edge.lastSeq})`)}`);
			}
		}

		out.push("");
		out.push(t.fg("borderMuted", `  ${"─".repeat(Math.max(10, width - 4))}`));

		// Synced post preview at the replay cursor.
		const activePost = cursor > 0 ? all[cursor - 1] : undefined;
		if (!activePost) {
			out.push(t.fg("muted", "  Replay at #0 (before the first post). Press → or space to step forward."));
		} else {
			out.push(
				`  ${t.fg("accent", t.bold(`AT #${activePost.seq}`))} ${t.fg("mdLink", `#${activePost.channel}`)} ${t.bold(`@${activePost.from}`)} ${t.fg("dim", "→")} ${this.recipientLabel(activePost)}  ${t.fg(KIND_COLOR[activePost.kind] ?? "muted", activePost.kind)} ${t.fg("muted", clock(activePost.ts))}`,
			);
			const wrapped = wrapTextWithAnsi((activePost.text || "(empty)").replace(/\t/g, "  "), Math.max(12, width - 6));
			for (const line of wrapped.slice(0, 8)) {
				out.push(`    ${highlightInline(t, line)}`);
			}
			if (wrapped.length > 8) out.push(t.fg("dim", `    … ${wrapped.length - 8} more lines`));
		}

		return out;
	}
}
