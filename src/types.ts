export type MemberRole = "worker" | "verifier" | "monitor";

/**
 * `waiting` is parked (asleep, costs nothing), `working` is somewhere inside a turn,
 * `stopped` is a member whose process is gone (after a restart) that a mention revives,
 * `killed` is gone for good.
 */
export type MemberState = "working" | "waiting" | "stopped" | "killed";

/** `mentions` wakes on @name; `anything` also wakes on any post in a channel it is subscribed to. */
export type WakeMode = "mentions" | "anything";

export type PostKind =
	| "task"
	| "brief"
	| "report"
	| "question"
	| "answer"
	| "diff"
	| "test"
	| "status"
	| "done"
	| "chat"
	| "user"
	| "error"
	| "monitor";

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

export interface SwarmPost {
	/** 1-based position on the board, and the only clock a member sleeps on. */
	seq: number;
	/** "main" or the name of a work-area channel. */
	channel: string;
	from: string;
	/** Raw mention tokens as written, e.g. ["verifier", "all"]. */
	mentions: string[];
	/** Resolved recipients (member names, or "coordinator"). */
	to: string[];
	kind: PostKind;
	text: string;
	ts: number;
}

/** What actually gets appended to board.jsonl. */
export interface RawPost {
	channel?: string;
	from: string;
	mentions: string[];
	kind: PostKind;
	text: string;
	ts: number;
}

export interface SwarmChannel {
	name: string;
	topic?: string;
	createdAt: number;
}

export interface SwarmMember {
	name: string;
	role: MemberRole;
	brief: string;
	group?: string;
	model?: string;
	thinking?: string;
	state: MemberState;
	/** pi session id used to resume this member's conversation on every wake. */
	sessionId: string;
	wakeMode: WakeMode;
	/** Channels this member reads. Always contains "main". */
	channels: string[];
	/** Where its brief was posted and where its own posts land by default. */
	homeChannel: string;
	/** Highest board sequence this member has actually been handed. */
	lastReadSeq: number;
	/** Earliest unread sequence waiting to be delivered, if it has been rung but not started. */
	pendingSeq: number | null;
	/** Last sequence a stall nudge was sent for, so one stall nudges once. */
	lastNudgedSeq: number;
	/** Last sequence at which a park was refused because the swarm was idle with work left. */
	lastParkBlockedSeq: number;
	/** When it parked, for "how long has it been asleep". */
	waitSince?: number;
	/** Human-readable current/last activity, e.g. "bash: npm test". */
	activity?: string;
	startedAt?: number;
	finishedAt?: number;
	lastPost?: number;
	usage: Usage;
	runs: number;
	worktree?: string;
	branch?: string;
	forkedFrom?: string;
	error?: string;
}

export interface SwarmMeta {
	version: 2;
	id: string;
	title: string;
	task: string;
	cwd: string;
	dir: string;
	createdAt: number;
	updatedAt: number;
	status: "active" | "done" | "stopped";
	ownerSessionId: string;
	model?: string;
	thinking?: string;
	maxActive: number;
	/** Work-area channels. "main" is implicit and always present. */
	channels: SwarmChannel[];
	monitor: {
		/** How long the whole swarm must be quiet before a stall nudge. */
		quietMs: number;
		lastNudgeAt: number;
		/** Wall-clock budget for the whole swarm, from creation. */
		budgetMs: number;
		/** Set once the budget interrupt has fired, so it never repeats. */
		budgetWarned?: boolean;
		/** Set by the coordinator's `[done]` post: the swarm is converging, stop nudging. */
		muted?: boolean;
	};
	members: SwarmMember[];
	summary?: string;
}
