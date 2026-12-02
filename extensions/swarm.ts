import { fileURLToPath } from "node:url";
import { Text } from "@earendil-works/pi-tui";
import { SwarmManager } from "../src/manager.ts";
import { coordinatorPrompt, kickoffPrompt } from "../src/prompts.ts";
import { registerCoordinatorTools, registerWorkerTools } from "../src/tools.ts";
import { SWARM_OVERLAY, SwarmPane } from "../src/ui.ts";

const ENTRY = fileURLToPath(import.meta.url);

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
	chat: "muted",
	error: "error",
	monitor: "dim",
};
const IS_WORKER = process.env.PI_SWARM_CHILD === "1" && Boolean(process.env.PI_SWARM_MEMBER);

export default function (pi: any) {
	// A worker process loads this same extension, but only gets board tools and no commands.
	if (IS_WORKER) {
		registerWorkerTools(pi);
		return;
	}

	const manager = new SwarmManager(pi, ENTRY);
	registerCoordinatorTools(pi, manager);

	pi.registerMessageRenderer("pi-swarm", (message: any, options: any, theme: any) => {
		const details = message.details as { post?: { seq?: number; channel?: string; from: string; kind: string; text: string; to: string[] } } | undefined;
		const post = details?.post;
		const lines: string[] = [];
		const kindColor = post ? KIND_COLOR[post.kind] ?? "muted" : "muted";
		const head = post
			? [
					theme.fg("accent", `#${post.seq ?? "?"}`),
					post.channel && post.channel !== "main" ? theme.fg("accent", `#${post.channel}`) : "",
					theme.bold(`@${post.from}`),
					theme.fg("muted", post.to.length ? `→ ${post.to.map((t) => `@${t}`).join(" ")}` : "→ nobody"),
					theme.fg(kindColor, `· ${post.kind}`),
				]
					.filter(Boolean)
					.join(" ")
			: theme.fg("accent", "swarm");
		lines.push(head);
		const body = (post?.text ?? String(message.content ?? "")).trim();
		const max = options?.expanded ? 4000 : 12;
		const shown = body.split("\n").slice(0, max).join("\n");
		lines.push(shown);
		if (!options?.expanded && body.split("\n").length > max) lines.push(theme.fg("dim", `… ${body.split("\n").length - max} more lines`));
		return new Text(lines.join("\n"));
	});

	// ------------------------------------------------------------------ commands

	pi.registerCommand("swarm", {
		description: "Start a swarm for a task: /swarm <task> (also: /swarm status|stop|ui)",
		handler: async (args: string, ctx: any) => {
			manager.attach(ctx);
			const input = args.trim();
			const sub = input.toLowerCase();

			if (!input) {
				ctx.ui.notify(manager.statusText(), manager.swarm ? "info" : "warning");
				return;
			}
			if (sub === "status") {
				ctx.ui.notify(manager.statusText(), "info");
				return;
			}
			if (sub === "stop") {
				ctx.ui.notify(await manager.stop(), "info");
				return;
			}
			if (sub === "ui" || sub === "board") {
				await openPane(ctx);
				return;
			}

			try {
				const meta = await manager.create(input, ctx);
				ctx.ui.notify(`Swarm "${meta.title}" created at ${meta.dir}. Coordinator is splitting the work.`, "info");
				await pi.sendUserMessage(kickoffPrompt(meta));
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("swarm-ui", {
		description: "Open the live swarm pane (Board / Members / Graph)",
		handler: async (_args: string, ctx: any) => {
			manager.attach(ctx);
			await openPane(ctx);
		},
	});

	pi.registerCommand("swarm-stop", {
		description: "Stop the active swarm and put its workers to sleep",
		handler: async (_args: string, ctx: any) => {
			manager.attach(ctx);
			ctx.ui.notify(await manager.stop(), "info");
		},
	});

	async function openPane(ctx: any): Promise<void> {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(manager.statusText(), "info");
			return;
		}
		await ctx.ui.custom(
			(tui: any, theme: any, keybindings: any, done: (value?: string) => void) => new SwarmPane(manager, tui, theme, keybindings, done),
			{
				overlay: true,
				overlayOptions: { ...SWARM_OVERLAY, minWidth: 46 },
			},
		);
	}

	// -------------------------------------------------------------------- events

	pi.on("session_start", (_event: any, ctx: any) => {
		manager.attach(ctx);
		const sessionId = String(ctx.sessionManager?.getSessionId?.() ?? "");
		if (sessionId) manager.loadFromDisk(sessionId);
	});

	pi.on("before_agent_start", (_event: any, ctx: any) => {
		const meta = manager.swarm;
		if (!meta || meta.status !== "active") return;
		const base = ctx.getSystemPrompt?.() ?? "";
		const section = coordinatorPrompt(meta, manager.posts);
		return { systemPrompt: `${base}\n\n---\n\n${section}` };
	});

	pi.on("session_shutdown", () => {
		manager.dispose();
	});
}
