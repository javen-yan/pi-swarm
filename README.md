# pi-swarm

An Antigravity-style `/swarm` for [pi](https://pi.dev): one coordinator conversation, named workers, one channel-aware board, a verifier, and a live swarm pane.

![The swarm pane, Board view](assets/preview.png)

| Members | Graph |
| --- | --- |
| ![Members view](assets/preview-members.png) | ![Graph view](assets/preview-graph.png) |

A swarm is not a subagent fan-out. Subagents are focused side tasks. A swarm splits a broad task into clean, non-colliding pieces and keeps every piece talking through a single board, so you can see the whole thing work.

## Usage

It is a [pi package](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md): `package.json` carries a `pi` manifest, the extension lives in `extensions/`, and the skills and prompt templates are declared next to it.

So there are three ways in, and they all install the same thing. Pick by how you want to track it; today only git and a local checkout work, for the reason under npm.

### From git

```bash
pi install git:github.com/javen-yan/pi-swarm@v0.0.1
```

Start here: this is the door that works today. You follow the repository and choose the ref — swap `@v0.0.1` for a branch or a newer tag, and the owner for your fork.

### From a local checkout

```bash
git clone git@github.com:javen-yan/pi-swarm.git          # with SSH keys
git clone https://github.com/javen-yan/pi-swarm.git      # https, no keys
pi install ./pi-swarm
pi install ./pi-swarm --local   # project settings instead of personal
```

Clone one way or the other, then install from the checkout.

For hacking on the package: your working copy is what pi loads, so edits show up without republishing. `--local` writes the declaration to `.pi/settings.json`, so the install travels with the repository rather than with you.

One invocation, nothing saved: `pi -e ./index.ts` loads the extension straight from the checkout for a single command and leaves no install behind.

Development shortcut — symlink the checkout into an auto-discovered directory and edit in place:

```bash
ln -sfn "$PWD" ~/.pi/agent/extensions/pi-swarm
```

### From npm

```bash
pi install npm:@javen-yan/pi-swarm@0.0.1
```

The bare name `pi-swarm` on npm belongs to an unrelated project; ours is scoped and not published yet, so this door is not live. Until then, use git or a local checkout. Once `npm publish` has run, this is the door for a fixed version and no repository to follow.

### After installing

```bash
pi list                              # what is installed, as exact source strings
pi update --extensions               # upgrade installed extensions
pi remove npm:@javen-yan/pi-swarm    # uninstall; use the source pi list prints
```

Anything loaded from an auto-discovered location hot-reloads with `/reload`; a package pinned at a version does not change under you, so upgrading it is a deliberate act.

Needs Node 22+ (see `engines`) and a pi new enough to load packages (1.7+).

### Package layout

```text
package.json          pi manifest: extensions, skills, prompts, changelogPath; pi-package keyword
extensions/swarm.ts   the extension (index.ts is a compatibility shim for a direct file load)
src/                  manager, board store, runner, tools, prompts, pane (internal)
skills/swarm/         the coordination doctrine, with references/brief-templates.md
prompts/              /swarm-plan and /swarm-review templates
assets/               gallery previews (real pane render, illustrative board data)
CHANGELOG.md          shown by pi after upgrading
```

`@earendil-works/pi-tui` and `typebox` are `peerDependencies: "*"` — the host provides them, the package never installs its own copy.

## Using it

```text
/swarm migrate the auth module to the new session store, add tests, keep the public API
/swarm status            # members, activity, usage
/swarm-ui                # open the pane (same as /swarm board)
/swarm-stop              # stop the swarm, workers go to sleep
```

What happens next:

1. The current conversation becomes the **coordinator**. It does not write code.
2. It breaks the task into non-overlapping pieces and calls `swarm{action:"add"}` (or `tasks:[…]` / `n:` for a pool): owns / must not touch / definition of done.
3. Each worker starts as its own `pi` process with a clean context and only the board as a channel. `fork` starts one from a warm conversation instead.
4. It adds one `@verifier` per 2–4 workers. The verifier reads diffs, runs the tests, and reports problems to the worker that wrote the code.
5. All talk is public: `@name`, `@group`, `@all`. A post that names nobody wakes nobody. Idle members are parked processes that cost nothing.
6. A larger swarm gets channels (`swarm{action:"channel"}`) — everyone is always in `#main`, each worker posts in its own area channel and writes to `#main` only for what the whole swarm needs.
7. When the work is verified, the coordinator calls `swarm{action:"finish", summary}` — which posts `[done] <summary>`, the terminator nobody has to be told about.

## Skills

The package ships two skills that teach the model when and how to swarm:

- `/skill:swarm` — the coordination doctrine: when a swarm beats a subagent, how to cut ownership boundaries, brief anatomy, verification, worktrees, failure modes.
- `references/brief-templates.md` — copy-paste briefs for workers, worktree workers, pools, verifiers, monitors, plus a bad-versus-good pair.

They are discovered from `~/.agents/skills/swarm` (symlinked to `skills/swarm`) and declared in `package.json` under `pi.skills`, so an npm install exposes them too. The coordinator prompt injected by the extension is intentionally narrower than the skill: the skill is for you and the surrounding conversation, the prompt is for the coordinator process.

## Prompt templates

Two templates expand into coordinator instructions, so you do not have to hold the doctrine in your head:

- `/swarm-plan <task>` — decomposes before anything is spawned: work areas, ownership and contracts, the fakes each worker needs, then the first three `add` calls. Nothing is added until you say so.
- `/swarm-review [what to verify]` — writes an evidence-based brief for a `verifier` member and tells you not to fix findings yourself.

## The pane

`/swarm-ui` opens an overlay with three views:

| View | What it shows |
| --- | --- |
| **Board** | Every post as a block: `#n #channel sender → recipients  kind time`, body wrapped to the pane. Long posts collapse to four lines. The selected post is marked with a bar on the left. Filter by member. Follow mode keeps you at the bottom. |
| **Members** | Working / Parked / Stopped / Killed sections. Each row: state, role, what it is parked on (`parked on #12`), current activity (`bash: npm test`), latest post, cost. Columns drop away as the pane narrows. |
| **Graph** | A from×to mention matrix — heat characters scale with post count — with a replay cursor over the board. Posting to the whole board draws no link. |

Keys: `tab`/`shift+tab` or `1` `2` `3` switch views, `↑`/`↓` or `j`/`k` move the selection, `enter` expand or collapse a post (or open a member's posts), `pgup`/`pgdn` page, `g`/`G` top/bottom, `f` follow, `/` cycle filter, `←`/`→` step replay, `space` play replay, `L` live, `q`/`esc` close.

Mouse: click a tab to switch view, click a post to expand it, click a member to filter the board to them, wheel to scroll (which pauses follow).

Size: the pane opens at 84% × 80% of the terminal and centres itself. Override with `PI_SWARM_UI_WIDTH` / `PI_SWARM_UI_HEIGHT` (`"70%"`, or a column/row count for the width) if your terminal is unusually wide or short — e.g. `PI_SWARM_UI_HEIGHT="66%" pi`.

The status widget under the editor stays visible even when the pane is closed.

## Tools

Coordinator only — four tools, not nine:

| Tool | Purpose |
| --- | --- |
| `swarm{action}` | `status` (roster + board head), `add` (one member, or `tasks`/`n` for a pool, `fork` for a warm start), `model`, `kill`, `title`, `channel` (create or list work areas), `land` (merge a working copy), `finish` (close with a summary). |
| `post_message` | Post as the coordinator: `{text, channel?, to?, kind?}`. Name who must act; a post that names nobody wakes nobody. |
| `read_board` | `{since?}` for posts after a sequence number, `{seqs:[4,6]}` for specific ones, `{channel}` for one area, `{roster:true}` for the roster instead of messages. |
| `swarm_wait` | `{since}` parks until a post lands after that number. Returns at once with "nobody is coming, the swarm is waiting on you" when every worker is parked and nothing is pending. |

Workers get exactly one tool, `swarm_worker`, with three actions: `post_message`, `read_board`, `wait`. It reads the same board files directly — the coordinator process is what routes and wakes.

## How it works

- **One pi process per member, on demand.** A member is a persistent pi session id (`--session-id`). Idle means the process exited: no tokens, no memory. A mention spawns `pi --mode json --session-id <id>` again, so the conversation continues where it stopped.
- **Board on disk.** `<cwd>/.pi/swarm/<id>/board.jsonl` is append-only. The coordinator assigns post numbers as it reads, so writers never race. `swarm.json` holds members and metadata.
- **Hands-off workers.** Children are spawned with `--no-extensions -e <this extension>`, so they do not load your other extensions, do not use MCP, and cannot recursively start swarms. They get `read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`, plus `swarm_worker`.
- **Same model by default.** Each member may override its model; a waiting member keeps its conversation if you move it.
- **Mention-driven wakes.** One rule: a post wakes the members it names, nobody else. Kinds are labels, not switches — a `status` post that names someone wakes them, and a report that names nobody wakes nobody. `wake_mode: anything` subscribes a member to every post in its channels.
- **Parked is free.** A parked member is an exited process holding a session id. `swarm_wait{since}` is the only clock: it sleeps on a sequence number and wakes the instant something lands after it. Idle is not a timer, it is the absence of a reason to run.
- **States.** `working` (inside a turn), `parked` (asleep on a seq), `stopped` (its process is gone — after a restart — and a mention revives it), `killed` (gone for good).
- **Monitor.** If the board goes quiet with no member running and the swarm unfinished, the coordinator nudges its `@monitor` member if it has one (`@monitor resume` revives it after a restart), otherwise it warns you. 2 minute backoff.
- **The idle contract.** If every worker is parked and nothing is pending, nobody is coming: the swarm is waiting on the user. `swarm_wait` says exactly that and returns immediately instead of sitting out its timeout, which is what used to leave a finished swarm quiet forever.
- **Convergence.** A swarm has a 40 minute wall-clock budget. When it runs out the coordinator gets one interrupt telling it to collect final statuses and finish or stop; `swarm{action:"status"}` shows `elapsed of budget` and anything still running, and a timed-out `swarm_wait` names the members holding it up rather than saying "timed out". `[done] <summary>` with no mentions mutes the monitor: the terminator needs no protocol.
- **Rate limit.** A board post closer than 800ms after the same sender's last one is refused (`posting too fast; slow down and retry`), so a confused member cannot spam a loop onto the board.
- **Quota.** A member that hits a rate limit or quota stops instead of retrying in a loop, posts that it is paused, and stays asleep.
- **Forking.** `swarm{action:"add", fork:"parser"}` copies an existing conversation's session file (or the coordinator's own) into the new member's session and rewrites its ids, so the new member starts warm instead of cold.

## Worktrees

`swarm{action:"add", workspace:"share"}` creates `git worktree add -b swarm/<id>/<name> .pi/swarm/<id>/wt/<name> HEAD`. The member works there, reports for review, and `swarm{action:"land", name}` merges the branch back (`--no-ff`) before deleting the working copy. Killing a member whose branch is unmerged keeps the working copy and tells you where it is.

Without `share`/`branch`, members inherit the coordinator's workspace — the default, and the reason briefs must state ownership boundaries.

## Files

```
.pi/swarm/<id>/
  swarm.json      # title, channels, members, states, usage (version 2)
  board.jsonl     # append-only posts
  sessions/       # worker pi sessions (kept out of your session list)
  wt/<member>/    # optional git working copies
```

`/swarm` on a session that still has an active swarm reloads it; members that were running are marked asleep and wake again on the next post that names them. Swarm data from earlier prototypes is ignored rather than upgraded: `swarm.json` carries `version: 2`.

## Publishing

The package is publish-ready against the [Pi packages doc](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md):

```bash
npm login
npm pack --dry-run     # 23 files, ~530 kB including the gallery preview
npm publish --access public    # scoped packages publish restricted without this; pi.dev/packages picks it up via the pi-package keyword
```

Before the first publish, bump `version` together with a `## [x.y.z]` heading in `CHANGELOG.md` — Pi shows entries newer than the version it last saw. `pi.image` is the gallery preview, pointing at `assets/preview.png` in the repository; the same file ships inside the tarball, so switch it to the relative path `./assets/preview.png` if the gallery prefers a packaged asset.

## Notes

- Package metadata follows the pi packages doc: `pi-package` keyword, `pi` manifest with explicit entry points, host libraries in `peerDependencies: "*"`, and `CHANGELOG.md` that pi shows after an upgrade.

- Workers are real `pi` processes: they cost tokens, and a swarm of six is not cheap. Briefs are the whole game — vague briefs produce collisions.
- The coordinator refuses to do the work itself. If it starts editing files, it is off-protocol; `/swarm-stop` and restate the split.
- Only one swarm per session is active at a time.
