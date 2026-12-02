import { existsSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { duration, type SwarmManager } from "./manager.ts";
import { MAIN } from "./store.ts";
import { emptyUsage, type MemberRole, type MemberState, type SwarmMember, type SwarmPost, type Usage } from "./types.ts";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
const ARTIFACT_PATH_RE = /(?:^|[\s(`'"\[])((?:\/|\.\.?\/|[A-Za-z0-9_.-]+\/)[A-Za-z0-9_./-]+\.(?:png|jpe?g|webp|gif|svg|md|txt|json|html|pdf|log|diff|patch|csv))(?=$|[\s)`'"\],;:])/gi;

export interface ChannelSnapshot {
	name: string;
	topic?: string;
	postCount: number;
	memberNames: string[];
	lastSeq: number;
}

export interface GroupSnapshot {
	id: string;
	label: string;
	kind: "channel" | "pool";
	topic?: string;
	members: string[];
	working: number;
	parked: number;
	done: number;
	postCount: number;
}

export interface ArtifactSnapshot {
	id: string;
	rawPath: string;
	absPath: string;
	name: string;
	ext: string;
	isImage: boolean;
	exists: boolean;
	seq: number;
	from: string;
	ts: number;
}

export interface MemberSnapshot {
	name: string;
	role: MemberRole;
	group?: string;
	model?: string;
	state: MemberState;
	stateLabel: string;
	brief: string;
	channels: string[];
	homeChannel: string;
	lastReadSeq: number;
	pendingSeq: number | null;
	lastPost?: number;
	runs: number;
	usage: Usage;
	activityLabel: string;
	recentEvents: { ts: number; label: string }[];
	parkedDurationMs: number;
	worktree?: string;
	branch?: string;
	forkedFrom?: string;
	error?: string;
	doneSeq?: number;
}

export interface PostSnapshot extends SwarmPost {
	isDone: boolean;
	isStall: boolean;
	artifacts: string[];
}

export interface GraphNode {
	id: string;
	role: MemberRole | "coordinator";
	state: MemberState | "active";
	sent: number;
	received: number;
}

export interface GraphEdge {
	from: string;
	to: string;
	count: number;
	lastSeq: number;
}

export interface GraphSnapshot {
	nodes: GraphNode[];
	edges: GraphEdge[];
	totalMentions: number;
}

export interface SwarmSnapshot {
	hasSwarm: boolean;
	now: number;
	webUrl?: string;
	meta?: {
		id: string;
		title: string;
		task: string;
		status: "active" | "done" | "stopped";
		cwd: string;
		model?: string;
		maxActive: number;
		createdAt: number;
		updatedAt: number;
		summary?: string;
	};
	budget?: {
		elapsedMs: number;
		budgetMs: number;
		percent: number;
		overBudget: boolean;
		muted: boolean;
		elapsedLabel: string;
		budgetLabel: string;
	};
	counts: {
		working: number;
		parked: number;
		stopped: number;
		killed: number;
		total: number;
		activeRuns: number;
		posts: number;
		doneMilestones: number;
		worktrees: number;
	};
	usage: Usage;
	channels: ChannelSnapshot[];
	groups: GroupSnapshot[];
	members: MemberSnapshot[];
	posts: PostSnapshot[];
	artifacts: ArtifactSnapshot[];
	graph: GraphSnapshot;
}

export function memberStateLabel(state: MemberState): string {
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

export function shortenWorkspaceText(text: string, cwd?: string): string {
	let s = String(text ?? "");
	if (!cwd) return s;
	const cleanCwd = cwd.replace(/\/+$/, "");
	if (!cleanCwd) return s;
	// Strip leading `cd <cwd> && ` or `cd <cwd>/sub && ` inside bash activity summaries
	s = s.replace(new RegExp(`(bash:\\s*)cd\\s+["']?${cleanCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:/[^\\s&;"']*)?["']?\\s*&&\\s*`, "g"), "$1");
	s = s.split(`${cleanCwd}/`).join("");
	s = s.split(cleanCwd).join(".");
	return s;
}

export function memberActivityLabel(member: SwarmMember, cwd?: string): string {
	if (member.state === "waiting") {
		if (member.pendingSeq) return `rung by #${member.pendingSeq}`;
		return member.lastReadSeq ? `parked on #${member.lastReadSeq}` : "parked";
	}
	if (member.state === "killed") return member.error ? `killed · ${member.error}` : "killed";
	if (member.state === "stopped") return member.error ? `stopped · ${member.error}` : "stopped, revivable";
	if (member.pendingSeq) return `rung by #${member.pendingSeq}`;
	if (member.activity) return shortenWorkspaceText(member.activity, cwd);
	return "working";
}

export function extractArtifactPaths(text: string): string[] {
	const found: string[] = [];
	for (const match of text.matchAll(ARTIFACT_PATH_RE)) {
		const raw = match[1]?.trim();
		if (!raw || raw.startsWith("http://") || raw.startsWith("https://")) continue;
		if (!found.includes(raw)) found.push(raw);
	}
	return found;
}

export function isDonePost(post: SwarmPost): boolean {
	return post.kind === "done" || /(?:^|\s)\[done\]/i.test(post.text);
}

export function isStallPost(post: SwarmPost): boolean {
	return post.kind === "monitor" || /(?:^|\s)\[stall\]/i.test(post.text);
}

export function computeGraph(
	posts: SwarmPost[],
	members: { name: string; role: MemberRole; state: MemberState }[],
	upTo?: number,
): GraphSnapshot {
	const slice = upTo === undefined || upTo < 0 ? posts : posts.slice(0, upTo);
	const nodeMap = new Map<string, GraphNode>();
	nodeMap.set("coordinator", { id: "coordinator", role: "coordinator", state: "active", sent: 0, received: 0 });
	for (const m of members) {
		nodeMap.set(m.name.toLowerCase(), { id: m.name, role: m.role, state: m.state, sent: 0, received: 0 });
	}

	const edges = new Map<string, GraphEdge>();
	let totalMentions = 0;

	for (const post of slice) {
		const fromKey = post.from.toLowerCase();
		const fromNode = nodeMap.get(fromKey);
		if (fromNode) fromNode.sent += 1;

		const targets = post.to.length ? post.to : post.from === "coordinator" ? [] : ["coordinator"];
		for (const target of targets) {
			const toKey = target.toLowerCase();
			if (toKey === fromKey) continue;
			const toNode = nodeMap.get(toKey);
			if (toNode) toNode.received += 1;

			const edgeKey = `${post.from}\u0000${target}`;
			const existing = edges.get(edgeKey);
			if (existing) {
				existing.count += 1;
				existing.lastSeq = post.seq;
			} else {
				edges.set(edgeKey, { from: post.from, to: target, count: 1, lastSeq: post.seq });
			}
			totalMentions += 1;
		}
	}

	const edgeList = [...edges.values()].sort((a, b) => b.count - a.count || b.lastSeq - a.lastSeq);
	return {
		nodes: [...nodeMap.values()],
		edges: edgeList,
		totalMentions,
	};
}

const snapshotCache = new WeakMap<SwarmManager, { key: string; snap: SwarmSnapshot }>();

function snapshotCacheKey(manager: SwarmManager, now: number): string {
	const meta = manager.swarm;
	if (!meta) return `none|${manager.webDashboardUrl ?? ""}`;
	const bucket = Math.floor(now / 2000);
	const mSig = meta.members
		.map((m) => `${m.name}:${m.state}:${m.pendingSeq ?? ""}:${m.activity ?? ""}:${m.lastPost ?? ""}:${m.usage.cost}:${manager.recentEvents(m.name).length}`)
		.join("|");
	return `${meta.id}|${meta.status}|${meta.updatedAt}|${manager.posts.length}|${manager.activeRuns}|${manager.webDashboardUrl ?? ""}|${bucket}|${mSig}`;
}

export function buildSwarmSnapshot(manager: SwarmManager, now = Date.now()): SwarmSnapshot {
	const cacheKey = snapshotCacheKey(manager, now);
	const cached = snapshotCache.get(manager);
	if (cached && cached.key === cacheKey) return cached.snap;
	const snap = computeSwarmSnapshot(manager, now);
	snapshotCache.set(manager, { key: cacheKey, snap });
	return snap;
}

function computeSwarmSnapshot(manager: SwarmManager, now: number): SwarmSnapshot {
	const meta = manager.swarm;
	if (!meta) {
		return {
			hasSwarm: false,
			now,
			webUrl: manager.webDashboardUrl,
			counts: {
				working: 0,
				parked: 0,
				stopped: 0,
				killed: 0,
				total: 0,
				activeRuns: 0,
				posts: 0,
				doneMilestones: 0,
				worktrees: 0,
			},
			usage: emptyUsage(),
			channels: [],
			groups: [],
			members: [],
			posts: [],
			artifacts: [],
			graph: { nodes: [], edges: [], totalMentions: 0 },
		};
	}

	const rawPosts = manager.posts;
	const doneByMember = new Map<string, number>();
	const artifactMap = new Map<string, ArtifactSnapshot>();

	const posts: PostSnapshot[] = rawPosts.map((post) => {
		const done = isDonePost(post);
		const stall = isStallPost(post);
		if (done) doneByMember.set(post.from.toLowerCase(), post.seq);
		const rawPaths = extractArtifactPaths(post.text);
		for (const rawPath of rawPaths) {
			const absPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(meta.cwd, rawPath);
			const key = absPath;
			const ext = extname(absPath).toLowerCase();
			artifactMap.set(key, {
				id: `art-${artifactMap.size + 1}`,
				rawPath,
				absPath,
				name: basename(absPath),
				ext,
				isImage: IMAGE_EXTS.has(ext),
				exists: existsSync(absPath),
				seq: post.seq,
				from: post.from,
				ts: post.ts,
			});
		}
		return {
			...post,
			isDone: done,
			isStall: stall,
			artifacts: rawPaths,
		};
	});

	const members: MemberSnapshot[] = meta.members.map((m) => ({
		name: m.name,
		role: m.role,
		group: m.group,
		model: m.model,
		state: m.state,
		stateLabel: memberStateLabel(m.state),
		brief: m.brief,
		channels: m.channels,
		homeChannel: m.homeChannel,
		lastReadSeq: m.lastReadSeq,
		pendingSeq: m.pendingSeq,
		lastPost: m.lastPost,
		runs: m.runs,
		usage: { ...m.usage },
		activityLabel: memberActivityLabel(m, meta.cwd),
		recentEvents: manager.recentEvents(m.name).map((ev) => ({ ts: ev.ts, label: shortenWorkspaceText(ev.label, meta.cwd) })),
		parkedDurationMs: m.state === "waiting" && m.waitSince ? Math.max(0, now - m.waitSince) : 0,
		worktree: m.worktree,
		branch: m.branch,
		forkedFrom: m.forkedFrom,
		error: m.error,
		doneSeq: doneByMember.get(m.name.toLowerCase()),
	}));

	const channelDefs = meta.channels.some((c) => c.name.toLowerCase() === MAIN)
		? meta.channels
		: [{ name: MAIN, topic: "everything the whole swarm needs", createdAt: meta.createdAt }, ...meta.channels];

	const channels: ChannelSnapshot[] = channelDefs.map((ch) => {
		const chPosts = posts.filter((p) => p.channel.toLowerCase() === ch.name.toLowerCase());
		const memberNames =
			ch.name.toLowerCase() === MAIN
				? members.map((m) => m.name)
				: members.filter((m) => m.channels.some((c) => c.toLowerCase() === ch.name.toLowerCase())).map((m) => m.name);
		return {
			name: ch.name,
			topic: ch.topic,
			postCount: chPosts.length,
			memberNames,
			lastSeq: chPosts.length ? chPosts[chPosts.length - 1].seq : 0,
		};
	});

	// Derive AGY-style Work Groups from non-main channels + member pool groups.
	const groups: GroupSnapshot[] = [];
	const seenGroup = new Set<string>();
	for (const ch of channels) {
		if (ch.name.toLowerCase() === MAIN) continue;
		const groupMembers = members.filter((m) => m.channels.some((c) => c.toLowerCase() === ch.name.toLowerCase()));
		groups.push({
			id: `ch:${ch.name}`,
			label: `#${ch.name}`,
			kind: "channel",
			topic: ch.topic,
			members: groupMembers.map((m) => m.name),
			working: groupMembers.filter((m) => m.state === "working").length,
			parked: groupMembers.filter((m) => m.state === "waiting").length,
			done: groupMembers.filter((m) => m.doneSeq !== undefined).length,
			postCount: ch.postCount,
		});
		seenGroup.add(ch.name.toLowerCase());
	}
	const poolMap = new Map<string, MemberSnapshot[]>();
	for (const m of members) {
		if (!m.group) continue;
		const list = poolMap.get(m.group) ?? [];
		list.push(m);
		poolMap.set(m.group, list);
	}
	for (const [poolName, poolMembers] of poolMap.entries()) {
		if (seenGroup.has(poolName.toLowerCase())) continue;
		const poolPosts = posts.filter((p) => poolMembers.some((m) => m.name.toLowerCase() === p.from.toLowerCase()));
		groups.push({
			id: `pool:${poolName}`,
			label: `@${poolName} (pool)`,
			kind: "pool",
			members: poolMembers.map((m) => m.name),
			working: poolMembers.filter((m) => m.state === "working").length,
			parked: poolMembers.filter((m) => m.state === "waiting").length,
			done: poolMembers.filter((m) => m.doneSeq !== undefined).length,
			postCount: poolPosts.length,
		});
	}

	const budgetMs = meta.monitor.budgetMs || 40 * 60_000;
	const endTs = meta.status === "active" ? now : meta.updatedAt;
	const elapsedMs = Math.max(0, endTs - meta.createdAt);
	const percent = Math.min(100, Math.round((elapsedMs / budgetMs) * 100));

	const counts = {
		working: members.filter((m) => m.state === "working").length,
		parked: members.filter((m) => m.state === "waiting").length,
		stopped: members.filter((m) => m.state === "stopped").length,
		killed: members.filter((m) => m.state === "killed").length,
		total: members.length,
		activeRuns: manager.activeRuns,
		posts: posts.length,
		doneMilestones: posts.filter((p) => p.isDone).length,
		worktrees: members.filter((m) => Boolean(m.worktree)).length,
	};

	return {
		hasSwarm: true,
		now,
		webUrl: manager.webDashboardUrl,
		meta: {
			id: meta.id,
			title: meta.title,
			task: meta.task,
			status: meta.status,
			cwd: meta.cwd,
			model: meta.model,
			maxActive: meta.maxActive,
			createdAt: meta.createdAt,
			updatedAt: meta.updatedAt,
			summary: meta.summary,
		},
		budget: {
			elapsedMs,
			budgetMs,
			percent,
			overBudget: elapsedMs >= budgetMs || Boolean(meta.monitor.budgetWarned),
			muted: Boolean(meta.monitor.muted),
			elapsedLabel: duration(elapsedMs),
			budgetLabel: duration(budgetMs),
		},
		counts,
		usage: manager.usage(),
		channels,
		groups,
		members,
		posts,
		artifacts: [...artifactMap.values()].sort((a, b) => b.seq - a.seq),
		graph: computeGraph(rawPosts, meta.members),
	};
}
