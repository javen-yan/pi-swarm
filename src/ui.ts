import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SwarmManager } from "./manager.ts";
import type { SwarmMember, SwarmPost } from "./types.ts";

type Tab = "board" | "members" | "graph";

const TABS: { id: Tab; label: string }[] = [
	{ id: "board", label: "Board" },
	{ id: "members", label: "Members" },
	{ id: "graph", label: "Graph" },
];

/**
 * Overlay geometry. Keep HEIGHT_RATIO in sync with `maxHeight`: the overlay slices the rendered
 * lines to maxHeight, so rendering more lines silently cuts the frame (and the key hints) off.
 */
function sizeEnv(name: string, fallback: string): string {
	const raw = process.env[name]?.trim();
	return raw && /^\d+(?:\.\d+)?%?$/.test(raw) ? raw : fallback;
}

const OVERLAY_WIDTH = sizeEnv("PI_SWARM_UI_WIDTH", "84%");
const OVERLAY_HEIGHT = sizeEnv("PI_SWARM_UI_HEIGHT", "80%");
const HEIGHT_RATIO = OVERLAY_HEIGHT.endsWith("%") ? Number.parseFloat(OVERLAY_HEIGHT) / 100 : 0.8;

export const SWARM_OVERLAY = {
	anchor: "center",
	width: OVERLAY_WIDTH,
	maxHeight: OVERLAY_HEIGHT,
	margin: 1,
	// Below this the frame cannot show a header, a body line and the key hints at once.
	visible: (width: number, height: number) => width >= 40 && height >= 12,
} as const;

/** Long board posts collapse to this many lines unless expanded. */
const PREVIEW_LINES = 4;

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

/** Pad or clip to an exact visible width. */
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

