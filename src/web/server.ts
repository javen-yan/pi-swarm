import { randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, resolve, sep } from "node:path";
import type { SwarmManager } from "../manager.ts";
import { buildSwarmSnapshot } from "../ui-model.ts";
import { renderWebPage } from "./page.ts";

const MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".md": "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".log": "text/plain; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".diff": "text/plain; charset=utf-8",
	".patch": "text/plain; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
};

function isInside(target: string, root: string): boolean {
	const t = resolve(target);
	const r = resolve(root);
	return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buf.length;
		if (size > maxBytes) throw new Error("request body too large");
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) return {};
	const parsed = JSON.parse(raw);
	return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	res.end(payload);
}

export class SwarmWebServer {
	private server: Server | null = null;
	private clients = new Set<ServerResponse>();
	private authToken = "";
	private currentUrl: string | undefined;
	private unsubscribe?: () => void;
	private broadcastTimer?: NodeJS.Timeout;
	private heartbeatTimer?: NodeJS.Timeout;

	constructor(private manager: SwarmManager) {}

	get url(): string | undefined {
		return this.currentUrl;
	}

	get running(): boolean {
		return Boolean(this.server && this.currentUrl);
	}

	async start(port?: number): Promise<{ url: string; port: number; token: string }> {
		if (this.server && this.currentUrl) {
			const addr = this.server.address() as AddressInfo;
			return { url: this.currentUrl, port: addr.port, token: this.authToken };
		}

		this.authToken = randomBytes(24).toString("hex");
		const desiredPort = port ?? Number(process.env.PI_SWARM_WEB_PORT || 0);
		const server = createServer((req, res) => {
			void this.handleRequest(req, res).catch((err) => {
				if (!res.headersSent) sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
			});
		});

		await new Promise<void>((resolveReady, rejectReady) => {
			server.once("error", rejectReady);
			server.listen(Number.isFinite(desiredPort) && desiredPort >= 0 ? desiredPort : 0, "127.0.0.1", () => {
				server.removeListener("error", rejectReady);
				resolveReady();
			});
		});

		this.server = server;
		const addr = server.address() as AddressInfo;
		this.currentUrl = `http://127.0.0.1:${addr.port}`;
		this.manager.setWebUrl(this.currentUrl);

		this.unsubscribe = this.manager.onChange(() => this.scheduleBroadcast());
		this.heartbeatTimer = setInterval(() => this.broadcast(), 5000);
		this.heartbeatTimer.unref?.();

		return { url: this.currentUrl, port: addr.port, token: this.authToken };
	}

	async stop(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		this.broadcastTimer = undefined;
		this.heartbeatTimer = undefined;

		for (const client of this.clients) {
			try {
				client.end();
			} catch {
				// ignore
			}
		}
		this.clients.clear();

		const server = this.server;
		this.server = null;
		this.currentUrl = undefined;
		this.manager.setWebUrl(undefined);

		if (server) {
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
	}

	private scheduleBroadcast(): void {
		if (this.broadcastTimer || !this.clients.size) return;
		this.broadcastTimer = setTimeout(() => {
			this.broadcastTimer = undefined;
			this.broadcast();
		}, 120);
		this.broadcastTimer.unref?.();
	}

	private broadcast(): void {
		if (!this.clients.size) return;
		const payload = `event: snapshot\ndata: ${JSON.stringify(buildSwarmSnapshot(this.manager))}\n\n`;
		for (const client of [...this.clients]) {
			if (client.destroyed || client.writableEnded) {
				this.clients.delete(client);
				continue;
			}
			try {
				client.write(payload);
			} catch {
				this.clients.delete(client);
			}
		}
	}

	private isAuthorizedWrite(req: IncomingMessage): boolean {
		const token = String(req.headers["x-swarm-token"] ?? "");
		if (!token || token !== this.authToken) return false;
		const host = String(req.headers.host ?? "");
		if (!/^127\.0\.0\.1(?::\d+)?$|^localhost(?::\d+)?$/i.test(host)) return false;
		return true;
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const method = (req.method ?? "GET").toUpperCase();
		const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
		const pathname = parsed.pathname;

		if (method === "GET" && pathname === "/") {
			const html = renderWebPage(this.authToken);
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			});
			res.end(html);
			return;
		}

