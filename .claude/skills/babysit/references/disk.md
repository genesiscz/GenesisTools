# Disk: watch it, reclaim /tmp yourself

Open this file when the disk alarm fires, or when free disk is low.

A night of worktrees, Swift builds and test runs fills a disk. `df-watch.ts --below-gb 5` runs from the start of
every run (SKILL.md step 0a). When it fires, or whenever free disk is low, reclaim at once with the steps below. Do not wait
for the user and do not ask: Martin gave the standing permission on 2026-10-18 (an agent may reclaim its own
session scratch and its own build output, and `tmp-reclaim.ts` is the sanctioned way to delete in /tmp, not `rm`).
On 2026-10-18 the disk sat full three times while the lead waited for him, and the lead's own session folder held
14 GB, most of it SwiftPM scratch builds.

1. `bun .claude/skills/babysit/scripts/tmp-reclaim.ts --run <dir>` (dry run): lists the candidates in /tmp, $TMPDIR and
   each `/tmp/cc/<project>/<session>` folder, writes a plan file, deletes nothing. It skips live sessions (a Claude
   session whose process still runs, by Claude Code's `~/.claude/sessions` registry; a Codex or Grok transcript
   changed in the last 12 h; the run folder; `--protect`), system and daemon entries, anything holding a
   socket, a FIFO or a `.git` (except SwiftPM's own dependency clones, `checkouts/<package>/.git`, in a dead
   session's folder), open files (it stops if lsof gives no listing), anything changed in the last 6 h,
   symlinks, other users' and other devices' entries.
2. Read the list. Then `--apply --plan <file>` within 30 minutes: only the planned entries, each re-checked (same
   inode, still old, still closed), moved into a scratch folder `.tmp-reclaim-<pid>-XXXXXX` in the same root and
   deleted there. An apply that is killed first leaves that folder behind; the next dry run lists it once its pid is
   gone (an `--own-session` apply leaves it in the session folder, so the next `--own-session` dry run lists it). A
   session folder keeps its `cc/<project>/<session>` place in it, so its SwiftPM clones still count, and the apply
   that removes a left-behind folder deletes it where it is. The apply also deletes the plan it ran and every expired
   plan in `/tmp/cc`. The result is a `note` in the run ledger.

Limits you must know:

- The plain dry run never picks a LIVE session's folder, and that includes your own. For your own session run a
  second dry run with `--own-session <your session uuid>` (then `--apply --plan <file>` as above): it lists BUILD
  OUTPUT only inside `/tmp/cc/<project>/<that session>/`, even though the session is live. That is SwiftPM triple
  folders (`arm64-apple-macosx`, `x86_64-apple-macosx`), SwiftPM scratch folders that hold only SwiftPM's own
  entries, and Swift or clang module caches (only `.pcm`, `.swiftmodule` and their stamp files). It never lists
  notes, logs, reply files, patches, briefs, `node_modules` or `removals/`, and it keeps the other guards (no open
  file, socket, FIFO or `.git` inside; not changed in the last `--min-age-minutes`, default 10; the same inode and
  the same build-output class again at apply). Measured 2026-10-18 on this run's lead session: 38 candidates,
  10.55 GB. Worker and scratch worktrees still go through SKILL.md step 8's release.
- Never delete a worktree this way (it refuses `.git` anyway): worktrees go through step 8's release.
- Machine caches outside /tmp (uv, SwiftPM, a repo's `.build`) are a separate, user-approved decision, not this
  script's.
- 🛑 Never copy a SwiftPM `.build/` folder for a bench or an A/B: build and measure in the checkout's real `.build`,
  and for a before and after use two worktrees that already exist (Martin, 2026-10-07; four copies cost 3.5 GB on a
  full disk, 2026-10-06, when the session folder had grown to 3.8 GB).
- Check `du -sh /tmp/cc/<project>/<session>` before the final report.
