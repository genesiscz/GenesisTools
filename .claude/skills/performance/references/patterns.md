# Patterns that paid off

Each pattern is one measured change in this repository. The commit has the numbers, the ledger
(`.claude/docs/performance.md` in the main checkout) has the method. Look here before you design a fix: most new
slowness is one of these shapes again.

## Disk writes

- A poll that finds nothing new writes nothing. The hub dirtied 2.1 GB in 4.5 hours through unchanged folds, a SQLite sort spill and full snapshot rewrites (7365ac90f0). Compare identities before saving and write full snapshots only after full loads. Check bytes per poll and the `.diag` disk-writes stacks; an identical second read writes 0 bytes.
- **A log line per item in a loop is a disk write per item.** On 2026-12-21 one debug line per checkout was written 7.7
  million times, 2 GB of a 3 GB day log. Log one line with the count per pass, and each item once per process. To find
  such a line, count the messages (`profiling.md` section 5).

## Growing files: bound the reader and the writer

- **Read an append-only file from its end.** The cmux surface journal (6.9 MB, 19,344 lines) was parsed whole by
  every reader. `readLinesBackwardSync` reads from the end and stops after 64 lines older than the readers' window
  (7 days plus an hour): 9.7 to 4.2 ms, the same 139 sessions (4d0f2cc3c4). Stop early only after you proved the
  file is time ordered (0 of 19,344 lines were out of order). Do not compact or delete history to get there: the
  compaction was undone because the user wants the journal whole (ledger 2026-10-15 18:10).
- **Write less.** A hook wrote a journal line per prompt: 19,203 lines in a week, and each line cost a cmux identify
  call. It now writes only when the tab changed or 30 minutes passed (77a0e0077c).
- **A whole parse has no upper bound.** A 2.2 GB transcript took 160 s and 11.8 GB, and a killed caller kept nothing. The
  turn index now builds in 32 MB pages, saves each page and stops at 512 MB or 1.5 s per call, and a reader without a
  ready index takes a window from the end (75c1ec8ca8, 2c7ae89682). Give each reader of user data a byte limit and test
  it on the largest real file.
- A filter that runs before the parse can change the answer. Rejected: dropping journal lines of closed surfaces
  before the parse, because the newest line on a closed tab must hide an older line on a live one.

## Pay a fixed cost once, not once per item

- **One read snapshot for many keys.** Warm widget cards for 16 sessions ran one `queryEntriesSnapshot` each, and
  each re-ran the answer-log catch-up (5.5 ms, 98 of 206 ms). `queryEntriesOfSessionsSnapshot` reads all of them in
  one snapshot with one catch-up: 183.2 to 95.7 ms of CPU (560e93b270, ledger 2026-10-24 18:20).
- **One folder read for many ids.** The stuck check resolved each watched session by its own walk; one read of the
  session folders for all 15 ids: 234 to 31 ms of CPU (dbb74251ed).
- Look for the shape: a loop over N items where each call opens, reads or catches up the same thing.

- **Filter by the cheap property, hash only the matches.** Pairing moved files by content: `git cat-file
  --batch-check` gives every deleted blob's size, `lstat` gives every untracked file's size, and only files whose size
  matches a deleted blob are hashed (`hash-object --stdin-paths`). 46 ms on the vault's 650 deletions and 5,000
  untracked files, against 3.9 s for git's own rename detection; hashes cached by file identity (GenesisKit
  `GitWorktreeRenames`, TS `src/utils/git/worktree-renames.ts`).
- **Many literal needles, one pattern.** `git grep` with 813 needles folded into one prefix tree: 16.6 to 2.7 s of CPU
  (657101b11c).
- **A command loads only its own tree.** `runTool` takes a registrar table and registers what argv names: `hub pr` 1,445
  to 1,035 modules (359cce7485). Rank imports with `scripts/benchmarks/startup/import-cost.ts`, then prove the change
  with `cli-startup.ts`: one lazy import that looked good saved nothing.
- **Two languages, one rule, one fixture.** The Swift and TypeScript twins of a rule read the same case file
  (`GenesisKitFixtures/Git/contract-worktree-renames.json`), so the rule cannot drift between the app and the CLI.

## Ask the cheapest source

- **Liveness by signal 0, with identity validation.** Checking the `~/.claude/sessions` registry plus
  `process.kill(pid, 0)` costs 0.4 ms against 213 ms with `ps` (c8e1bc25f6), but proves only that the PID exists.
  Before reporting the recorded session alive, validate that the process still matches it with `classifyPid()` or
  the recorded process start time. A stale registry and a reused PID must not revive an old session; an unreadable
  identity is unknown. A `ps`, `lsof` or `pgrep` spawn is a lint error anyway (`no-process-tool-spawn`).
