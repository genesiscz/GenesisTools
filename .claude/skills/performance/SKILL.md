---
name: performance
description: Find what is slow in GenesisTools' Bun/TypeScript code, prove it with numbers and make it faster. Use it when a command, daemon tick, hub server door, agent hook, git hook or test run is slow, freezes, times out or eats CPU, memory or disk ("why does it take so long", "what is burning my CPU", "make it faster", "the Mac is loaded"), before you add a cache, bun:ffi code, a benchmark, or a ps or lsof spawn, when a log, journal or database grows, when CI is red, slow or hangs, when type-checking needs gigabytes, and before you write a performance number into a commit, note or ledger. For SwiftUI and AppKit use the swift skill; this one covers the Bun side it calls.
---

# Performance work in GenesisTools (Bun / TypeScript)

Most slowness here is not a slow algorithm. It is work repeated because nothing remembered the last answer
(re-reading and re-parsing files that did not change), work done on the wrong layer (a process per call, a stream
per file, comment-json for plain JSON), or async overhead around tiny system calls. The fixes that paid off on
2026-10-12 were all found by measuring first, and two plausible ideas (`statFiles`, an FFI `stat`) were slower when
measured. So the rule of this skill is simple: no change, and no claim, without a number from the real thing.

## The workflow

1. **Find where the time goes before choosing a fix.** Run `tools ts profile <entry or tool> -- <args>` (a
   pprof-style CPU profile of any entry point, no timers added) and read the repository call tree. Add `--threads`
   when CPU (all threads) is much larger than the sampled JS time: then the cost is on Bun's pool threads (file
   opens, async fs). Details and caveats: `references/profiling.md`.
2. **Record a baseline before editing.** Put a benchmark under `scripts/benchmarks/<area>/`, run it with
   `--baseline`, and commit the baseline file. A number taken after the change has nothing to be compared with.
   Harness and method: `references/measuring.md`.
3. **Change one thing, then A/B it.** Fresh processes, interleaved arms, medians of at least 5 to 9 samples, CPU
   time as the metric, the load average written down, and a check value that must agree between the arms (same
   rows, same line count). If the arms share an on-disk cache, use blocks (BBBB AAAA ...) and drop the first run
   of each block. A single run is an observation, never a result.
4. **Prove the test catches the problem.** A new test must fail on the old code (negative control) and pass on
   the new code. Run the full suite (`bun run test`) when a change reaches shared code such as `SafeJSON`.
5. **Ledger it.** Append the before value, after value, cause, commit and command to
   `.claude/docs/performance.md` in the main checkout. Put the numbers in the commit subject. Format:
   `references/ledger.md`.

## Rules that are not negotiable

- **Never show staler data.** A cache may skip work only for input that provably did not change. Re-read each
  file's identity (inode, size, mtime, ctime) on every use and cache only the expensive result derived from it.
  Do not cache an mtime in place of checking it, and do not "skip the rebuild when nothing changed" unless every
  input is covered. Time-derived fields (a cache countdown) are computed at serve time. More live is the goal.
  `references/caching-and-freshness.md`.
- **The hub server and GenesisTools.app are optional.** Every caller must still answer with its own work when no
  server answers. A speed-up must not create a dependency on either.
- **CPU time is the metric, wall time is context.** This Mac often runs at a load average of 20 to 40, which moves
  wall time a lot and CPU time little. Note `uptime` before and after a run.
- **Measure the real input.** Use the real session trees and transcripts (read-only), not a synthetic folder of
  ten files. Write the sizes into the result (files, lines, MB).
