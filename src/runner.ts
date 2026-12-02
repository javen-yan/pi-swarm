import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { emptyUsage, type Usage } from "./types.ts";

export interface PiRunOptions {
	cwd: string;
	sessionDir: string;
	sessionId: string;
	prompt: string;
	model?: string;
	thinking?: string;
	extensionEntry: string;
	tools: string[];
	env: Record<string, string>;
	maxRunMs?: number;
	onEvent?: (event: PiStreamEvent) => void;
}

export interface PiStreamEvent {
	type: string;
	[key: string]: unknown;
}

export interface PiRunResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	finalText: string;
	usage: Usage;
	turns: number;
	postedSomething: boolean;
	aborted: boolean;
	error?: string;
	stderrTail: string;
	durationMs: number;
}

const QUOTA_RE = /(quota|rate.?limit|429|insufficient|usage limit|out of credit|billing)/i;

export function isQuotaError(text: string): boolean {
	return QUOTA_RE.test(text);
}

export function resolvePiBinary(): string {
	const explicit = process.env.PI_SWARM_PI_BINARY?.trim();
	if (explicit) return explicit;
	const local = join(homedir(), ".pi", "agent", "bin", "pi");
	if (existsSync(local)) return local;
	return "pi";
}

function normalizeThinking(level?: string): string | undefined {
	if (!level) return undefined;
	const value = level.toLowerCase();
	const allowed = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	return allowed.includes(value) ? value : undefined;
}

function extractText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
				return String((block as { text?: unknown }).text ?? "");
			}
			return "";
		})
		.join("");
}

function addUsage(target: Usage, raw: unknown): void {
	if (!raw || typeof raw !== "object") return;
	const u = raw as Record<string, unknown>;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	target.input += num(u.input);
	target.output += num(u.output);
	target.cacheRead += num(u.cacheRead);
	target.cacheWrite += num(u.cacheWrite);
	const cost = u.cost;
	if (typeof cost === "number") target.cost += cost;
	else if (cost && typeof cost === "object") target.cost += num((cost as Record<string, unknown>).total);
}

export function summarizeToolCall(name: string, args: unknown): string {
	if (!args || typeof args !== "object") return name;
	const a = args as Record<string, unknown>;
	const pick = (key: string, max = 70): string | undefined => {
		const value = a[key];
		if (typeof value !== "string" || !value.trim()) return undefined;
		const flat = value.replace(/\s+/g, " ").trim();
		return flat.length > max ? `${flat.slice(0, max)}…` : flat;
	};
	const detail =
		pick("description") ??
		pick("command") ??
		pick("path") ??
		pick("file_path") ??
		pick("pattern") ??
		pick("query") ??
		pick("text", 40);
	return detail ? `${name}: ${detail}` : name;
}

export function runPiAgent(options: PiRunOptions): { promise: Promise<PiRunResult>; stop: () => void } {
	const args = [
		"--mode",
		"json",
		"--session-id",
		options.sessionId,
		"--session-dir",
		options.sessionDir,
		"--no-mcp",
		"--no-extensions",
		"--approve",
		"-e",
		options.extensionEntry,
		"-t",
		options.tools.join(","),
	];
	const model = options.model?.trim();
	if (model) args.push("--model", model);
	const thinking = normalizeThinking(options.thinking);
	if (thinking) args.push("--thinking", thinking);

	const started = Date.now();
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn(resolvePiBinary(), args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env, PI_SWARM_CHILD: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			promise: Promise.resolve({
				code: null,
				signal: null,
				finalText: "",
				usage: emptyUsage(),
				turns: 0,
				postedSomething: false,
				aborted: false,
				error: `failed to spawn pi: ${message}`,
				stderrTail: "",
				durationMs: 0,
			}),
			stop: () => {},
		};
	}

	const usage = emptyUsage();
	let finalText = "";
	let turns = 0;
	let postedSomething = false;
	let stderrTail = "";
	let aborted = false;
	let hardError: string | undefined;
	let stdoutBuffer = "";
	let settled = false;

	const handleEvent = (event: PiStreamEvent) => {
		if (!event || typeof event.type !== "string") return;
		if (event.type === "tool_execution_start") {
			const toolName = String(event.toolName ?? "");
			if (toolName === "swarm_worker" || toolName === "post_message") postedSomething = true;
			options.onEvent?.(event);
			return;
		}
		if (event.type === "turn_end") {
			turns += 1;
			options.onEvent?.(event);
			return;
		}
		if (event.type === "message_end") {
			const message = event.message as { role?: string; content?: unknown } | undefined;
			if (message?.role === "assistant") {
				const text = extractText(message).trim();
				if (text) finalText = text;
				addUsage(usage, (message as { usage?: unknown }).usage);
			}
			options.onEvent?.(event);
			return;
		}
		if (event.type === "agent_settled" && event.aborted === true) aborted = true;
		if (event.type === "error") hardError = String((event as { error?: unknown }).error ?? "agent error");
		options.onEvent?.(event);
	};

	const promise = new Promise<PiRunResult>((resolve) => {
		const finish = (code: number | null, signal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(guard);
			const errText = stderrTail.trim();
			const error = hardError ?? (errText && code !== 0 ? errText.split("\n").slice(-4).join("\n") : undefined);
			resolve({
				code,
				signal,
				finalText,
				usage,
				turns,
				postedSomething,
				aborted,
				error,
				stderrTail: errText.slice(-2000),
				durationMs: Date.now() - started,
			});
		};

		const guard = setTimeout(
			() => {
				aborted = true;
				killChild(child);
			},
			Math.max(60_000, options.maxRunMs ?? 45 * 60_000),
		);

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdoutBuffer += chunk;
			let idx = stdoutBuffer.indexOf("\n");
			while (idx >= 0) {
				const line = stdoutBuffer.slice(0, idx).replace(/\r$/, "");
				stdoutBuffer = stdoutBuffer.slice(idx + 1);
				if (line.trim()) {
					try {
						handleEvent(JSON.parse(line) as PiStreamEvent);
					} catch {
						// ignore malformed lines
					}
				}
				idx = stdoutBuffer.indexOf("\n");
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderrTail = `${stderrTail}${chunk}`.slice(-8000);
		});
		child.on("error", (error) => {
			hardError = `pi child failed: ${error.message}`;
			finish(null, null);
		});
		child.on("close", (code, signal) => finish(code, signal));

		try {
			child.stdin.end(options.prompt);
		} catch {
			// child may have exited already
		}
	});

	return {
		promise,
		stop: () => {
			aborted = true;
			killChild(child);
		},
	};
}

function killChild(child: ChildProcessWithoutNullStreams): void {
	if (child.killed || child.exitCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {
		return;
	}
	setTimeout(() => {
		if (child.exitCode === null) {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
		}
	}, 4000).unref?.();
}