/** Four states, four glyphs: `waiting` is parked, `stopped` is gone but revivable, `killed` is final. */
function stateCell(state: SwarmMember["state"]): string {
	switch (state) {
		case "working":
			return "working";
		case "waiting":
			return "parked";
		case "stopped":
			return "stopped";
		default:
			return "killed";
	}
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

/** First `width` columns of a name, used for the graph abbreviations. */
function shortName(name: string, width: number): string {
	const clipped = truncateToWidth(name, width, "");
	return clipped || name.slice(0, 1);
}

interface Block {
	post: SwarmPost;
	start: number;
	height: number;
}

interface Layout {
	height: number;
	bodyTop: number;
	bodyHeight: number;
	bodyLines: number;
	offset: number;
	tabHits: { tab: Tab; start: number; end: number }[];
	blockAt: (number | undefined)[];
	memberAt: (string | undefined)[];
}

export class SwarmPane {
	private tab: Tab = "board";
	private offset = 0;
	private follow = true;
	private filter: string | undefined;
	private cursor = -1; // graph replay: -1 = live
	private selectedPost: number | undefined;
	private expanded = new Set<number>();
	private selectedMember: string | undefined;
	private reveal = true; // scroll the selection into view on next render
	private playTimer?: NodeJS.Timeout;
	private unsubscribe: () => void;
	private layout?: Layout;

	constructor(
		private manager: SwarmManager,
		private tui: any,
		private theme: any,
		_keybindings: any,
		private done: (value?: string) => void,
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

	// -------------------------------------------------------------------- input

	handleInput(data: string): void {
		const is = (id: string) => matchesKey(data, id as never);

		if (is("escape") || is("esc") || is("ctrl+c") || data === "q") return this.close();

		if (is("tab")) return this.setTab(TABS[(TABS.findIndex((t) => t.id === this.tab) + 1) % TABS.length].id);
		if (is("shift+tab"))
			return this.setTab(TABS[(TABS.findIndex((t) => t.id === this.tab) + TABS.length - 1) % TABS.length].id);
		if (data === "1") return this.setTab("board");
		if (data === "2") return this.setTab("members");
		if (data === "3") return this.setTab("graph");

		if (data === "f") {
			this.follow = !this.follow;
			if (this.follow) this.reveal = true;
			return this.redraw();
		}
		if (data === "g") return this.jump("start");
		if (data === "G") return this.jump("end");

		if (this.tab === "graph") {
			if (is("left") || data === "h") return this.stepCursor(-1);
			if (is("right") || data === "l") return this.stepCursor(1);
			if (is("space") || data === " ") return this.togglePlay();
			if (data === "L") {
				this.cursor = -1;
				this.stopPlay();
				return this.redraw();
			}
		}

		if (data === "/") return this.cycleFilter();

		if (is("up") || data === "k") return this.move(-1);
		if (is("down") || data === "j") return this.move(1);
		if (is("pageUp")) return this.scrollBy(-this.pageSize());
		if (is("pageDown")) return this.scrollBy(this.pageSize());
		if (is("home")) return this.jump("start");
		if (is("end")) return this.jump("end");
		if (is("enter") || is("return")) return this.activate();
	}

	handleMouse(event: any): any {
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

		// Tab bar lives on the separator line.
		if (y === 2) {
			const hit = layout.tabHits.find((h) => x >= h.start && x < h.end);
			if (!hit) return undefined;
			this.setTab(hit.tab);
			return { handled: true };
		}

		const row = y - layout.bodyTop;
		if (row < 0 || row >= layout.bodyHeight) return undefined;
		const bodyLine = layout.offset + row;

		if (this.tab === "members") {
			const name = layout.memberAt[bodyLine];
			if (!name) return undefined;
			this.selectedMember = name;
			this.filter = name;
			this.follow = true;
			this.reveal = true;
			this.setTab("board");
			return { handled: true };
		}

		if (this.tab !== "board") return undefined;
		const block = layout.blockAt[bodyLine];
		if (block === undefined) return undefined;
		const post = this.filteredPosts()[block];
		if (!post) return undefined;
		this.selectedPost = post.seq;
		this.toggleExpanded(post.seq);
		return { handled: true };
	}

	private redraw(): void {
		this.invalidate();
		this.tui.requestRender();
	}

	private setTab(tab: Tab): void {
		this.tab = tab;
		this.offset = 0;
		this.follow = true;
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
		if (this.tab === "graph") return this.scrollBy(delta);
		return this.movePost(delta);
	}

	private movePost(delta: number): void {
		const posts = this.filteredPosts();
		if (!posts.length) return;
		const index = posts.findIndex((p) => p.seq === this.selectedPost);
		const next = index < 0 ? (delta > 0 ? 0 : posts.length - 1) : clamp(index + delta, 0, posts.length - 1);
		this.selectedPost = posts[next].seq;
		this.follow = false;
		this.reveal = true;
		this.redraw();
	}

	private moveMember(delta: number): void {
		const members = this.manager.swarm?.members ?? [];
		if (!members.length) return;
		const index = members.findIndex((m) => m.name === this.selectedMember);
		const next = index < 0 ? (delta > 0 ? 0 : members.length - 1) : clamp(index + delta, 0, members.length - 1);
		this.selectedMember = members[next].name;
		this.redraw();
	}

	private jump(where: "start" | "end"): void {
		if (this.tab === "members") {
			const members = this.manager.swarm?.members ?? [];
			if (members.length) this.selectedMember = (where === "start" ? members[0] : members[members.length - 1]).name;
			return this.redraw();
		}
		if (this.tab === "graph") {
			this.cursor = where === "start" ? 0 : -1;
			this.stopPlay();
			return this.redraw();
		}
		const posts = this.filteredPosts();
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
			this.filter = this.selectedMember;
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

	private cycleFilter(): void {
		const names = ["coordinator", ...(this.manager.swarm?.members ?? []).map((m) => m.name)];
		const index = this.filter ? names.findIndex((n) => n.toLowerCase() === this.filter?.toLowerCase()) : -1;
		this.filter = index + 1 >= names.length ? undefined : names[index + 1];
		this.follow = true;
		this.offset = 0;
		this.reveal = true;
		this.redraw();
	}

	private totalPosts(): number {
		return this.manager.posts.length;
	}

	private liveCursor(): number {
		return this.totalPosts();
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
		}, 350);
		this.playTimer.unref?.();
		this.redraw();
	}

	private stopPlay(): void {
		if (this.playTimer) clearInterval(this.playTimer);
		this.playTimer = undefined;
		this.redraw();
	}

	private filteredPosts(): SwarmPost[] {
		const posts = this.manager.posts;
		if (!this.filter) return posts;
		const needle = this.filter.toLowerCase();
		return posts.filter((p) => p.from.toLowerCase() === needle || p.to.some((x) => x.toLowerCase() === needle));
	}

	// ------------------------------------------------------------------- render

	render(width: number): string[] {
		const termRows = Number(this.tui?.terminal?.rows ?? 40);
		const height = Math.max(8, Math.min(Math.floor(termRows * HEIGHT_RATIO), termRows - 2));
		const inner = Math.max(18, width - 2);
		const bodyHeight = Math.max(1, height - 4);
		const t = this.theme;

		if (!this.manager.swarm) {
			const body: string[] = [
				"",
				t.fg("muted", "  No swarm in this session."),
				"",
				`  ${t.fg("accent", "/swarm <task>")}  ${t.fg("muted", "start a swarm for a task")}`,
				`  ${t.fg("accent", "/swarm-ui")}      ${t.fg("muted", "reopen this pane")}`,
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

		const body = this.buildBody(inner);

		// Scroll resolution happens before slicing, so follow stays anchored to live content.
		const maxOffset = Math.max(0, body.lines.length - bodyHeight);
		if (this.follow) {
			this.offset = this.tab === "board" ? maxOffset : 0;
		} else {
			this.offset = clamp(this.offset, 0, maxOffset);
		}
		if (this.reveal) {
			this.offset = this.tab === "board" ? this.revealOffset(body, bodyHeight) : 0;
			this.reveal = false;
		}

		const visible = body.lines.slice(this.offset, this.offset + bodyHeight);
		while (visible.length < bodyHeight) visible.push("");

		const meta = this.manager.swarm;
		const state = this.tab === "graph" ? (this.cursor === -1 ? "live" : `replay ${this.cursor}/${this.liveCursor()}`) : this.scrollLabel(body.lines.length, bodyHeight);
		const tabs = this.tabBar();
		const top = this.topBar(
			inner,
			`${t.fg("accent", "◎")} ${t.bold("swarm")} ${t.fg("dim", "·")} ${t.bold(meta.title)}`,
			this.statusPill(meta.status),
		);
		const metrics = this.metricsLine(inner);
		const sep = this.separator(inner, tabs.text, `${this.filterLabel()} ${t.fg("dim", "·")} ${this.followLabel()} ${t.fg("dim", "·")} ${t.fg("muted", state)}`);

		const frame: string[] = [top, this.row(inner, metrics), sep];
		for (let i = 0; i < visible.length; i++) {
			const offsetLine = this.offset + i;
			const thumb = this.scrollThumb(offsetLine, body.lines.length, bodyHeight);
			frame.push(this.row(inner, visible[i], thumb));
		}
		frame.push(this.bottomBar(inner, this.footerHint(inner)));

		this.layout = {
			height,
			bodyTop: 3,
			bodyHeight,
			bodyLines: body.lines.length,
			offset: this.offset,
			tabHits: tabs.hits.map((h) => ({ ...h, start: h.start + 2, end: h.end + 2 })),
			blockAt: body.blockAt,
			memberAt: body.memberAt,
		};

		return frame.map((line) => truncateToWidth(line, width));
	}

	/** Keep the selection on screen without yanking a deliberately scrolled view. */
	private revealOffset(body: { lines: string[]; blocks: Block[] }, bodyHeight: number): number {
		const maxOffset = Math.max(0, body.lines.length - bodyHeight);
		const block = body.blocks.find((b) => b.post.seq === this.selectedPost);
		if (!block) return clamp(this.offset, 0, maxOffset);
		let offset = this.offset;
		if (block.start < offset) offset = block.start;
		else if (block.start + block.height > offset + bodyHeight) {
			offset = block.height >= bodyHeight ? block.start : block.start + block.height - bodyHeight;
		}
		return clamp(offset, 0, maxOffset);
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
		return this.filter ? `${this.theme.fg("muted", "filter")} ${this.theme.fg("accent", `@${this.filter}`)}` : `${this.theme.fg("muted", "all")}`;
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

	private metricsLine(inner: number): string {
		const t = this.theme;
		const meta = this.manager.swarm;
		if (!meta) return padTo("", inner);
		const active = meta.members.filter((m) => m.state === "working").length;
		const waiting = meta.members.filter((m) => m.state === "waiting").length;
		const retired = meta.members.filter((m) => m.state === "killed").length;
		const usage = this.manager.usage();
		const dot = t.fg("borderMuted", " · ");

		const parts: string[] = [];
		const add = (part: string) => {
			if (parts.length && visibleWidth(parts.join(dot)) + visibleWidth(dot) + visibleWidth(part) > inner - 2) return;
			parts.push(part);
		};
		if (active) add(`${t.fg("success", "●")} ${t.bold(String(active))} ${t.fg("muted", "working")}`);
		if (waiting) add(`${t.fg("muted", "○")} ${t.bold(String(waiting))} ${t.fg("muted", "parked")}`);
		if (retired) add(`${t.fg("muted", "✕")} ${t.fg("muted", `${retired} killed`)}`);
		add(`${t.fg("muted", "board")} ${t.bold(`#${this.totalPosts()}`)}`);
		if (usage.input || usage.output) add(t.fg("muted", `↑${compact(usage.input)} ↓${compact(usage.output)}`));
		if (usage.cost) add(t.fg("muted", money(usage.cost)));
		if (this.manager.activeRuns) add(t.fg("warning", `${this.manager.activeRuns} running`));
		if (!parts.length) parts.push(t.fg("muted", "no members"));
		return padTo(parts.join(dot), inner);
	}

	private footerHint(inner = 200): string {
		const t = this.theme;
		const hint = (keys: string, label: string) => `${t.fg("accent", keys)} ${t.fg("muted", label)}`;
		const common = [hint("tab", "views"), hint("/", "filter"), hint("q", "close")];
		const hints =
			this.tab === "board"
				? [hint("↑↓", "select"), hint("enter", "expand"), ...common]
				: this.tab === "members"
					? [hint("↑↓", "select"), hint("enter", "show posts"), ...common]
					: [hint("←→", "replay"), hint("space", "play"), hint("L", "live"), ...common];
		const sep = t.fg("borderMuted", "  ·  ");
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
			if (index) text += t.fg("borderMuted", "  ");
			const label = ` ${tab.label} `;
			const start = visibleWidth(text);
			text += tab.id === this.tab ? t.fg("accent", t.bold(label)) : t.fg("muted", label);
			hits.push({ tab: tab.id, start, end: start + visibleWidth(label) });
		});
		return { text, hits };
	}

	// ---------------------------------------------------------------------- body

	private buildBody(inner: number): {
		lines: string[];
		blocks: Block[];
		memberAt: (string | undefined)[];
		blockAt: (number | undefined)[];
	} {
		if (this.tab === "members") {
			const { lines, memberAt } = this.memberLines(inner);
			return { lines, blocks: [], memberAt, blockAt: [] };
		}
		if (this.tab === "graph") {
			return { lines: this.graphLines(inner), blocks: [], memberAt: [], blockAt: [] };
		}
		return this.boardLines(inner);
	}

	private boardLines(inner: number): {
		lines: string[];
		blocks: Block[];
		memberAt: (string | undefined)[];
		blockAt: (number | undefined)[];
	} {
		const t = this.theme;
		const posts = this.filteredPosts();
		const lines: string[] = [];
		const blocks: Block[] = [];
		const blockAt: (number | undefined)[] = [];

		if (!posts.length) {
			const status = this.manager.swarm?.status;
			const reason = this.filter
				? [`No posts from or to @${this.filter}.`, "Press / to cycle the filter."]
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

		const push = (line: string, block?: number) => {
			lines.push(line);
			blockAt.push(block ?? blocks.length);
		};

		for (const post of posts) {
			const start = lines.length;
			const selected = post.seq === this.selectedPost;
			push(this.postHeader(post, inner, selected));

			const body = (post.text || "(empty)").replace(/\t/g, "  ");
			const wrapped = wrapTextWithAnsi(body, Math.max(8, inner - 6));
			const expanded = this.expanded.has(post.seq);
			const hidden = wrapped.length - PREVIEW_LINES;
			const shown = !expanded && hidden > 0 ? wrapped.slice(0, PREVIEW_LINES) : wrapped;
			for (const line of shown) push(`    ${truncateToWidth(line, inner - 5, "")}`);
			if (!expanded && hidden > 0) push(t.fg("muted", `    … ${plural(hidden, "more line")} · enter`));

			blocks.push({ post, start, height: lines.length - start });
			push("");
		}

		if (this.follow && posts.length) {
			// drop the trailing separator so the newest post sits flush against the frame
			lines.pop();
			blockAt.pop();
		}

		return { lines, blocks, memberAt: [], blockAt };
	}

	private postHeader(post: SwarmPost, inner: number, selected: boolean): string {
		const t = this.theme;
		const gutter = selected ? t.fg("accent", "▎") : " ";
		const wide = inner - 2;

		const name = post.from === "coordinator" ? t.bold(t.fg("accent", `@${post.from}`)) : t.bold(`@${post.from}`);
		const chan = post.channel && post.channel !== "main" ? `${t.fg("accent", `#${post.channel}`)} ` : "";
		const base = `${t.fg("accent", `#${post.seq}`)} ${chan}${name}`;
		const kind = t.fg(KIND_COLOR[post.kind] ?? "muted", post.kind);
		const right = `${kind} ${t.fg("muted", clock(post.ts))}`;

		const room = Math.max(0, wide - visibleWidth(right) - 2);
		const head = `${base} ${t.fg("dim", "→")} ${this.recipientLabel(post)}`;
		const clipped = truncateToWidth(head, room, "…");
		const gap = Math.max(1, wide - visibleWidth(clipped) - visibleWidth(right));
		return `${gutter} ${clipped}${" ".repeat(gap)}${right}`;
	}

	private recipientLabel(post: SwarmPost): string {
		if (!post.to.length) return this.theme.fg("muted", "nobody");
		const names = post.to.map((name) => `@${name}`);
		if (names.length <= 2) return names.join(" ");
		return `${names.slice(0, 2).join(" ")} ${this.theme.fg("muted", `+${names.length - 2}`)}`;
	}

	private memberLines(inner: number): { lines: string[]; memberAt: (string | undefined)[] } {
		const t = this.theme;
		const meta = this.manager.swarm;
		const lines: string[] = [];
		if (!meta) return { lines, memberAt: [] };
		const memberAt: (string | undefined)[] = [];

		const names = meta.members.map((m) => `@${m.name}`);
		const nameWidth = clamp(Math.max(10, ...names.map((n) => visibleWidth(n))), 10, 18);
		const showRole = inner >= 58;
		const showState = inner >= 74;
		const showCost = inner >= 62;
		const roleWidth = showRole ? 8 : 0;
		const stateWidth = showState ? 10 : 0;
		const costWidth = showCost ? 8 : 0;

		// Content width is inner - 2. Columns: gutter(2) glyph(2) name(+1) role(+1) state activity last(8) cost.
		const fixed = 4 + (nameWidth + 1) + (showRole ? roleWidth + 1 : 0) + stateWidth + 8 + costWidth;
		const activityWidth = Math.max(6, inner - 2 - fixed);

		const push = (line: string, owner?: string) => {
			lines.push(line);
			memberAt.push(owner);
		};

		const header = [
			"    ",
			padTo(t.fg("muted", "MEMBER"), nameWidth + (showRole ? 1 : 0)),
			showRole ? padTo(t.fg("muted", "ROLE"), roleWidth + 1) : "",
			showState ? padTo(t.fg("muted", "STATE"), stateWidth) : "",
			padTo(t.fg("muted", "ACTIVITY"), activityWidth),
			rightAlign(t.fg("muted", "LAST"), 8),
			showCost ? rightAlign(t.fg("muted", "COST"), costWidth) : "",
		].join("");
		push("");
		push(truncateToWidth(header, inner - 2, ""));
		push("");

		if (!meta.members.length) {
			push(t.fg("muted", "  No members yet — ask the coordinator to add some."));
			return { lines, memberAt };
		}

		const row = (member: SwarmMember) => {
			const selected = member.name === this.selectedMember;
			const gutter = selected ? t.fg("accent", "▎") : " ";
			const glyph = stateGlyph(t, member.state);
			const name = padTo(selected ? t.bold(t.fg("accent", `@${member.name}`)) : t.bold(`@${member.name}`), nameWidth + (showRole ? 1 : 0));
			const role = showRole ? padTo(t.fg("muted", member.role), roleWidth + 1) : "";
			const state = showState ? padTo(stateCell(member.state), stateWidth) : "";
			const activity = padTo(t.fg(member.state === "working" ? "text" : "dim", this.activityOf(member)), activityWidth);
			const last = rightAlign(
				member.pendingSeq ? t.fg("warning", `#${member.pendingSeq}`) : member.lastPost ? t.fg("muted", `#${member.lastPost}`) : t.fg("muted", "—"),
				8,
			);
			const cost = showCost ? rightAlign(t.fg("muted", money(member.usage?.cost ?? 0)), costWidth) : "";
			push(truncateToWidth(`${gutter} ${glyph} ${name}${role}${state}${activity}${last}${cost}`, inner - 2, ""), member.name);
		};

		const section = (label: string, members: SwarmMember[], color: string) => {
			if (!members.length) return;
			push(`${" ".repeat(2)}${t.fg(color, label.toUpperCase())} ${t.fg("muted", String(members.length))}`);
			push("");
			for (const member of members) row(member);
			push("");
		};

		const active = meta.members.filter((m) => m.state === "working");
		const waiting = meta.members.filter((m) => m.state === "waiting");
		const stopped = meta.members.filter((m) => m.state === "stopped");
		const killed = meta.members.filter((m) => m.state === "killed");

		section("working", active, "success");
		section("parked", waiting, "muted");
		section("stopped", stopped, "warning");
		section("killed", killed, "dim");

		const usage = this.manager.usage();
		const summary = [
			plural(meta.members.length, "member"),
			`↑${compact(usage.input)} ↓${compact(usage.output)}`,
			usage.cacheRead ? `cache ${compact(usage.cacheRead)}` : "",
			usage.cost ? money(usage.cost) : "",
			this.manager.activeRuns ? `${this.manager.activeRuns} running` : "",
		].filter(Boolean);
		push(t.fg("muted", `  ${summary.join(" · ")}`));

		return { lines, memberAt };
	}

	private activityOf(member: SwarmMember): string {
		// A parked member has nothing useful in `activity` except the word "sleeping": what matters
		// is the sequence number it is asleep on.
		if (member.state === "waiting") {
			if (member.pendingSeq) return `rung by #${member.pendingSeq}`;
			return member.lastReadSeq ? `parked on #${member.lastReadSeq}` : "parked";
		}
		if (member.state === "killed") return member.error ? `killed · ${member.error}` : "killed";
		if (member.state === "stopped") return member.error ? `stopped · ${member.error}` : "stopped, revivable";
		if (member.pendingSeq) return `rung by #${member.pendingSeq}`;
		if (member.activity) return member.activity;
		return "working";
	}

	private graphLines(inner: number): string[] {
		const t = this.theme;
		const meta = this.manager.swarm;
		if (!meta) return [];
		const all = this.manager.posts;
		const cursor = this.cursor === -1 ? all.length : this.cursor;
		const posts = all.slice(0, cursor);
		const out: string[] = [];

		const nodes = ["coordinator", ...meta.members.map((m) => m.name)];
		const edges = new Map<string, { from: string; to: string; count: number }>();
		for (const post of posts) {
			const targets = post.to.length ? post.to : post.from === "coordinator" ? [] : ["coordinator"];
			for (const target of targets) {
				if (target.toLowerCase() === post.from.toLowerCase()) continue;
				const key = `${post.from}\u0000${target}`;
				const edge = edges.get(key);
				if (edge) edge.count += 1;
				else edges.set(key, { from: post.from, to: target, count: 1 });
			}
		}

		const labelWidth = clamp(Math.max(...nodes.map((n) => visibleWidth(`@${n}`))) + 2, 10, 16);
		const maxCols = Math.max(1, Math.floor((inner - labelWidth - 2) / 4));
		const cellWidth = clamp(Math.floor((inner - labelWidth - 2) / Math.max(1, Math.min(nodes.length, maxCols))), 4, 6);
		const columns = nodes.slice(0, maxCols);
		const abbrevs = this.abbreviations(columns, cellWidth - 1);

		out.push("");
		out.push(
			`  ${padTo(t.fg("muted", "from \\ to"), labelWidth)}${columns
				.map((_, i) => padTo(t.fg("muted", abbrevs[i]), cellWidth))
				.join("")}${columns.length < nodes.length ? t.fg("dim", " …") : ""}`,
		);

		for (const row of nodes) {
			const cells: string[] = [];
			for (const column of columns) {
				if (row === column) {
					cells.push(padTo(t.fg("borderMuted", " ·"), cellWidth));
					continue;
				}
				const edge = edges.get(`${row}\u0000${column}`);
				cells.push(this.heatCell(edge?.count ?? 0, cellWidth));
			}
			const me = this.filter && this.filter.toLowerCase() === row.toLowerCase();
			const label = padTo(me ? t.bold(t.fg("accent", `@${row}`)) : row === "coordinator" ? t.bold(t.fg("accent", `@${row}`)) : t.bold(`@${row}`), labelWidth);
			out.push(`  ${label}${cells.join("")}`);
		}

		if (columns.length < nodes.length) {
			out.push(t.fg("muted", `  … ${nodes.length - columns.length} more members (widen the pane or cycle the filter)`));
		}

		out.push("");
		const totalLinks = [...edges.values()].reduce((sum, edge) => sum + edge.count, 0);
		const position = this.cursor === -1 ? "live" : `replay #${cursor}/${this.liveCursor()}`;
		out.push(t.fg("muted", `  ${plural(posts.length, "post")} · ${plural(totalLinks, "mention")} · ${position}`));

		if (!edges.size) {
			// A grid of dots teaches nothing: say why it is empty instead.
			out.push(t.fg("muted", "  No direct mentions yet — posts addressed to the whole board draw no link."));
			return out;
		}

		// Legend only when an abbreviation actually hides the full name.
		const clipped = columns.filter((name, i) => abbrevs[i] !== name);
		if (clipped.length) {
			const legend = columns.map((name, i) => `@${abbrevs[i]}=${name}`);
			for (const line of this.wrapList(legend, inner - 2, "  ")) out.push(t.fg("muted", line));
		}

		return out;
	}

	private heatCell(count: number, width: number): string {
		const t = this.theme;
		if (!count) return padTo(t.fg("borderMuted", " ·"), width);
		const char = count >= 5 ? "█" : count >= 3 ? "▓" : count >= 2 ? "▒" : "░";
		const color = count >= 5 ? "accent" : count >= 3 ? "warning" : "success";
		return padTo(t.fg(color, char) + t.fg("dim", String(count)), width);
	}

	/** Join items with two spaces, wrapping to `width` columns with `indent` on every line. */
	private wrapList(items: string[], width: number, indent: string): string[] {
		const lines: string[] = [];
		let current = indent;
		for (const item of items) {
			const candidate = current === indent ? `${indent}${item}` : `${current}  ${item}`;
			if (visibleWidth(candidate) > width && current !== indent) {
				lines.push(current);
				current = `${indent}${item}`;
			} else {
				current = candidate;
			}
		}
		if (current !== indent) lines.push(current);
		return lines;
	}

	private abbreviations(names: string[], maxWidth = 3): string[] {
		const out: string[] = [];
		for (const name of names) {
			// Use the room the cell has before falling back to three letters and a legend.
			let width = Math.max(3, Math.min(maxWidth, visibleWidth(name)));
			let short = shortName(name, width);
			while (out.some((used) => used.toLowerCase() === short.toLowerCase()) && width < visibleWidth(name)) {
				width += 1;
				short = shortName(name, width);
			}
			out.push(short);
		}
		return out;
	}
}
