import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SwarmManager } from "../src/manager.ts";
import { BoardStore, MAIN } from "../src/store.ts";
import type { SwarmMeta } from "../src/types.ts";
import { buildSwarmSnapshot, computeGraph } from "../src/ui-model.ts";
import { SwarmWebServer } from "../src/web/server.ts";

// Provide a lightweight host shim for peerDependency `@earendil-works/pi-tui` during unit tests.
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const tuiShimUrl = "data:text/javascript," + encodeURIComponent(`
const stripAnsi = (s) => String(s ?? "").replace(/\\x1b\\[[0-9;]*m/g, "");
export function visibleWidth(s) { return stripAnsi(s).length; }
export function truncateToWidth(s, max, ellipsis = "…") {
  const plain = stripAnsi(s);
  if (max <= 0) return "";
  if (plain.length <= max) return plain;
  if (!ellipsis || max <= ellipsis.length) return plain.slice(0, max);
  return plain.slice(0, max - ellipsis.length) + ellipsis;
}
export function wrapTextWithAnsi(s, width) {
  const w = Math.max(1, width);
  const out = [];
  for (const para of String(s ?? "").split("\\n")) {
    if (!para) { out.push(""); continue; }
    for (let i = 0; i < para.length; i += w) out.push(para.slice(i, i + w));
  }
  return out.length ? out : [""];
}
export function matchesKey(data, id) {
  const map = {
    escape: "\\x1b", esc: "\\x1b", "ctrl+c": "\\x03",
    tab: "\\t", "shift+tab": "\\x1b[Z",
    up: "\\x1b[A", down: "\\x1b[B", right: "\\x1b[C", left: "\\x1b[D",
    enter: "\\r", return: "\\n", backspace: "\\x7f",
    space: " ", pageUp: "\\x1b[5~", pageDown: "\\x1b[6~",
    home: "\\x1b[H", end: "\\x1b[F",
  };
  return map[id] === data;
}
`);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-tui") {
			return { url: tuiShimUrl, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});

