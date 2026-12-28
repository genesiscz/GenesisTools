# Measuring: benchmarks and A/B

Contents: 1. what to measure · 2. the harness · 3. a benchmark pair · 4. A/B against an older commit ·
5. ordering · 6. controls · 7. reporting · 8. shell traps · 9. stand-in arms.

## 1. What to measure

- **CPU time** of the process: `process.cpuUsage()` deltas inside a child, or `Number(proc.resourceUsage().cpuTime.total)`
  (user + system, µs) of a spawned child. The raw value is a BigInt, and arithmetic with a number throws. CPU barely moves with the load average; wall time moves a lot.
- **Cold and warm** in the same fresh process: the first pass is what a CLI call pays (JIT warm-up, empty
  in-memory caches), the second what a resident server pays. Report both.
- **Wall time** as context, especially for things a user waits on.
- **A check value** per arm (rows, lines parsed, files found, a byte total). Arms that do different work are not
  comparable; a check that disagrees is a bug in an arm, not a speed difference. Live data can move a check by a
  few lines between samples (transcripts grow); say so when it happens.
- **The input size** (files, lines, MB) and `uptime` before and after.

## Memory

- Measure current physical footprint with `physFootprintBytes()` in `src/utils/process/footprint.ts`. Peak `maxRSS` reported 1.3 to 1.7 GB when footprint was 550 to 650 MB (950d78c91a). Log footprint, RSS, peak and heap separately every 10 minutes, and check that footprint falls after a cache drop while the peak remains.

## 2. The harness

- `src/benchmark/lib`: `recordBaseline`, `readBaseline`, `compareToBaseline` (tolerance, `lowerIsBetter`, absolute
  `floor` per metric), `formatComparison`, `sampleProcess` / `sampleSelf`, `withSpawnCounter`, `withFsCounter`,
  `monitorLoopStalls`.
- `scripts/benchmarks/fs/shared.ts`: `parseBenchArgs` (`--baseline`, `--compare`, `--runs`, `--warmup`),
  `finishBench`, `median`, `summarize`.
- Baselines live in `scripts/benchmarks/baselines/<name>.json` and are committed. A bench with `--record-run "<the change>"`
  appends its run to the baseline's history (`widget/`, `agent-sessions/prefix-mark.ts`; `baselines/README.md`).
- `docs/benchmarks-cpu.md` describes the CPU harness; `docs/benchmarks-du.md` has its own rules for `tools du`.

## 3. A benchmark pair (the pattern used everywhere on 2026-10-12)

- `<area>/<thing>-child.ts`: does ONE arm in a fresh process, a cold pass then a warm pass, prints one JSON line
  `{ coldCpuMs, warmCpuMs, check, ... }`.
- `<area>/<thing>.ts` (the parent): for each run, spawns the child once per arm (interleaved), collects metrics
  `<arm>.cold.cpuMs`, `<arm>.warm.cpuMs`, `<arm>.check`, and calls `finishBench`.
- Keep the arm list in a third file (`arms.ts`, `walk-trees.ts`). Importing it from the child file would RUN the
  child (top-level await code), which bit twice.
- Examples: `scripts/benchmarks/fs/walk-primitives.ts` + `walk-child.ts`, `fs/read-primitives.ts` +
  `read-child.ts`, `json/parse-arms.ts` + `parse-child.ts`, `agent-sessions/session-listing.ts`.

## 4. A/B against an older commit

When the "before" is code, not an arm, run both commits side by side:

```bash
git worktree add --detach /tmp/cc/<project>/<session>/worktrees/before <old-sha>
ln -s <main checkout>/node_modules /tmp/cc/<project>/<session>/worktrees/before/node_modules
```

Spawn the same command in both checkouts from one driver script, interleaved, and compare medians. When done,
check `git -C <path> status --short` and `git worktree remove <path>`. Note: `bun run` of a script inside a
worktree resolves `@app/*` and `@genesiscz/*` through that worktree's tsconfig, so each arm runs its own code.

## 5. Ordering

