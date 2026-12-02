---
description: Plan a swarm decomposition before spawning anyone
argument-hint: "<task>"
---
Plan a swarm for this task. Do not add members yet.

Task: ${1:-the task in this conversation}

Answer in four short sections:

**Work areas** — two to five chunks that code mostly separate files. If two chunks would edit the
same file most of the time, merge them or put them in one channel.

**Ownership** — for each chunk: the files it owns, and one sentence of contract (what it exports,
what it must not touch).

**Fakes** — what each chunk needs from the others before those exist. A worker must be able to finish
without waiting for the others.

**First three moves** — the exact `swarm { action: "add" }` calls, in order, with one-sentence briefs
and the channel each worker belongs to.

When you are done, ask: is a verifier needed, and on what specific evidence (a command, a diff, a
screenshot)? Only then start adding members.