function createFixture(memberCount = 3) {
	const dir = mkdtempSync(join(tmpdir(), "pi-swarm-test-"));
	const swarmDir = join(dir, ".pi", "swarm", "s-test");
	const shotPath = join(dir, "preview.png");
	// Minimal 1x1 PNG header bytes
	writeFileSync(shotPath, Buffer.from("89504e470d0a1a0a", "hex"));

	const now = Date.now();
	const meta: SwarmMeta = {
		version: 2,
		id: "s-test",
		title: "Ship 3D Snake",
		task: "Build physics, renderer, input and automated tests.",
		cwd: dir,
		dir: swarmDir,
		createdAt: now - 10 * 60_000,
		updatedAt: now,
		status: "active",
		ownerSessionId: "sess-1",
		model: "anthropic/claude-sonnet-4",
		maxActive: 6,
		channels: [
			{ name: MAIN, topic: "everything", createdAt: now - 10 * 60_000 },
			{ name: "render", topic: "canvas and shaders", createdAt: now - 9 * 60_000 },
		],
		monitor: { quietMs: 120_000, lastNudgeAt: 0, budgetMs: 40 * 60_000 },
		members: [],
	};
	const store = new BoardStore(meta);
	const names = ["logic", "render", "tests"];
	for (let i = 0; i < memberCount; i++) {
		const name = names[i] ?? `worker-${i + 1}`;
		store.addMember({
			name,
			role: name === "tests" ? "verifier" : "worker",
			brief: `Own src/${name}.ts. Do not touch other files. Run node --test.`,
			sessionId: `sess-${name}`,
			state: i === 0 ? "working" : "waiting",
			channels: name === "render" ? [MAIN, "render"] : [MAIN],
			homeChannel: name === "render" ? "render" : MAIN,
			lastReadSeq: 2,
			runs: 1,
			activity: i === 0 ? "bash: node --test" : "sleeping",
			waitSince: i === 0 ? undefined : now - 90_000,
			usage: { input: 12000, output: 1800, cacheRead: 40000, cacheWrite: 0, cost: 0.12 },
		});
	}
	store.append({ from: "coordinator", kind: "brief", channel: MAIN, text: "@logic own physics engine", mentions: ["logic"] });
	store.append({
		from: "render",
		kind: "report",
		channel: "render",
		text: `@coordinator [done] renderer ready. Screenshot: ./preview.png`,
		mentions: ["coordinator"],
	});
	store.append({ from: "tests", kind: "error", channel: MAIN, text: "@logic test failure on boundary wrap", mentions: ["logic"] });

	const piMock = { sendMessage: () => {}, getActiveTools: () => [], setActiveTools: () => {} };
	const manager = new SwarmManager(piMock, "/fake/entry.ts");
	manager.attach({
		cwd: dir,
		hasUI: false,
		model: { provider: "anthropic", id: "claude-sonnet-4" },
		modelRegistry: {
			getAvailable: () => [
				{ provider: "anthropic", id: "claude-sonnet-4" },
				{ provider: "google", id: "gemini-2.5-pro" },
			],
		},
	});
	manager.replaceStore(store);

	return {
		dir,
		store,
		manager,
		cleanup: () => {
			manager.dispose();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe("AGY core parity & SwarmSnapshot ViewModel", () => {
	it("lists host models, switches parked member model with auto-resume, and exempts user rate limit", async () => {
		const fx = createFixture();
		try {
			const models = fx.manager.listModels();
			assert.match(models, /anthropic\/claude-sonnet-4/);
			assert.match(models, /google\/gemini-2\.5-pro/);

			// Working member cannot be switched mid-turn
			await assert.rejects(() => fx.manager.setModel("logic", "google/gemini-2.5-pro"), /currently working/);

			// Parked member switches model and gets rung to resume
			const msg = await fx.manager.setModel("render", "google/gemini-2.5-pro", "quota switch");
			assert.match(msg, /google\/gemini-2\.5-pro/);
			const renderMember = fx.manager.member("render")!;
			assert.equal(renderMember.model, "google/gemini-2.5-pro");
			assert.notEqual(renderMember.pendingSeq, null);

			// User posts are not rate-limited when sent back-to-back
			const p1 = await fx.manager.post("user", { text: "first note", kind: "user" });
			const p2 = await fx.manager.post("user", { text: "second note", kind: "user" });
			assert.ok(p1 && p2 && p2.seq === p1.seq + 1);
		} finally {
			fx.cleanup();
		}
	});

	it("builds SwarmSnapshot with budget, groups, milestones, artifacts, and replay graph", () => {
		const fx = createFixture();
		try {
			const snap = buildSwarmSnapshot(fx.manager);
			assert.equal(snap.hasSwarm, true);
			assert.equal(snap.counts.working, 1);
			assert.equal(snap.counts.parked, 2);
			assert.equal(snap.counts.doneMilestones, 1);
			assert.ok(snap.budget && snap.budget.percent >= 20 && snap.budget.percent <= 30);
			assert.equal(snap.groups.length, 1);
			assert.equal(snap.groups[0].label, "#render");
			assert.equal(snap.artifacts.length, 1);
			assert.equal(snap.artifacts[0].isImage, true);
			assert.equal(snap.artifacts[0].exists, true);

			const partialGraph = computeGraph(snap.posts, snap.members, 1);
			assert.equal(partialGraph.edges.length, 1);
			assert.equal(partialGraph.edges[0].from, "coordinator");
			assert.equal(partialGraph.edges[0].to, "logic");
		} finally {
			fx.cleanup();
		}
	});
});

describe("TUI SwarmPane (/swarm-ui)", () => {
	it("renders all 4 tabs cleanly at wide and narrow widths without overflow, and fixes member scroll reveal", async () => {
		const { SwarmPane } = await import("../src/ui.ts");
		const fx = createFixture(14);
		try {
			const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
			const tui = { terminal: { rows: 22 }, requestRender() {} };
			const pane = new SwarmPane(fx.manager, tui, theme, {}, () => {});

			for (const width of [140, 62]) {
				for (const key of ["1", "2", "3", "4"]) {
					pane.handleInput(key);
					const lines = pane.render(width);
					assert.ok(lines.length >= 10, `expected frame lines for tab ${key} at width ${width}`);
					for (const line of lines) {
						assert.ok(stripAnsi(line).length <= width, `line overflow at width ${width}: ${stripAnsi(line).length}`);
					}
				}
			}

			// Verify Members scroll reveal with 14 members in a 22-row terminal
			pane.handleInput("3");
			pane.render(120);
			for (let i = 0; i < 11; i++) pane.handleInput("j");
			const scrolled = pane.render(120).join("\n");
			assert.match(scrolled, /@worker-12/);

			// Verify inline compose posts to board
			const before = fx.manager.posts.length;
			pane.handleInput("2");
			pane.handleInput("p");
			for (const ch of "@render hello from tui") pane.handleInput(ch);
			pane.handleInput("\r");
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(fx.manager.posts.length, before + 1);
			assert.equal(fx.manager.posts[fx.manager.posts.length - 1].from, "user");

			// Verify inline kill confirmation on Members tab
			pane.handleInput("3");
			pane.handleInput("g");
			pane.render(120);
			pane.handleInput("x");
			pane.handleInput("y");
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(fx.manager.member("logic")?.state, "killed");

			pane.dispose();
		} finally {
			fx.cleanup();
		}
	});
});

describe("Local Web Dashboard (/swarm-web)", () => {
	it("serves HTML, snapshot, artifact image, SSE updates, and token-protected actions", async () => {
		const fx = createFixture();
		const server = new SwarmWebServer(fx.manager);
		try {
			const { url, token } = await server.start(0);
			assert.equal(fx.manager.webDashboardUrl, url);

			// 1. HTML page
			const htmlRes = await fetch(`${url}/`);
			assert.equal(htmlRes.status, 200);
			const html = await htmlRes.text();
			assert.match(html, /pi-swarm/);
			assert.ok(html.includes(token));

			// 2. Snapshot JSON
			const snapRes = await fetch(`${url}/api/snapshot`);
			assert.equal(snapRes.status, 200);
			const snap = (await snapRes.json()) as any;
			assert.equal(snap.meta.title, "Ship 3D Snake");
			assert.equal(snap.artifacts.length, 1);

			// 3. Artifact preview endpoint
			const artRes = await fetch(`${url}/api/artifact?id=${encodeURIComponent(snap.artifacts[0].id)}`);
			assert.equal(artRes.status, 200);
			assert.equal(artRes.headers.get("content-type"), "image/png");

			// 4. Write endpoint rejects missing token
			const forbidden = await fetch(`${url}/api/post`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text: "unauthorized" }),
			});
			assert.equal(forbidden.status, 403);

			// 5. Write endpoint succeeds with valid token
			const okPost = await fetch(`${url}/api/post`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Swarm-Token": token },
				body: JSON.stringify({ text: "@render check contrast", channel: "render" }),
			});
			assert.equal(okPost.status, 200);
			const posted = (await okPost.json()) as any;
			assert.equal(posted.ok, true);
			assert.equal(posted.post.channel, "render");

			// 5b. Models list & model switch endpoint
			const modelsRes = await fetch(`${url}/api/models`);
			assert.equal(modelsRes.status, 200);
			const modelsJson = (await modelsRes.json()) as any;
			assert.ok(modelsJson.models.includes("google/gemini-2.5-pro"));
			const switchRes = await fetch(`${url}/api/members/render/model`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Swarm-Token": token },
				body: JSON.stringify({ model: "google/gemini-2.5-pro" }),
			});
			assert.equal(switchRes.status, 200);
			assert.equal(fx.manager.member("render")?.model, "google/gemini-2.5-pro");

			// 6. SSE stream delivers initial snapshot
			const ac = new AbortController();
			const sseRes = await fetch(`${url}/api/events`, { signal: ac.signal });
			assert.equal(sseRes.status, 200);
			const reader = sseRes.body!.getReader();
			const firstChunk = await reader.read();
			const text = new TextDecoder().decode(firstChunk.value);
			assert.match(text, /event: snapshot/);
			assert.match(text, /Ship 3D Snake/);
			ac.abort();
		} finally {
			await server.stop();
			assert.equal(fx.manager.webDashboardUrl, undefined);
			fx.cleanup();
		}
	});
});
