# A loaded Mac: what to check first, process-table reads, and hooks

Unless a line has another date, the numbers are from 2026-11-10: 16 cores, 128 GB RAM, about 35 agent sessions, load
average 300 to 800 for hours. Where a line says "one observation", it is not a result.

## Start here

1. `uptime`, then `tools doctor cpu` (it still answers at a load of 200). It lists processes from 25% of a core.
2. **Count identical commands**, by hand and once: `ps -Ao command= | sort | uniq -c | sort -rn | head -20`. Forty
   copies of a small command do not show in a top-CPU list. On 2026-12-21 about 40 `tools rm drain --background`
   processes ran at once, 2 to 40 minutes old, because each `tools rm` call started one. Cause and fix:
   `patterns.md`, "A helper that every call starts".
3. Group the **runnable** processes by owner (next section).
4. What cost the most today: `tools daemon stats --since 24h` and the CPU sum per command (`profiling.md` section 5).

**A refused tool call did not run.** Each agent hook has a limit of 15 s (`src/agents/lib/hooks/install.ts`). At a load
of 85 to 118 the PreToolUse hook ran past it, and the harness refused the command ("the hook did not finish"). Send the
call again alone, run one command at a time, and start no build. The hook's largest cost is one `git status`, 124 ms of
CPU at p50 and 192 ms at p90 over 6,091 reads in 48 h (2026-12-21, `tools metrics query agent-context
hook.status.cpu_ms --since 48h --group-by mode,role --agg count,p50,p90`). So look for what fills the run queue. A
longer limit only makes every call wait longer.

## Load 500 was not CPU work

- At load 690 to 787, 312 processes were runnable. 176 of them were children of two iOS simulators' `launchd_sim`,
  both booted 30 minutes earlier and still starting services. The top-CPU list summed to about 5 of 16 cores.
- So group **runnable processes by owner** (simulator device, agent session, app). A top-CPU list does not explain a
  high load. The diagnostics skill has this view: its `scripts/choke.ts`.
- The hooks and mods were not the cause. At the peak hour (2,710 Bash calls) the Bash hooks used about 0.3 of one core.

## Reading the process table can hang for the whole machine

- `ps -Ao pid=` took 18.85 s, 7.27 s and 4.77 s within one minute at load 430 to 600, with about 2,100 processes.
  Seconds before and after, the same read took 0.05 to 0.2 s. `timeout` could not end it sooner: it waits in the
  kernel.
- Every reader waits together. Two `tools hub widget call` processes died at their 120 s limit, and a decision the
  user picked in the widget was lost.
- What was measured about the cause:
  - One `lsof -nP -Fi` pass beside `ps` did not slow it, and high load alone did not produce it (fast reads at load
    330 to 640 between the bursts).
  - All five slow reads of one 7-minute watch fell inside one run of a daemon task that walks the disk and runs two
    whole-table `lsof` passes. With the task off, the next 14 minutes had no slow read. One observation.
  - Each slow read was the first of three; the next one took 0.11 to 0.17 s, with swap almost full. A `ps` that must
    page its binary in fits the data as well as a locked process list does. Nobody sampled it (`spindump`, root).

### Rules that follow

- **Never spawn `ps`, `lsof` or `pgrep` on a timer or per event.** TypeScript: `no-process-tool-spawn`
  (`scripts/ci/lint-rules.ts`); read through `@genesiscz/utils/process/processes`. Swift: `swift-no-process-tool-spawn`
  (`scripts/ci/swift-lint-rules.ts`).
- **A reader that timed out must not retry at once.** A retry is one more reader of a table that is already slow.
  Keep the slow answer for a multiple of the time it took (the hub: ten times, at most 60 s).
- **Share one read across callers in a process**, and across processes when one already has it (the hub server).
- **Give every process-table read a timeout and a visible failure.** A probe that hangs with the table is useless
  in the one moment it is needed.
- **A periodic task needs a load guard**, not only a timeout. A task that takes 50 s on a calm machine took 10
  minutes at load 500 and hit its timeout in 3 of 7 runs, while it added readers and I/O. Skip the run above a
  load limit (`os.loadavg()[0]`) and say so in the log.
