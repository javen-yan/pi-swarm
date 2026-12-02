# Changelog

## [0.1.1] - 2026-12-02

- Streamlined `README.md` install and quick-start guide in standard Pi package style (`pi install npm:@javen-yan/pi-swarm`) and removed outdated local skill symlink instructions.
- Verified automated GitHub Actions CI & tag-triggered npm Provenance release pipeline.

## [0.1.0] - 2026-12-02

### AGY Parity & Orchestration
- Added `swarm{action:"models"}` to list available models from the host registry.
- `swarm{action:"model"}` now enforces switching parked/stopped members and automatically wakes them to resume unfinished work.
- `addPool` now forwards `fork` so pooled/sharded workers can start warm.
- Added in-memory per-member recent tool activity ring buffer (`recentEvents`), `nudgeMember()`, and exempted `@user` posts from worker rate limiting.

### Dual-Track UI (`/swarm-ui` & `/swarm-web`)
- Extracted shared `SwarmSnapshot` ViewModel (`src/ui-model.ts`) with Overview, Work Groups, budget progress, `[done]` milestones, artifact/screenshot extraction, and communication graph computation.
- Refactored `/swarm-ui` into a 4-view (`Overview`, `Board`, `Members`, `Timeline`) responsive Master-Detail TUI console with `#channel` & alert filtering, inline compose (`p`/`r`), member actions (`w` wake, `m` land, `x` kill, `S` stop), thin-bar Timeline replay preview, workspace path shortening, and fixed `Members` scroll reveal.
- Added zero-dependency `/swarm-web` local HTTP + SSE dashboard (`127.0.0.1` + per-session token, dark/light theme) featuring AGY-style Overview cards, chronological artifact/screenshot lightbox timeline, collapsible Markdown Board with compose & Reply, single-pane Member Inspector with model switching, and geometry-accurate pill-node SVG communication graph with Replay scrubber.

### Performance
- Workers automatically default to `medium` thinking when the coordinator runs `high`/`xhigh` (overridable via `PI_SWARM_WORKER_THINKING` or `add{thinking}`).
- Upgraded `BoardStore.reload()` to byte-offset incremental tailing and added `fs.watch` event-driven routing with 100ms ring coalescing.
- Suppressed stale `pendingSeq` re-wakes when a worker already posted after that sequence during its turn, updated kickoff prompts for parallel initial `add` calls, and added `SwarmSnapshot` caching.

## [0.0.1] - 2026-12-02

First release, built on the model Antigravity's native swarm uses. Swarms written by earlier
prototypes are ignored rather than upgraded: `swarm.json` carries `version: 2`.

### Tools

- Coordinator gets four tools: `swarm` (`action: status|add|model|kill|title|channel|land|finish`),
  `post_message`, `read_board`, `swarm_wait`.
- Every worker, verifier and monitor gets one tool: `swarm_worker` (`action: post_message|read_board|wait`).
- Commands: `/swarm`, `/swarm-ui`, `/swarm-stop`.

### Behaviour

- **Wakes are address-driven.** A post wakes the members it names and nobody else. `kind` is a label;
  `status`, `chat` and `monitor` posts wake nobody on their own. `wakeMode: "anything"` subscribes a
  member to every post in its channels.
- **`swarm_wait` sleeps on a sequence number** (`since`) instead of polling a timer, and returns
  immediately with "nobody is coming" when every member is parked and nothing is pending.
- **Channels.** `#main` plus one channel per work area; a worker posts to its home channel by default
  and sees `#main` plus its own channels plus anything that names it. Posting does not subscribe.
- **States.** `working`, `waiting` (parked on `#N`), `stopped` (revivable), `killed` (not). `add` on a
  stopped name revives it; `kill` is final.
- **`fork`** copies a member's conversation file and rewrites ids, so a new worker starts warm.
- **`[done]`** in a post with no mentions mutes the monitor: the swarm has a terminator.
- **Rate limit** of 800 ms between posts: `posting too fast; slow down and retry`.
- Wall-clock budget (40 min) with a single coordinator interrupt, and a `swarm_wait` timeout that says
  what is still running.

### Pane

`/swarm-ui` opens an 84% × 80% bordered overlay with `Board`, `Members` and `Graph` tabs, post blocks
that expand in place, a member filter, a from×to mention matrix with replay, a scrollbar, mouse support
(click a tab, a post or a member; wheel scrolls and pauses follow), and `PI_SWARM_UI_WIDTH` /
`PI_SWARM_UI_HEIGHT` size overrides.

### Package

Ship as a pi package: `extensions/` entry, `skills/`, `prompts/` (`/swarm-plan`, `/swarm-review`),
`pi-package` keyword, host libraries declared as `peerDependencies: "*"`, and a changelog Pi reads
after an upgrade.