		if (method === "GET" && pathname === "/api/snapshot") {
			sendJson(res, 200, buildSwarmSnapshot(this.manager));
			return;
		}

		if (method === "GET" && pathname === "/api/models") {
			const raw = this.manager.listModels(true);
			const models = raw
				.split("\n")
				.map((line) => line.match(/^\s*-\s+([^\s]+)/)?.[1])
				.filter((m): m is string => Boolean(m));
			sendJson(res, 200, { models });
			return;
		}

		if (method === "GET" && pathname === "/api/events") {
			res.writeHead(200, {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
			});
			res.write(`event: snapshot\ndata: ${JSON.stringify(buildSwarmSnapshot(this.manager))}\n\n`);
			this.clients.add(res);
			req.on("close", () => this.clients.delete(res));
			return;
		}

		if (method === "GET" && pathname === "/api/artifact") {
			const id = parsed.searchParams.get("id") ?? "";
			const snap = buildSwarmSnapshot(this.manager);
			const artifact = snap.artifacts.find((a) => a.id === id);
			if (!artifact || !artifact.exists || !snap.meta) {
				sendJson(res, 404, { error: "artifact not found" });
				return;
			}
			const allowed = isInside(artifact.absPath, snap.meta.cwd) || isInside(artifact.absPath, tmpdir()) || isInside(artifact.absPath, "/tmp");
			if (!allowed) {
				sendJson(res, 403, { error: "artifact outside allowed workspace" });
				return;
			}
			const stat = statSync(artifact.absPath);
			if (!stat.isFile() || stat.size > 15 * 1024 * 1024) {
				sendJson(res, 413, { error: "artifact too large or not a file" });
				return;
			}
			const contentType = MIME[extname(artifact.absPath).toLowerCase()] ?? "application/octet-stream";
			res.writeHead(200, {
				"Content-Type": contentType,
				"Content-Length": String(stat.size),
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			});
			createReadStream(artifact.absPath).pipe(res);
			return;
		}

		if (method === "POST" && pathname.startsWith("/api/")) {
			if (!this.isAuthorizedWrite(req)) {
				sendJson(res, 403, { error: "forbidden: missing or invalid X-Swarm-Token" });
				return;
			}
			const body = await readJsonBody(req);

			if (pathname === "/api/post") {
				const post = await this.manager.post("user", {
					text: String(body.text ?? ""),
					channel: body.channel ? String(body.channel) : undefined,
					to: body.to ? String(body.to) : undefined,
					kind: (body.kind as any) ?? "user",
				});
				sendJson(res, 200, { ok: true, post });
				return;
			}

			if (pathname === "/api/swarm/stop") {
				const message = await this.manager.stop(body.reason ? String(body.reason) : "stopped from /swarm-web");
				sendJson(res, 200, { ok: true, message });
				return;
			}

			const memberMatch = pathname.match(/^\/api\/members\/([^/]+)\/(nudge|kill|land|model)$/);
			if (memberMatch) {
				const name = decodeURIComponent(memberMatch[1]);
				const action = memberMatch[2];
				if (action === "nudge") {
					const post = await this.manager.nudgeMember(name, body.text ? String(body.text) : undefined);
					sendJson(res, 200, { ok: true, post });
					return;
				}
				if (action === "model") {
					const message = await this.manager.setModel(
						name,
						String(body.model ?? ""),
						body.reason ? String(body.reason) : "switched from /swarm-web",
					);
					sendJson(res, 200, { ok: true, message });
					return;
				}
				if (action === "kill") {
					const message = await this.manager.removeMember(name, body.reason ? String(body.reason) : "killed from /swarm-web");
					sendJson(res, 200, { ok: true, message });
					return;
				}
				if (action === "land") {
					const message = await this.manager.land(name);
					sendJson(res, 200, { ok: true, message });
					return;
				}
			}

			sendJson(res, 404, { error: "unknown endpoint" });
			return;
		}

		sendJson(res, 404, { error: "not found" });
	}
}
