import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveWorkerThinking, SwarmManager } from "../src/manager.ts";
import { BoardStore, MAIN } from "../src/store.ts";
import type { SwarmMeta } from "../src/types.ts";
import { buildSwarmSnapshot } from "../src/ui-model.ts";

function makeStore() {
	const dir = mkdtempSync(join(tmpdir(), "pi-swarm-perf-"));
	const swarmDir = join(dir, ".pi", "swarm", "s-perf");
	const now = Date.now();
	const meta: SwarmMeta = {
		version: 2,
		id: "s-perf",
		title: "Perf Test",
		task: "Benchmark incremental board and caching",
		cwd: dir,
		dir: swarmDir,
		createdAt: now,
		updatedAt: now,
		status: "active",
		ownerSessionId: "perf-1",
		thinking: "high",
		maxActive: 6,
		channels: [{ name: MAIN, topic: "main", createdAt: now }],
		monitor: { quietMs: 120_000, lastNudgeAt: 0, budgetMs: 40 * 60_000 },
		members: [],
	};
	const store = new BoardStore(meta);
	store.addMember({
		name: "worker1",
		role: "worker",
		brief: "do work",
		sessionId: "sess-w1",
		state: "waiting",
	});
	return {
		dir,
		store,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

describe("Performance optimizations", () => {
	it("resolves worker thinking with automatic high->medium downgrade and env/member overrides", () => {
		const prev = process.env.PI_SWARM_WORKER_THINKING;
		try {
			delete process.env.PI_SWARM_WORKER_THINKING;
			assert.equal(resolveWorkerThinking(undefined, "high"), "medium");
			assert.equal(resolveWorkerThinking(undefined, "xhigh"), "medium");
			assert.equal(resolveWorkerThinking(undefined, "medium"), "medium");
			assert.equal(resolveWorkerThinking(undefined, "low"), "low");
			assert.equal(resolveWorkerThinking("high", "high"), "high");

			process.env.PI_SWARM_WORKER_THINKING = "low";
			assert.equal(resolveWorkerThinking(undefined, "high"), "low");
			assert.equal(resolveWorkerThinking("high", "high"), "high");
		} finally {
			if (prev === undefined) delete process.env.PI_SWARM_WORKER_THINKING;
			else process.env.PI_SWARM_WORKER_THINKING = prev;
		}
	});

	it("tails board.jsonl incrementally, buffers partial trailing lines, and recovers on truncation", () => {
		const fx = makeStore();
		try {
			fx.store.append({ from: "coordinator", kind: "brief", text: "first", mentions: [] });
			assert.equal(fx.store.posts.length, 1);

			// Simulate a partial trailing write (no closing newline yet)
			const rawLine = JSON.stringify({ channel: MAIN, from: "worker1", mentions: [], kind: "report", text: "second", ts: Date.now() });
			const mid = Math.floor(rawLine.length / 2);
			appendFileSync(fx.store.boardPath, rawLine.slice(0, mid), "utf8");
			fx.store.reload();
			assert.equal(fx.store.posts.length, 1);

			// Finish the line with closing newline
			appendFileSync(fx.store.boardPath, `${rawLine.slice(mid)}\n`, "utf8");
			const added = fx.store.sync();
			assert.equal(added.length, 1);
			assert.equal(added[0].seq, 2);
			assert.equal(added[0].text, "second");

			// Truncate file to 1 line and verify automatic full-reload fallback
			const oneLine = JSON.stringify({ channel: MAIN, from: "coordinator", mentions: [], kind: "status", text: "reset", ts: Date.now() });
			writeFileSync(fx.store.boardPath, `${oneLine}\n`, "utf8");
			fx.store.reload();
			assert.equal(fx.store.posts.length, 1);
			assert.equal(fx.store.posts[0].text, "reset");
		} finally {
			fx.cleanup();
		}
	});

	it("caches SwarmSnapshot across repeated reads and invalidates on new posts", async () => {
		const fx = makeStore();
		const manager = new SwarmManager({ sendMessage() {}, getActiveTools: () => [], setActiveTools() {} }, "/fake/entry.ts");
		manager.attach({ cwd: fx.dir, hasUI: false });
		manager.replaceStore(fx.store);
		try {
			const t0 = 1_700_000_000_000;
			const s1 = buildSwarmSnapshot(manager, t0);
			const s2 = buildSwarmSnapshot(manager, t0 + 500);
			assert.strictEqual(s1, s2, "expected cached snapshot reference within 2s bucket");

			await manager.post("user", { text: "invalidate cache", kind: "user" });
			const s3 = buildSwarmSnapshot(manager, t0 + 600);
			assert.notStrictEqual(s1, s3);
			assert.equal(s3.counts.posts, 1);
		} finally {
			manager.dispose();
			fx.cleanup();
		}
	});
});