- **git status single-threaded in a hook.** The diff hook's `git status` costs 220 ms of CPU single-threaded against
  417 ms with its default threads, for the same output (c468a81cd3). Threads that each stat the tree can cost more
  CPU than they save in wall time.

## A fallback nobody sees

The Meetings window reads through a resident service on a socket and falls back to one `tools meetings` process per
read when the service does not answer. In a sandbox home the socket path was too long for a Swift client, so every
read took the process path (about 250 ms of runtime start per call, the figure of the swift skill's fix table), two
reads that exist only on the service returned nothing, and the window started the service again every 30 to 60 s for
as long as it was open (the live check of 2026-11-10; nothing was measured beyond the log lines). No test and no
picture said "slow path".

- A fallback logs once with its reason and shows in the surface that uses it. A reader of a benchmark or a live
  check asserts first which path served the call.
- Classify the failure before retrying. "Not up yet" earns a start and a retry. A failure that cannot heal by
  itself (a path too long, a protocol mismatch, a missing binary) earns one clear message and no timer.
- A start that costs a process is throttled, and its throttle state is visible (`failedStarts` in the perf log).

## Schedulers, ticks and daemons

- **Overlap independent legs.** The session-rows walk runs beside the usage poll, so a tick lasts as long as the
  slower of the two, not their sum (69dc2ee44a). Spends that arrive together share one ledger lock instead of
  queueing (2ddf62a1e4).
- **A tick reads facts only for what is due.** The hub notify tick reads git facts only for repos whose cadence has
  come, and runs the rules only on ticks that polled (e33c1b788e). Each repo has its own backoff and deadline, so a
  hung repo never holds back the others (65f11d1fc1).
- **Never do cleanup on the scheduler's path.** A retention prune on a slow disk froze the daemon's scheduler for up
  to 82 s; it is now asynchronous and detached (51113cf8f6). Bound walks of an open window: the stats timeline reads
  at most its last 400 buckets (f3bbe4efbf).
- **Process priority is a performance setting, so A/B it.** Low priority made the whole daemon slow under load; it
  runs at Standard process type, and only the clones scan and cache prune run low (191f7aae16). The clones
  reconcile benchmark measures both QoS levels (6018c717d3).

## Child processes and hooks

- Bound writes to a peer that stops reading and keep deadlines independent of the blocked write. The server closes a connection above an 8 MB outbox, and progress renews the call deadline. Test a peer that accepts but never reads and verify bounded failure and flat memory.
- Count command launches before optimizing them. Keep `--version` and `--help` independent of account and config loading, and reuse a clean version answer only while the binary identity is unchanged.

- **An abandoned Bun child needs its pipes and timer unref'd too.** A build waited 20 s for a child it no longer
  needed. Unref'ing the child alone: 4 s; also its stdout pipe and the deadline timer: 0.03 s (details in the
  swift skill's gotchas.md).
- **Keep git hooks cheap and bounded.** Bun's `$` shell hung the pre-push hook; the guard now lists files with a
  plain spawn, and every pre-push guard has a deadline (ad23abfe41). The post-checkout hook started a whole `tools`
  run on every rebase in a linked worktree; it now acts only when `git worktree add` creates one (5e121bd229).
  `./tools` never runs `bun install` by itself in a linked worktree (4b8196febd): a fresh install's native binaries
  wait for macOS's first-run check.
- **A watcher's backend probe can leak.** `@parcel/watcher` ran a watchman probe that left a zombie `sh` and a
  descriptor on every subscribe when watchman was missing; the watcher now names its native backend (d846dd0232).

## A helper that every call starts

- **Take the claim before the start, not inside the helper.** Each `tools rm` call started a detached `tools rm drain
  --background`. The helper ends when another drainer runs, but it learns that only after the launcher and the Bun start,
  so on a loaded Mac about 40 of them waited at once and added to the load (2026-12-21). The caller takes the claim
  first (`claimPidFile` in `src/utils/process/pidfile.ts`: atomic, and a claim whose process is gone is taken over) and
  starts the helper only when it got it. Model: the hub face's `<socket>.starting` claim (07d27b4e5e). Test: N calls at
  once start one helper, and work that arrives while it ends is still done.
- **Identical calls of many processes share one run.** `singleFlight({ key, run, ttlMs })`
  (`src/utils/storage/single-flight.ts`), written after 16 sessions ran the same `gh pr view` 644 times. The diff hooks
  share "which sessions are at work" for 2 s (5532ca9dca).

## When the new code is slower on purpose

Accept extra cost when it buys a feature, and say so in the ledger with the number (2026-10-14 23:02: `codex who`
+47 ms for a new column). A "regression" that nobody wrote down is the one that gets reverted.
