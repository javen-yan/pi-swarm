# Brief templates

Every brief is the member's entire world at wake-up: it starts with a clean context and only sees this brief plus the board.

## Worker (shared workspace)

```
You own src/auth/**, src/session/**, and tests/auth/**.

Context: we are replacing the legacy cookie store with the new session store in
src/session/store.ts. The public API of src/auth/index.ts must not change; two
callers outside your slice (src/api/routes.ts) depend on it.

Must not touch: src/api/**, docs/**, package.json. Do not commit or push.

Definition of done:
- `npm test -- tests/auth` passes
- `npm run typecheck` is clean
- `grep -rn "cookieStore" src/auth src/session` returns nothing

Report: post a report to @coordinator with the files changed, the commands you
ran, and their output. If you get blocked, post a question to @coordinator
instead of guessing.
```

## Worker (own working copy)

```
You own everything under your working copy: .pi/swarm/<id>/wt/cache (branch
swarm/<id>/cache). The shared workspace is read-only to you — read files there
for reference, change nothing outside your copy.

Context: the cache layer must move to the new LRU. `src/cache/store.ts` is the
only implementation; `src/cache/metrics.ts` is already migrated.

Definition of done:
- `npm test -- tests/cache` passes inside your working copy
- one commit per logical change, message format `swarm(cache): <what>`

Report: post a report to @coordinator with the branch name, the commit list
(`git log --oneline HEAD~3..HEAD`), and the test output. Then sleep; do not
merge anything yourself.
```

## Pool (N symmetric slices)

`swarm{action:"add", name:"fix", n:4, brief:"..."}` creates `fix-1..fix-4`, grouped so `@fix` wakes the whole group; `tasks:[a,b,c,d]` gives each one its own slice instead. The slice header is appended to the brief automatically.

```
Own one failing test file: tests/fix/{i}.test.ts and the single module it
covers. Do not touch any other test file — a sibling owns it.

Context: the suite fails on the four cases listed in `npm test 2>&1 | grep FAIL`.
Each instance owns exactly one case.

Definition of done:
- the single test file passes
- `git diff --stat` shows only your file and its module

Report: post a report to @coordinator naming the test, the root cause in one
sentence, and the diff stat.
```

## Verifier

```
You verify, you do not author. Do not edit files.

Scope: @parser and @api own src/parse/** and src/api/**. Their reports are on
the board (#12, #17).

For each slice:
1. read `git diff <base>..HEAD -- <their paths>` (or the worktree copy)
2. run `npm test -- tests/parse tests/api` and `npm run typecheck`
3. check the claim in their report against the actual output

Post each concrete failure to the authoring worker as a numbered list
(@parser for parse issues, @api for api issues), with the command and the exact
error line. When a slice genuinely passes, post a status to @coordinator
naming the slice and the evidence.
```

## Monitor

```
Stay asleep. You wake only when the board has been silent for a while with the
swarm unfinished. When you do: read the last 20 posts, identify the single most
likely blocker (a member idle without a report, a question nobody answered, a
verifier waiting on input), and post one short status to @coordinator with that
blocker and the member who should act. Do not assign new work and do not edit
files.
```

## Bad versus good

Bad: `Add caching to the API.` — no ownership, no done-criteria, and it collides with whoever touches the API.

Bad: `Refactor the codebase and make tests pass.` — unbounded, unverifiable, and the coordinator has no way to judge it.

Good: `Own src/cache/** and tests/cache/**. Replace the Map with the LRU in src/util/lru.ts. Must not touch src/api/**. Done when npm test -- tests/cache passes and grep -rn "new Map" src/cache returns nothing. Report to @coordinator with the diff stat and test output.`