- **Bun 1.3.13 is still supported; CI runs the version that `.github/workflows/ci.yml` names (1.4.4 on 2026-12-21).**
  A Bun 1.4-only API (for example `Bun.JSONL`) may appear in a benchmark arm, never in shipped code. Name the Bun
  version in every result (`bun --version`): versions disagree often enough to flip a verdict (the zstd frame walker wins only on 1.4.x, 2ff160f251; 1.4.2 loses a
  `spawnSync` child's exit under `bun test --parallel`, c3ed8e3803).
- **Diagnostics never mutate** (repository rule). A benchmark reads live data; it never rewrites it.
- **No new `ps`, `lsof` or `pgrep` spawn.** Ask `@genesiscz/utils/process/processes` (or `process/sockets`,
  `process/cwd`); the lint rule `no-process-tool-spawn` fails a new spawn, and the platform fallback is the layer's
  decision, never the caller's. Skip a row you cannot read, and never treat a failed read as "gone". An exception
  carries `// lint-rules-ignore: <why>`. `references/ffi-and-native.md` sections 3b and 3c.
- **A test never makes an executable per run.** Executing a file that a test just made, then renaming or deleting
  it, crashed syspolicyd and froze the Mac on 2026-10-14. Use `persistentFixture`. `references/tests-and-ci.md`.

## Which tool answers which question

- "Which function is slow?" → `tools ts profile` (`references/profiling.md`).
- "Which thread, or which system call?" → `tools ts profile --threads`, or `/usr/bin/sample <pid> <secs> 1 -mayDie`.
- "How long does each phase take in production?" → the repository profiler: `PROFILE=<scope>` per run, lines in
  `~/.genesis-tools/logs/<date>-profiling.log` (the usage daemon logs `tick.*` CPU there on every tick). Only today
  and yesterday stay plain; an older day is `<date>-profiling.log.zst`: `tools genesis-tools logs profile --since
  <when>`, `tools compress cat <plain name>`, or `rg -z`.
- "Is A faster than B?" → a benchmark pair under `scripts/benchmarks/`, A/B in fresh processes.
- "What is burning CPU right now?" → `tools doctor cpu`. It lists processes from 25% of a core, so many small copies of
  one command stay hidden: count them (`references/loaded-machine.md`, "Start here").
- "The Mac is loaded", "a hook did not finish", "my command was refused" → `references/loaded-machine.md`.
- "What cost the most today?" → `tools daemon stats --since 24h` (daemon tasks: RUNS times CPU P50) and the CPU sum per
  command in `references/profiling.md` section 5.
- "Does it write too much?" Check bytes written per poll and the macOS `.diag` disk-writes report.
- "What reads, writes or computes on this Mac now, short processes too?" → `bun scripts/benchmarks/io/watch.ts --seconds
  60 --by read` (`--by` also takes `written`, `cpu` and `memory`). A load average and `top` show neither a 2 s process
  nor a disk read. The ranking is sampled every 200 ms (`--every`): a shorter process can be missed, the last interval of
  a process is not counted, and only the processes of your own user are read.
- "What starts all the time, and what does one start cost?" → `bun scripts/benchmarks/io/pollers.ts` ranks the starts from
  the logs; `bun scripts/benchmarks/io/polled.ts` runs each polled command first, again, after a touch and after one new
  line, and a command that costs the same each time remembers nothing (`scripts/benchmarks/README.md`).
- "Who calls this, and how often?" Count launches in the logs first. A poller caused 680 Bun launches in 12
  hours (ba49370d09). A helper that every call starts takes its claim before the start (`references/patterns.md`).
- "Would FFI or C help?" → `references/ffi-and-native.md` first. FFI wins when one call replaces many JS calls or
  syscalls (a bulk directory read, a field pick over many lines). It does not win for one thin syscall, or for
  anything that must hand full JS objects back.
- "Is JSON parsing the cost?" → `references/json.md`.
- "How do I walk or read files cheaply?" → `references/filesystem.md`.
- "Which call sites still spawn, and at what cost?" → `bun scripts/benchmarks/process/call-sites-bench.ts --runs 3
  --compare` (cold and warm CPU per site, spawned children included).
- "Did CI really pass, and why is it red?" → `references/tests-and-ci.md` (a green job can carry failing tests).
- "Why does type-checking need gigabytes, and which code makes the checker work?" → `tools ts program cost|files|own|closure|trace`,
  `references/typecheck.md` (the shapes that cost 175k instantiations per file, and the traps of a smaller program).
- "Is this process alive?" → the registry or pid file plus signal 0, then validate the recorded process identity
  (`classifyPid()` or a recorded start time) before calling the session alive. A reused PID is not the old session
  (`references/patterns.md`).
- "A file, journal or database grows and every read gets slower", "a tick or the scheduler freezes", "a hook hangs",
  "a command waits for a child it abandoned" → `references/patterns.md`. A growing file always has two fixes, and an
  answer names both: the reader reads from the end and stops early (after proving the file is time ordered), and the
  writer writes less. Never compact or delete the history to get speed.
- "Which benchmark already covers this area?" → `scripts/benchmarks/README.md`, then `ls scripts/benchmarks`: one folder
  per area (`startup/` for CLI start and import cost, `hooks/`, `hub/`, `polls/`, `process/`, `agent-sessions/`, ...).
- "The native app hangs", "a SwiftUI view, a drag or a release is slow" → the swift skill, then
  `references/native-ui.md` for the instruments this skill adds (CPU per event, `xctrace` from a script, whose stack).

## Measured facts to start from (2026-10-12 to 2026-10-14, this Mac)

- Bun process start plus imports dominate a small CLI call: about 86 ms of wall time for any tool, and 149 ms of
  CPU of imports for `ai usage sessions`.
- One `stat` costs about 2.5 µs of CPU. `statSync` of 3,840 files: 10 ms. `fs/promises` `stat` of the same: 38 ms.
- Synchronous small reads equal pure FFI: first 64 KB of 623 files, `readSync` 23 ms, FFI `pread` 23 ms. Async
  reads cost 2 to 5 times more (Bun's thread pool), a stream's first chunk 4 times more.
- `fastWalk` (bun:ffi `getattrlistbulk`): all 13,870 Claude transcripts with mtime and size in 148 to 169 ms,
  against 468 to 485 ms for `readdir` plus `lstat`.
- `JSON.parse` of 137 MB of transcript lines: 112 ms. comment-json (the old `SafeJSON.parse` default): 1,026 to
  1,261 ms. `SafeJSON.parse` now tries `JSON.parse` first.
- The usage daemon's own row build: 1,180 ms before the identity cache, 423 ms after.
- 62 `ps`, `lsof` and `pgrep` call sites (2026-10-14, #516): total cold CPU 3,446 → 1,467 ms; the `lsof` sites
  fell 90 to 99% (bundle pruning 371 → 29 ms, `tools port <port>` 245 → 12 ms).

Every number above has its method and commit in `references/` and in the ledger.

## References (open only the one the question needs)

- `references/patterns.md`: the shapes that paid off, one measured change each. Read it before you design a fix.
- `references/profiling.md`: `tools ts profile`, `bun --cpu-prof`, `sample`, the repository profiler, and the traps of each.
- `references/measuring.md`: the benchmark harness, A/B orders, an old commit as an arm, controls, how to report a result.
- `references/loaded-machine.md`: what to check first on a loaded Mac, refused hooks, a `ps` that hangs, a silent hub server.
- `references/caching-and-freshness.md`: the never-staler rule, `FileIdentityCache`, the session rows cache, the hub server.
- `references/filesystem.md`: `fastWalk`, `readFirstLines` / `readLastLines`, sync against async, stat, APFS, `git status`.
- `references/ffi-and-native.md`: `bun:ffi` rules, `libSystem`, process data from the kernel, `defineNativeLibrary`.
- `references/json.md`: what `JSON.parse` costs, `SafeJSON`, `Bun.JSONL`, simdjson through FFI.
- `references/compression.md`: zstd levels, the Bun 1.3.13 first-frame trap, reading compressed data within the 30% budget.
- `references/typecheck.md`: `tools ts program`, and the code shapes that multiply checker work.
- `references/tests-and-ci.md`: a Linux check without CI, a green job with failing tests, the time per test.
- `references/native-ui.md`: CPU per input event, the SwiftUI instrument from a script, a drag and its release.
- `references/ledger.md`: where a result goes, and the entry format.