- **Interleave** (ABABAB...) so load spikes hit both arms.
- **Balanced orders** such as AABBAB or BAABBA when you worry about drift over the run.
- **Blocks** when the arms share state on disk (for example the same cache file with different versions): run
  BBBB AAAA BBBB AAAA and drop the first sample of each block, which is the one that rebuilds the shared state.
  Plain interleaving would make every sample cold for both arms.
- **Medians**, of at least 5 samples per arm, 7 to 9 for small differences. Print every sample too: a bimodal
  arm is a finding.

Example of why it matters: `statFiles` (bulk-read the folders of known paths) first looked slower, then the user
asked whether it was a flake. Retested with a fix (one reused buffer) in the order AABBCCCCBBAAABCCBA, 6 fresh
processes per arm: `statSync` 10.1 ms, bulk read for folders with 4 or more asked files 17.2 ms, for every folder
50.6 ms. Not a flake; the revert stood.

**Shared state can hide the whole effect.** The tail cache limit fix (2,000 → 20,000 entries) first measured 854
against 853 ms: the new arm filled the shared cache file, and the old arm then loaded all of it and never missed. With
each arm's own copy of the cache file swapped into place before its run (`copyFileSync` in, run, copy back), the same
change measured 1,832 against 911 ms. Before an A/B, list every file both arms read AND write, and give each arm its
own copy when the change alters what is written there. Restore the live file afterwards.

**Test the shape the user runs, not only the one you optimised.** The 24-hour listing (630 rows) was measured all day;
the bare `ai usage sessions --json --fresh` (all 2,404 transcripts) was not, and it was the one that thrashed.

## 6. Controls

- **Negative control for a test:** run the new test against the old code (copy the file aside, `git show
  HEAD:<path> > <path>`, run, copy back) and confirm it FAILS. A test that passes on both proves nothing.
- **Positive control for an absence claim:** before "nothing found", show that the same command finds a known item.
- **Equivalence on real data:** before flipping a shared function (SafeJSON), compare old and new on real inputs
  (400 JSON files under `~/.genesis-tools` and `~/.claude`: equal values) and run the full suite
  (`bun run test`: 18,172 pass).

## 7. Reporting

State: the metric (CPU ms), the statistic (median of N), the order, the load average, the input size, the check,
both values, and the commit. Example: "cold row build 1,180 → 423 ms of CPU, median of 9 fresh processes per arm,
BAABBA blocks of 4, load 37, 630 rows in both arms, <sha before> → <sha after>." Then the cause in one sentence.
- A change that lets some runs skip the work moves the median and not the tail: report p50 with p90 and max, and
  say what a run does when it skips (2026-10-29: a bucketed layout "halved" a drag's p50 while p90 stood still and
  the UI jumped).
- Name the load average with every wall-time figure; a main-thread busy figure at a load of 36 is not comparable
  with one at 6.

## 8. Shell traps that make a run measure nothing (2026-10-13 17:22)

- **zsh does not split an unquoted variable** (unless the shell sets `shwordsplit`). `T="a.test.ts b.test.ts"; bun run test $T` hands the wrapper one
  filter, bun answers "The following filters did not match any test files", and the run "fails" or, worse, passes
  with nothing run. Pass paths as separate words (an array, or the paths themselves). Read the test count, never
  only the exit code.
- **A pipe hides the usage text of a wrong command.** `git status --no-optional-locks | wc -l` counted the 25 lines
  of git's usage message. Look at the output once before you count it.
- **Count the real input.** A vault "with 25 changes" (`git status`, folded) was 3,416 entries with `-uall`, which
  is what the code under test reads.

## 9. A stand-in arm must load what the real arm loads (2026-10-14 22:43)

The call-site benchmark (`scripts/benchmarks/process/call-sites-bench.ts`) first measured ten sites unfairly. Their
"before" was a stand-in that ran the spawn alone, while the "after" called the real function, which also imported
the site's module (about 20 ms, the same before and after). The fix: the cold run starts with the site's module
already loaded, and the baseline was recorded again at the old commit with that child. The total "before"
fell from 4,693 to 3,446 ms of CPU, so the first comparison had charged the migration for module loads. When one
arm is a stand-in, give it every import the real arm pays, or preload them in both.
