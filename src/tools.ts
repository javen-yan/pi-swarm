import { Type } from "typebox";
import { SwarmManager, duration } from "./manager.ts";
import { BoardStore as Store, MAIN, boardDigest, formatPost, parseMentions, parseTargets, seesPost } from "./store.ts";
import type { MemberRole, WakeMode } from "./types.ts";

type ToolResult = { content: { type: "text"; text: string }[]; details: Record<string, unknown> };

const text = (value: string, details: Record<string, unknown> = {}): ToolResult => ({
	content: [{ type: "text", text: value }],
	details,
});

const ROLES = ["worker", "verifier", "monitor"] as const;
const WAKE_MODES = ["mentions", "anything"] as const;
const WORKSPACES = ["inherit", "share", "branch"] as const;
const KINDS = ["task", "brief", "report", "question", "answer", "diff", "test", "status", "done", "chat", "user", "error", "monitor"] as const;

/** Apply `before_agent_start` bodies, one section per start. */
const TEXT_LIMIT = 2600;

export function registerCoordinatorTools(pi: any, manager: SwarmManager): void {
	pi.registerTool({
		name: "swarm",
		label: "Swarm",
		description:
			"The swarm itself. `status` prints the roster (member / state / parked on / last post) and the board head. " +
			"`models` lists available models to pick from. " +
			"`add` hires a member and posts its public brief; pass `tasks` or `n` to spawn name-1..name-k in one call, `fork` to start it from a warm conversation. " +
			"`model` switches a parked member's model and wakes it to resume, `kill` retires one for good, `title` names the swarm, `channel` creates a work-area channel, " +
			"`land` merges a member's working copy back, `finish` closes the swarm with a summary.",
		parameters: Type.Object({
			action: Type.Union(
				["status", "models", "add", "model", "kill", "title", "channel", "land", "finish"].map((a) => Type.Literal(a)),
				{ description: "What to do with the swarm." },
			),
			all: Type.Optional(Type.Boolean({ description: "models: list every available model, not just the top 20." })),
			name: Type.Optional(Type.String({ description: "Member handle without @. For `channel`, the channel name. For `model`/`kill`/`land`, who." })),
			brief: Type.Optional(Type.String({ description: "add: the public brief — what it owns, what it must not touch, what done means." })),
			role: Type.Optional(Type.Union(ROLES.map((r) => Type.Literal(r)))),
			model: Type.Optional(Type.String({ description: "add/model: model id override, e.g. provider/model. Defaults to the swarm model." })),
			thinking: Type.Optional(Type.String({ description: "add: thinking level override (off|minimal|low|medium|high). Defaults to medium when coordinator runs high." })),
			tasks: Type.Optional(Type.Array(Type.String(), { description: "add: one slice per member; the members become name-1..name-k." })),
			n: Type.Optional(Type.Number({ description: "add: how many homogeneous copies of one brief." })),
			channels: Type.Optional(Type.Array(Type.String(), { description: "add: channels the member reads; its first one is where its posts land." })),
			wake_mode: Type.Optional(Type.Union(WAKE_MODES.map((w) => Type.Literal(w)))),
			workspace: Type.Optional(Type.Union(WORKSPACES.map((w) => Type.Literal(w)))),
			fork: Type.Optional(Type.String({ description: "add: member name (or \"coordinator\") whose conversation the new member inherits." })),
			title: Type.Optional(Type.String({ description: "title: the name of the work. finish: nothing." })),
			topic: Type.Optional(Type.String({ description: "channel: what this area is about." })),
			summary: Type.Optional(Type.String({ description: "finish: what shipped, and how it was verified." })),
			reason: Type.Optional(Type.String({ description: "kill: why." })),
		}),
		defaultActive: false,
		async execute(_id: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
			manager.attach(ctx);
			const action = String(params.action ?? "status");
			switch (action) {
				case "status":
					return text(`${manager.statusText()}\n\nNewest board:\n${manager.digest(Math.max(0, manager.head - 8), 8)}`, {
						head: manager.head,
					});
				case "models":
					return text(manager.listModels(Boolean(params.all)), {});
				case "add": {
					const name = String(params.name ?? "").trim();
					if (!name) throw new Error("add needs a name.");
					if (!params.brief) throw new Error("add needs a brief.");
					const sharded = (Array.isArray(params.tasks) && params.tasks.length) || (params.n ?? 1) > 1;
					const members = sharded
						? await manager.addPool(
								{
									name,
									brief: String(params.brief),
									tasks: params.tasks,
									n: params.n,
									role: params.role as MemberRole | undefined,
									model: params.model,
									thinking: params.thinking,
									channels: params.channels,
									workspace: params.workspace,
									fork: params.fork,
								},
								ctx,
							)
						: [
								await manager.addMember(
									{
										name,
										brief: String(params.brief),
										role: params.role as MemberRole | undefined,
										model: params.model,
										thinking: params.thinking,
										channels: params.channels,
										wakeMode: params.wake_mode as WakeMode | undefined,
										workspace: params.workspace,
										fork: params.fork,
									},
									ctx,
								),
							];
					const lines = members.map((m) => {
						const where = m.worktree ? ` working copy ${m.worktree} (branch ${m.branch})` : "";
						const forked = m.forkedFrom ? ` forked from @${m.forkedFrom}` : "";
						return `@${m.name} (${m.role}) added, brief posted in #${m.homeChannel}, reads ${m.channels.map((c) => `#${c}`).join(" ")}${forked}${where}.`;
					});
					return text(lines.join("\n"), { members: members.map((m) => m.name), head: manager.head });
				}
				case "model": {
					if (!params.name || !params.model) throw new Error("model needs name and model.");
					return text(await manager.setModel(String(params.name), String(params.model), params.reason), {});
				}
				case "title":
					return text(await manager.setTitle(String(params.title ?? params.name ?? "")), {});
				case "kill": {
					if (!params.name) throw new Error("kill needs a name.");
					return text(await manager.removeMember(String(params.name), params.reason), {});
				}
				case "channel": {
					const name = String(params.name ?? "").trim();
					if (!name) return text(manager.listChannels(), {});
					return text(manager.createChannel(name, params.topic), {});
				}
				case "land": {
					if (!params.name) throw new Error("land needs a name.");
					return text(await manager.land(String(params.name)), {});
				}
				case "finish": {
					if (!params.summary) throw new Error("finish needs a summary.");
					return text(await manager.finish(String(params.summary)), {});
				}
				default:
					throw new Error(`unknown action "${action}"`);
			}
		},
	});

	pi.registerTool({
		name: "post_message",
		label: "Post to the board",
		description:
			"Say something on the shared board as the coordinator; this is how you assign work. " +
			"Name who must act (@name, @group, @all) — a post that names nobody wakes nobody. " +
			"`channel` defaults to #main; area posts belong in their area channel. Posts cost one wake-up per name.",
		parameters: Type.Object({
			text: Type.String({ description: "Message body. Mention recipients inline: \"@parser take the lexer tests\"." }),
			channel: Type.Optional(Type.String({ description: "Channel name without #. Default #main." })),
			to: Type.Optional(Type.String({ description: "Recipients as a shortcut, e.g. \"@verifier @parser\"." })),
			kind: Type.Optional(Type.Union(KINDS.map((k) => Type.Literal(k)))),
		}),
		defaultActive: false,
		async execute(_id: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
			manager.attach(ctx);
			const post = await manager.post("coordinator", {
				text: String(params.text ?? ""),
				channel: params.channel,
				to: params.to,
				kind: params.kind,
			});
			if (!post) return text("Nothing was posted.");
			const who = post.to.length ? post.to.map((t: string) => `@${t}`).join(" ") : "nobody (no wake)";
			return text(`Posted #${post.seq}${post.channel === MAIN ? "" : ` in #${post.channel}`} → ${who}.`, { seq: post.seq, head: manager.head });
		},
	});

	pi.registerTool({
		name: "read_board",
		label: "Read the board",
		description:
			"Read posts after a sequence number, or specific ones by number. `roster:true` returns the roster instead of messages. " +
			"Omit `channel` to read every channel; pass a channel name to read one area.",
		parameters: Type.Object({
			since: Type.Optional(Type.Number({ description: "Only posts with a sequence greater than this." })),
			seqs: Type.Optional(Type.Array(Type.Number(), { description: "Specific post numbers, e.g. [4, 6]." })),
			channel: Type.Optional(Type.String()),
			limit: Type.Optional(Type.Number({ description: "Max posts (default 30)." })),
			roster: Type.Optional(Type.Boolean({ description: "Return the roster instead of messages." })),
		}),
		defaultActive: false,
		async execute(_id: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
			manager.attach(ctx);
			if (params.roster) return text(manager.roster(), {});
			if (Array.isArray(params.seqs) && params.seqs.length) {
				const wanted = params.seqs.map((s: number) => Math.floor(s));
				const found = manager.posts.filter((p) => wanted.includes(p.seq));
				if (!found.length) return text(`No posts at #${wanted.join(", #")}.`, {});
				return text(boardDigest(found, found.length, TEXT_LIMIT), { seqs: found.map((p) => p.seq) });
			}
			return text(manager.digest(params.since ?? 0, params.limit ?? 30, params.channel), { head: manager.head });
		},
	});

	pi.registerTool({
		name: "swarm_wait",
		label: "Wait on the board",
		description:
			"Park until a post lands after `since` (a sequence number) — costs nothing while asleep, returns immediately when there is something to judge. " +
			"If every member is waiting and nothing is pending it returns at once saying so: nobody is coming, the swarm is waiting on you.",
		parameters: Type.Object({
			since: Type.Optional(Type.Number({ description: "The last #seq you have seen. Default 0 (anything on the board)." })),
			timeoutMs: Type.Optional(Type.Number({ description: "Max wait in ms (default 240000, max 900000)." })),
		}),
		defaultActive: false,
		async execute(_id: string, params: any, signal: AbortSignal, onUpdate: any, ctx: any) {
			manager.attach(ctx);
			const result = await manager.wait("coordinator", {
				since: params.since,
				timeoutMs: params.timeoutMs,
				signal,
				onUpdate: (live: string) => onUpdate?.({ content: [{ type: "text", text: `waiting… ${live}` }], details: {} }),
			});
			const newest = result.posts.length ? result.posts[result.posts.length - 1].seq : (params.since ?? 0);
			if (result.reason === "posts") {
				return text(`New on the board (#${result.posts[0].seq}–#${newest}). Pass since:${newest} next time.\n\n${boardDigest(result.posts, 12, TEXT_LIMIT)}`, {
					reason: result.reason,
					seq: newest,
				});
			}
			if (result.reason === "idle") {
				return text(
					`No new posts. Every member is waiting and nothing is pending: nobody is coming, the swarm is waiting on you.\n\n${manager.statusText()}`,
					{ reason: result.reason, seq: newest },
				);
			}
			if (result.reason === "aborted") return text("Wait aborted.", { reason: result.reason, seq: newest });
			return text(
				`Nothing new after #${newest} in ${duration(params.timeoutMs ?? 240_000)}, though the swarm is not idle: ${result.detail || "members are working"}. Judge whether that is real work; if the same member keeps coming back with nothing new, kill it and hand the work to a fresh one.`,
				{ reason: result.reason, seq: newest },
			);
		},
	});
}

/**
 * A worker process gets one tool with three actions — park, read, post — against the same
 * board files. It has no manager: the coordinator process routes and wakes.
 */
export function registerWorkerTools(pi: any): void {
	let store: Store | null = null;
	const memberName = process.env.PI_SWARM_MEMBER ?? "worker";
	const dir = process.env.PI_SWARM_DIR ?? "";
	const home = process.env.PI_SWARM_CHANNEL || MAIN;
	const open = (): Store => {
		if (store) return store;
		const opened = dir ? Store.open(dir) : null;
		if (!opened) throw new Error("this worker is not attached to a swarm directory");
		store = opened;
		return store;
	};
	const viewer = (board: Store) => {
		const self = board.member(memberName);
		return { name: memberName, channels: self?.channels ?? [MAIN] };
	};

	pi.registerTool({
		name: "swarm_worker",
		label: "Swarm board",
		description:
			"The shared board, three actions. `post_message`: post to the board (mention who must act; a post that names nobody wakes nobody). " +
			"`read_board`: read posts after a sequence number, or specific ones by number, in your channels or in `channel`. " +
			"`wait`: park until something you can see lands after `since`.",
		parameters: Type.Object({
			action: Type.Union(["post_message", "read_board", "wait"].map((a) => Type.Literal(a))),
			text: Type.Optional(Type.String({ description: "post_message: the message body." })),
			channel: Type.Optional(Type.String({ description: "Channel name without #. Default: your home channel (#" + home + ")." })),
			to: Type.Optional(Type.String({ description: "post_message: recipients, e.g. \"@coordinator\"." })),
			kind: Type.Optional(Type.Union(KINDS.map((k) => Type.Literal(k)))),
			since: Type.Optional(Type.Number({ description: "read_board/wait: only posts with a sequence greater than this." })),
			seqs: Type.Optional(Type.Array(Type.Number(), { description: "read_board: specific post numbers." })),
			limit: Type.Optional(Type.Number()),
			timeoutMs: Type.Optional(Type.Number({ description: "wait: max wait in ms (default 120000)." })),
		}),
		defaultActive: true,
		async execute(_id: string, params: any) {
			const board = open();
			const action = String(params.action ?? "read_board");
			if (action === "post_message") {
				const body = String(params.text ?? "").trim();
				if (!body) throw new Error("post_message needs text.");
				const channel = String(params.channel ?? home).replace(/^#/, "");
				if (!board.channelExists(channel)) {
					const active = board.meta.channels.map((c) => `#${c.name}`).join(", ");
					throw new Error(`#${channel} is not a channel of this swarm (active channels: ${active}).`);
				}
				const mentions = Array.from(new Set([...parseTargets(params.to), ...parseMentions(body)]));
				const added = board.append({ from: memberName, kind: params.kind ?? "report", text: body, mentions, channel });
				const post = added[added.length - 1];
				const to = mentions.length ? mentions.map((m) => `@${m}`).join(" ") : "nobody (no wake)";
				return text(`Posted #${post?.seq} in #${channel} → ${to}.`, { seq: post?.seq });
			}
			if (action === "wait") {
				const since = params.since ?? 0;
				const deadline = Date.now() + Math.max(1000, Math.min(600_000, params.timeoutMs ?? 120_000));
				while (Date.now() < deadline) {
					board.reload();
					const fresh = board.unread(viewer(board), since);
					if (fresh.length) return text(boardDigest(fresh, 12, TEXT_LIMIT), { reason: "posts", seq: fresh[fresh.length - 1].seq });
					await new Promise((r) => setTimeout(r, 800));
				}
				board.reload();
				const fresh = board.unread(viewer(board), since);
				if (fresh.length) return text(boardDigest(fresh, 12, TEXT_LIMIT), { reason: "posts", seq: fresh[fresh.length - 1].seq });
				return text(`Nothing new after #${since}. End your turn and you will be woken when someone names you.`, { reason: "timeout" });
			}
			board.reload();
			if (Array.isArray(params.seqs) && params.seqs.length) {
				const wanted = params.seqs.map((s: number) => Math.floor(s));
				const found = board.posts.filter((p) => wanted.includes(p.seq) && seesPost(p, viewer(board)));
				if (!found.length) return text(`No visible posts at #${wanted.join(", #")}.`, {});
				return text(found.map((p) => formatPost(p)).join("\n\n"), { seqs: found.map((p) => p.seq) });
			}
			const channel = params.channel ? String(params.channel).replace(/^#/, "") : undefined;
			const posts = board
				.since(params.since ?? 0, channel, params.limit ?? 30)
				.filter((p) => seesPost(p, viewer(board)));
			if (!posts.length) return text(params.since ? `No board posts after #${params.since}.` : "The board is empty.", { count: 0 });
			return text(boardDigest(posts, params.limit ?? 30, TEXT_LIMIT), { count: posts.length, head: board.head() });
		},
	});
}
