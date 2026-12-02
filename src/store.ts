import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyUsage, type RawPost, type SwarmMember, type SwarmMeta, type SwarmPost } from "./types.ts";

const MENTION_RE = /(?:^|[\s([{'"，。、])@([A-Za-z0-9_.-]+)/g;
const CHANNEL_RE = /(?:^|[\s([{'"，。、])#([A-Za-z0-9_.-]+)/g;

/** The channel everybody is in, and the only one that exists until someone creates another. */
export const MAIN = "main";

export function parseMentions(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(MENTION_RE)) {
		const token = m[1];
		if (token && !out.some((t) => t.toLowerCase() === token.toLowerCase())) out.push(token);
	}
	return out;
}

export function parseChannels(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(CHANNEL_RE)) {
		const token = m[1];
		if (token && !out.some((t) => t.toLowerCase() === token.toLowerCase())) out.push(token);
	}
	return out;
}

/**
 * Recipients are written loosely by the coordinator: "@maker", "maker", "@pool-1 @pool-2", "all".
 * Accept bare names as well as @-prefixed ones so a missing @ never swallows a wake-up.
 */
export function parseTargets(text: string | undefined): string[] {
	if (!text) return [];
	const out: string[] = [];
	const push = (token: string) => {
		const name = token.replace(/^@+/, "").replace(/[,.;:]+$/, "").trim();
		if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) return;
		if (!out.some((t) => t.toLowerCase() === name.toLowerCase())) out.push(name);
	};
	for (const token of text.split(/[\s,;]+/)) push(token);
	for (const token of parseMentions(text)) push(token);
	return out;
}

export function nowTs(): number {
	return Date.now();
}

/** What a reader is allowed to see: the coordinator sees everything, a member sees its own view. */
export interface Viewer {
	name: string;
	channels: string[];
	coordinator?: boolean;
}

export function seesPost(post: SwarmPost, viewer: Viewer | "coordinator"): boolean {
	if (viewer === "coordinator") return true;
	if (post.channel === MAIN) return true;
	if (viewer.channels.some((c) => c.toLowerCase() === post.channel.toLowerCase())) return true;
	const who = viewer.name.toLowerCase();
	return post.to.some((t) => t.toLowerCase() === who) || post.mentions.some((m) => m.toLowerCase() === who);
}

export class BoardStore {
	readonly metaPath: string;
	readonly boardPath: string;
	readonly sessionsDir: string;
	posts: SwarmPost[] = [];
	/** Highest sequence number this process has already routed. */
	private seen = 0;
	/** Byte offset already consumed from board.jsonl for incremental tailing. */
	private byteOffset = 0;
	/** Incomplete trailing line waiting for its closing newline. */
	private trailing = "";

	constructor(public meta: SwarmMeta) {
		this.metaPath = join(meta.dir, "swarm.json");
		this.boardPath = join(meta.dir, "board.jsonl");
		this.sessionsDir = join(meta.dir, "sessions");
		mkdirSync(meta.dir, { recursive: true });
		mkdirSync(this.sessionsDir, { recursive: true });
	}

	static open(dir: string): BoardStore | null {
		const p = join(dir, "swarm.json");
		if (!existsSync(p)) return null;
		try {
			const meta = JSON.parse(readFileSync(p, "utf8")) as SwarmMeta;
			if (!meta || meta.version !== 2 || !Array.isArray(meta.members)) return null;
			const store = new BoardStore(meta);
			store.reload();
			store.seen = store.posts.length;
			return store;
		} catch {
			return null;
		}
	}

	get members(): SwarmMember[] {
		return this.meta.members;
	}

	member(name: string | undefined): SwarmMember | undefined {
		if (!name) return undefined;
		const lower = name.toLowerCase();
		return this.meta.members.find((m) => m.name.toLowerCase() === lower);
	}

	/** The coordinator is not in `members`; it is the owner conversation. */
	get lastSeq(): number {
		return this.posts.length;
	}

	head(): number {
		return this.posts.length;
	}

	channelExists(name: string): boolean {
		if (name.toLowerCase() === MAIN) return true;
		return this.meta.channels.some((c) => c.name.toLowerCase() === name.toLowerCase());
	}

	channel(name: string): { name: string; topic?: string } | undefined {
		if (name.toLowerCase() === MAIN) return { name: MAIN, topic: "everything the whole swarm needs" };
		return this.meta.channels.find((c) => c.name.toLowerCase() === name.toLowerCase());
	}

	reload(): void {
		if (!existsSync(this.boardPath)) {
			this.posts = [];
			this.byteOffset = 0;
			this.trailing = "";
			return;
		}
		const size = statSync(this.boardPath).size;
		if (size === this.byteOffset) return;
		if (size < this.byteOffset) {
			// File was truncated or replaced; fall back to full reload.
			this.posts = [];
			this.byteOffset = 0;
			this.trailing = "";
		}
		const toRead = size - this.byteOffset;
		if (toRead <= 0) return;

		const buf = Buffer.allocUnsafe(toRead);
		const fd = openSync(this.boardPath, "r");
		let bytesRead = 0;
		try {
			bytesRead = readSync(fd, buf, 0, toRead, this.byteOffset);
		} finally {
			closeSync(fd);
		}
		this.byteOffset += bytesRead;
		const chunk = this.trailing + buf.subarray(0, bytesRead).toString("utf8");
		const endsWithNewline = chunk.endsWith("\n");
		const lines = chunk.split("\n");
		this.trailing = endsWithNewline ? "" : (lines.pop() ?? "");

		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const raw = JSON.parse(line) as Partial<RawPost>;
				if (!raw || typeof raw.text !== "string" || typeof raw.from !== "string") continue;
				const mentions = Array.isArray(raw.mentions) ? raw.mentions.filter((m): m is string => typeof m === "string") : [];
				this.posts.push({
					seq: this.posts.length + 1,
					channel: typeof raw.channel === "string" && raw.channel.trim() ? raw.channel.trim() : MAIN,
					from: raw.from,
					mentions,
					to: resolveRecipients(mentions, this.meta.members),
					kind: (raw.kind as SwarmPost["kind"]) ?? "report",
					text: raw.text,
					ts: typeof raw.ts === "number" ? raw.ts : nowTs(),
				});
			} catch {
				// Ignore malformed lines safely.
			}
		}
	}

	/** Re-read the board and return posts appended since the last read. */
	/**
	 * Posts this process has not routed yet. The cursor is the last sequence number routed, not
	 * `posts.length` before an append: a member's process writes to the board directly, so a post
	 * can land between two appends and would otherwise be swallowed.
	 */
	sync(): SwarmPost[] {
		const before = this.seen;
		this.reload();
		this.seen = this.posts.length;
		return this.posts.slice(Math.min(before, this.posts.length));
	}

	append(input: { from: string; kind: SwarmPost["kind"]; text: string; mentions?: string[]; channel?: string; ts?: number }): SwarmPost[] {
		const raw: RawPost = {
			channel: input.channel ?? MAIN,
			from: input.from,
			mentions: input.mentions ?? parseMentions(input.text),
			kind: input.kind,
			text: input.text,
			ts: input.ts ?? nowTs(),
		};
		appendFileSync(this.boardPath, `${JSON.stringify(raw)}\n`, "utf8");
		return this.sync();
	}

	/** Posts after `seq`, newest last, optionally restricted to one channel. */
	since(seq: number, channel?: string, limit = 200): SwarmPost[] {
		const posts = this.posts.filter((p) => p.seq > seq && (!channel || p.channel.toLowerCase() === channel.toLowerCase()));
		return posts.slice(-limit);
	}

	/** Posts after `seq` that `viewer` is allowed to read. */
	unread(viewer: Viewer | "coordinator", seq: number, limit = 200): SwarmPost[] {
		return this.posts.filter((p) => p.seq > seq && seesPost(p, viewer)).slice(-limit);
	}

	save(): void {
		this.meta.updatedAt = nowTs();
		const tmp = `${this.metaPath}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(this.meta, null, 2)}\n`, "utf8");
		renameSync(tmp, this.metaPath);
	}

	addMember(
		member: Partial<SwarmMember> & { name: string; role: SwarmMember["role"]; brief: string; sessionId: string },
	): SwarmMember {
		const full: SwarmMember = {
			state: "waiting",
			wakeMode: "mentions",
			channels: [MAIN],
			homeChannel: MAIN,
			lastReadSeq: 0,
			pendingSeq: null,
			lastNudgedSeq: 0,
			lastParkBlockedSeq: 0,
			usage: emptyUsage(),
			runs: 0,
			...member,
		};
		if (!full.channels.some((c) => c.toLowerCase() === MAIN)) full.channels = [MAIN, ...full.channels];
		this.meta.members.push(full);
		this.save();
		return full;
	}

	touch(): void {
		this.save();
	}
}

export function resolveRecipients(mentions: string[], members: SwarmMember[]): string[] {
	const out: string[] = [];
	const add = (name: string) => {
		if (!out.some((n) => n.toLowerCase() === name.toLowerCase())) out.push(name);
	};
	for (const raw of mentions) {
		const token = raw.toLowerCase();
		if (token === "all" || token === "everyone" || token === "swarm") {
			add("coordinator");
			for (const m of members) if (m.state !== "killed") add(m.name);
			continue;
		}
		if (token === "coordinator" || token === "user" || token === "you") {
			add("coordinator");
			continue;
		}
		const direct = members.find((m) => m.name.toLowerCase() === token);
		if (direct) {
			if (direct.state !== "killed") add(direct.name);
			continue;
		}
		const grouped = members.filter((m) => m.group?.toLowerCase() === token && m.state !== "killed");
		if (grouped.length) for (const m of grouped) add(m.name);
	}
	return out;
}

/** `#12#ui @parser → @verifier · report · 13:45` — the header line of a post. */
export function postHead(post: SwarmPost): string {
	const channel = post.channel === MAIN ? "" : `#${post.channel} `;
	const to = post.to.length ? post.to.map((t) => `@${t}`).join(" ") : "(board)";
	return `#${post.seq} ${channel}@${post.from} → ${to} · ${post.kind} · ${clock(post.ts)}`;
}

export function clock(ts: number): string {
	return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function formatPost(post: SwarmPost, opts: { withBody?: boolean } = {}): string {
	const head = postHead(post);
	if (opts.withBody === false) return head;
	return `${head}\n${post.text.trim()}`;
}

export function boardDigest(posts: SwarmPost[], limit = 10, maxChars = 2000): string {
	if (!posts.length) return "(board is empty)";
	const slice = posts.slice(-limit);
	return slice
		.map((p) => {
			const body = p.text.trim();
			const clipped = body.length > maxChars ? `${body.slice(0, maxChars)}\n… [truncated ${body.length - maxChars} chars]` : body;
			return formatPost({ ...p, text: clipped });
		})
		.join("\n\n");
}