- To catch a hang with evidence: the diagnostics skill's `scripts/ps-hang-watch.ts` times three reads every few
  seconds and records process states, new processes, readers and running tasks when one is slow.

### Moving a `ps` report onto the kernel read

- Before you blame a failed libproc self-check for a `ps` you see, compare its column list with the callers'. The
  hub's eight-column `ps` was `listPsTable`, called on purpose; the fallback asks for other columns.
- `kernelProcsTable` (`src/hub/lib/procs/sources.ts`) against that `ps`, 2,103 rows, 9 fresh interleaved processes per
  arm: CPU 123 → 58 ms, wall 151 → 48 ms, start times equal in 2,093 of 2,093 rows.
- A caller that compares a row with `ps -p` later needs the start time in whole seconds; the kernel gives microseconds.
- Another user's process has no CPU, memory or arguments in a kernel read. A view that must show them needs the
  setuid `ps`.
- The read is synchronous: it holds the event loop of the server that runs it.

## A server that is silent, not slow

- On 2026-11-10 the hub server logged nothing for 222 s, and each call waited its whole limit there. The same calls
  answered in 1 to 2 s as a process.
- Now the server watches itself: a missed heartbeat of 10 s logs "hub server event loop missed its heartbeat" and saves
  `~/.genesis-tools/hub/server/last-stall.sample.txt` (`src/hub/server/stall-watch.ts`). Read that file first.
- The app sends one `{"op":"health"}` when a call has waited 5 s, and falls back to a process after 2 s without an
  answer (`ToolsServerClient.swift`, `HealthTiming`; the limits come from `scripts/benchmarks/hub/health-latency.ts`).
  Give another client of a resident server the same probe.
- A server's try and its fallback need separate limits. With one shared limit the process had 0 s left and was killed
  at its start, 41 times in five days.

## A timeout must not lose the user's input

- A timeout is not a refusal. Its handler keeps what the user typed or picked, with the reason and Try again.
- A shorter limit needs the count of the calls that it now cuts: of 624 widget calls in five days, 6 that answered
  took longer than 30 s.
- The app side (one check in flight per kind, limits on `git`): `.claude/skills/swift/references/performance.md`,
  "A loaded Mac". A `Task.detached` inside a cancelled task is not cancelled, so its store needs its own in-flight flag.

## Hooks: one process per item is the cost

15 interleaved runs, CPU p50, load 450 to 590:

| Change | Before | After |
|---|---|---|
| One `git ls-files` for all untracked directories of a checkout, not one per directory (47 directories) | 809 ms, 49 `git` | 442 ms, 3 `git` (242e1c3556) |
| No profiler import to time a 0.5 ms payload parse | 72 ms hook start | 45 ms |

- The largest hook cost left is the `git status` before and after a Bash call (the number is in "Start here"). The read
  before a read-only command already skips the untracked walk (0111ef07ba). Cheaper reads are status modes, measured in
  shadow beside Git: `.claude/rules/hook-status-modes.md`.
- `~/.genesis-tools/agents/hooks-dist` is a symlink to the main checkout, so a hook fix is live in every session at
  once. A mod loads at session start, so a mod fix reaches only new sessions.

## Traps met while measuring under load

- A single run proves nothing here. A test that spawns the CLI fails at bun's 5 s limit under load and passes with
  `--timeout 120000`; call it broken only after that.
- `expect(promise).rejects` on a promise that never settles makes Bun spin at 100% CPU. Two such test processes ran
  for 2 and 7 minutes.
- macOS `cmp -n <bytes>` exits 1 with "EOF" when one file is shorter. Compare a byte range with a hash.
- `ditto --hfsCompression` on the same volume makes an APFS clone and compresses nothing (`--noclone` compresses),
  and it stores a file above 512 MiB plain without an error.
- The daemon runs a newly registered task at once, not at its first scheduled time.
- Rejected: one shared read of the tmux and cmux locations for 3 s. Only 226 of a day's 1,041 reads were in resident
  servers, so 3 s of staleness bought 5% fewer reads.
