---
status: Accepted
date: 2027-01-02 23:15
---

# The pool reaches running sessions and running builds from outside

The user wants the switch of the pool to work at once, also for agents that run already and for a build in the middle.
The block in the shell files does neither: Claude Code sets the PATH of each command from a snapshot of its own start.

## Decision

1. The start hook writes the folder of the shims into the variable file that Claude Code offers (`CLAUDE_ENV_FILE`).
2. In a session that runs already, the hook before a command puts one line in front of it. Only when the session asks
   for no permission: Claude Code checks its rules against the changed command.
3. A build that started while nobody was there is held in the background class of macOS when the person returns, by one
   small process that ends with the last such build, and let go again. Tests are never held.

## Rejected

- **Write the block into the live snapshots of Claude Code.** It would reach every session. But Claude Code protects
  that folder, because it runs these files before each command, and no tool of ours goes around that.
- **`renice`.** Only root can take a nice value back.
- **The latency and throughput tiers of `taskpolicy`.** No effect on a full Mac (two runs of 4 s each).

## Consequences

- A session with permission questions meets the pool only after its next start or compaction.
- A process that a held build started keeps the background class until it ends, because macOS lets nobody else lift an
  inherited class.
