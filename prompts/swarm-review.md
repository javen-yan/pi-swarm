---
description: Verify a change with a swarm verifier instead of yourself
argument-hint: "[what to verify]"
---
Set up verification for: ${1:-the change made in this conversation}

Use a verifier member, not yourself. Write its brief around evidence, not sentiment:

1. **What must be true** — the concrete claims to check (a file exists, a command exits 0, a number
   matches, a page renders).
2. **How to check it** — the exact commands or files, and the failure output that would falsify each
   claim. Run them, do not read the code and nod.
3. **What counts as done** — a list where every line is `claim → pass/fail → evidence`.

Add it with `swarm { action: "add", role: "verifier" }`, give it the `#verify` channel, and tell it to
report findings to `@coordinator` with `post_message`. If it reports a failure, do not fix it yourself:
post the failure to the owning worker with `post_message` and let it fix its own files.
