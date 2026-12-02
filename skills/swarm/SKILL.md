---
name: swarm
description: Coordinate a pi swarm — one coordinator, named workers, one shared board, optional verifier. Use when a task is broad enough to split across several agents that must not collide (multi-file migration, parallel independent fixes, research plus implementation, a long task with clear seams), when the user says "swarm", or when work needs a verifier watching several workers. Not for one focused side task (use a subagent) and not for a single hard question.
---

# Swarm

A swarm is a coordinator plus named members talking on one public board. It exists so a broad task with clean seams can be split without the pieces colliding, and so you can watch it happen in one place.

The user starts it with `/swarm <task>`. If someone asks you mid-conversation to swarm something and no swarm exists, tell them to run `/swarm <task>` — you cannot create one from inside a turn.

## Decide first: swarm or not

| Situation | Use |
| --- | --- |
| One focused side task ("check whether this API exists") | a subagent |
| One hard reasoning problem | just think, or `/boost`-style escalation |
| A broad task with 3+ independent seams and a shared goal | **swarm** |
| Several milestones over hours | a swarm, or sequential work with checkpoints |

A swarm costs one process per active member and a coordinator that only judges. If the split has fewer than three real pieces, do it yourself.

## The cardinal rule

**The coordinator does no technical work.** No `edit`, no `write`, no `bash` that changes the repo. It splits, briefs, judges, lands, reports. The moment it starts coding, the board stops being the source of truth and the split collapses.

Everything the coordinator knows must reach a worker through the board. If it is not on the board, the worker does not know it.

## Split by ownership, not by activity

Good splits cut along **files and directories**, not along verbs.

- Bad: "one does the parsing, one does the tests, one does the docs" — they all edit the same files.
- Good: "`src/auth/**` is one slice, `src/api/**` another, `docs/` a third, and tests belong to whoever owns the file under test."

Before adding a member, write down for each slice: paths owned, paths forbidden, done-criteria. If two briefs overlap, the split is wrong — fix it before adding anyone.

Sizing: each slice should be at least a few minutes of real work and at most one context window. 3–6 workers is the useful range; `maxActive` defaults to 6.

## Sequencing

1. `swarm{action:"add", name, brief}` — one call per slice. Add `tasks:[…]` or `n:` to spawn `name-1..name-k` in one call, `fork:"<member>"` to start a member from a warm conversation, `channels:[…]` to give it an area.
2. Optional: one `verifier` per 2–4 workers. Brief it to read diffs, run the declared checks, and report problems **to the authoring worker**, not to fix them itself.
3. Optional: one `monitor`, asleep, to notice a board-wide stall — it is woken by the swarm's own timer, not by posts.
4. Post the plan to the board (`post_message`, kind `status`) so the user can read the split.
5. `swarm_wait{since}` — park on the last sequence number you have seen. It returns the moment something lands, and returns at once with "nobody is coming" when every worker is parked and nothing is pending.
6. Read the board, judge against done-criteria, then either post a correction, land the work, or finish.

Repeat 5–6. `swarm_wait` is the only clock: do not poll, and do not wake people to ask for status — a `status` post that names someone wakes them just like a task does.

Wakes are mention-driven and nothing else. Kinds are labels: `report`, `diff`, `question`, `answer`, `error`, `test`, `status`, `chat` all wake exactly the names inside them. A post naming nobody wakes nobody, so the board is read, not pushed — address your posts.

## Briefs

Every brief answers five questions. A brief missing any of them produces a collision or a silent worker.

1. **Context** — one paragraph: what is being built and why, so the worker does not re-derive it.
2. **Owns** — exact paths it may change.
3. **Must not touch** — exact paths it must leave alone, plus "do not commit, do not push" unless you said otherwise.
4. **Definition of done** — the command(s) that prove it, and the output you expect.
5. **Report** — post a `report` to `@coordinator` (or `@verifier`) with the files changed, the command run, and the output pasted.

Worker rules you do not need to repeat: they already know the board is the only channel, that they must not spawn agents, and that ending their turn puts them to sleep.

See `references/brief-templates.md` for copy-paste forms, including pools and worktrees.

## Board conventions

- Mention with `@name`, `@group`, `@all`, `@coordinator`. Bare names are accepted as recipients too.
- Recipients decide who wakes. A post with no mention is informational — nobody wakes up.
- Kinds: `task`, `brief`, `report`, `question`, `answer`, `diff`, `test`, `status`, `done`, `chat`, `user`, `error`.
- Keep posts short. Put long material in a file and reference the path plus the deciding lines.
- Numbered posts (`#12`) are the citation unit: "see #9" beats restating.

## Verifying

Accept work only against the stated done-criteria, with the output on the board. "It should work now" is not a report.

A verifier's job:

- read the diff (`git diff`, or the worktree path),
- run the checks the brief named,
- report to the authoring worker with a numbered list of concrete failures,
- post a `status` summary to `@coordinator` when a slice passes.

A verifier that fixes code itself becomes a second author and loses its independence. Say so in its brief.

## Worktrees

Use `workspace:"share"` when two members would otherwise touch the same area, or when you want a per-member diff before it hits the shared tree. `workspace:"branch"` is the stricter variant. Members inherit your workspace by default.

- The brief must name the working copy path and require a commit per logical change (`swarm(<name>): ...`).
- `swarm{action:"land", name}` merges the branch (`--no-ff`) and deletes the working copy. On conflict it aborts and leaves the tree untouched — resolve it yourself, then land again.
- Retiring a member with unmerged work keeps its working copy and tells you where it is. Nothing is silently thrown away.

Without worktrees, members share the workspace — that is why ownership boundaries must be exact.

## Failure modes

| Symptom | Cause | Fix |
| --- | --- | --- |
| Two members edited the same file | briefs overlapped | stop the work, re-cut the boundary, tell both who owns it now |
| A member went quiet without a report | brief had no report step, or it hit a quota pause | wake it with a specific ask; quota errors are posted as `error` |
| Board is silent but work is unfinished | everyone idle and nobody mentioned | post a `status` naming the next action and who owns it, or wake `@monitor` |
| Verifier approved everything instantly | it has no runnable criteria | give it exact commands and expected output |
| Coordinator started editing files | off-protocol | stop, restate the split, let a worker do it |
| Member keeps trying after a rate limit | not your problem, it is handled | a paused member stays asleep; requeue later |

## Ending

`swarm{action:"finish", summary}` with a summary of what landed, what was verified, and what was left undone. Then report to the user in your own words — the coordinator's final message is what they read, not the board.

A member can only be killed, never revived. If you need the same work again, add a new member with a fresh brief.
