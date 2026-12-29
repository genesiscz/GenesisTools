---
paths:
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "scripts/test*.ts"
---

# Tests

Loaded by Claude Code when you read, write or edit a test file. Read it yourself before you add a test file or run a large suite.

## Running Tests

**Use `bun run test` (or `bun scripts/test.ts <paths>`), never bare `bun test`.** The wrapper stat-checks the dependency tree first (~1ms) and reinstalls when it is missing, partial or stale, then hands off to `bun test` with argv, output and exit code untouched.

This exists because inside a **git worktree** any `bunx` call creates a partial `node_modules/` that shadows the parent checkout's complete one. Bare `bun test` then fails across a hundred unrelated files with errors like `Cannot find module 'parse5/lib/common/doctype'`, which looks exactly like the branch broke the world. Logic lives in `scripts/test-deps.ts` (`diagnose()` / `lockStamp()`), covered by `scripts/test-deps.test.ts`.

**A run that stops making progress is killed after 15 minutes**, per `bun test` phase, and the wrapper then prints `[test] suite STALLED` INSTEAD of the `[test] suite complete` marker, so a killed run can never read as a finished one. Raise or disable it with `GENESIS_TOOLS_TEST_MAX_MINUTES=<n>` (`0` = off). It exists because bun 1.3.13 hangs `bun test --parallel` in a checkout with tens of thousands of directories (a worktree carrying a generated `ios/Pods` tree): the coordinator loops on `posix_spawn` past the macOS fd ceiling and never starts a worker. One such run burned 5 h 27 m unnoticed. Run a directory-heavy worktree **serially**; the full rationale and the measured arms are in the block comment in `scripts/test.ts`.

**Which file left a process behind? Turn on the worker log** (off by default): `GENESIS_TOOLS_TEST_WORKER_LOG=1 bun run test`, then `bun scripts/test-worker-log.ts`. Each file records its `--parallel` worker and that worker's child processes at its start and end, and the report names the files that left processes alive and the later files that started with them. It exists because bun prints `killed N dangling process` at the LATER file, so a CI log blames the wrong one (`record.test.ts`, 2026-10-08, spawned nothing). On CI set the repository variable `TEST_WORKER_LOG=1`: the job summary gets the report and the log is in the uploaded artifact.

🛑 **CI runs the bun that `.github/workflows/ci.yml` pins as `bun-version` (it has the hang fix); the repo still SUPPORTS 1.3.13, which is what developers run.** Those are different statements. A green CI run does not mean the hang is gone on your machine, and a 1.4-only API must not enter the codebase just because CI accepts it.

**Tests must not use real account names.** Fixture handles, emails, and login ids in `*.test.ts` are invented (`work`, `personal`, `shop`, `side`, `work@shop`, `alice@example.com`). Never copy a live Claude/AI account name, email, or org from this machine into a test. A test that needs several distinct accounts uses those fixtures, not the real ones.

**Before adding a test file, read `.claude/docs/test-runtime.md`** (local-only, not tracked). The ubuntu CI step is a fixed budget that the suite has already outgrown twice. Measured there: `--parallel` implies `--isolate`, so **a new test FILE costs ~368 ms of runner time (~92 ms of wall) before it asserts anything**, while a new test in an existing file costs only its own runtime. The three patterns that make one file expensive, each with a measured example: a real wall-clock wait (`device-flow.test.ts`, 9.6 s of 9.75 s asleep), a child process per assertion (`merged.test.ts`, 1359 `git` spawns for 33 tests), and an on-demand package install inside a test (`chunker.test.ts`, 9836 ms of `bun add`). `scripts/ci/test-runtime-guard.ts` enforces a per-file ceiling on CI; make the test cheap rather than raising the ceiling.

## Test traps

- **A test never reaches the user's data, and five layers hold that.** Do not weaken one because the others are there:
  1. `src/utils/env/unprotected-test-run.ts` ends a test process whose preload did not run. Bun reads `bunfig.toml` from
     the current folder only, so `bun test` in a subfolder, and `bun test --version` (no version question: it runs the
     tests), have no sandbox. On 2026-12-29 that ran 71 files on the real `~/.genesis-tools`. A folder with its own
     `bun test` gets a `bunfig.toml` with the same `[test].preload` (`DevDashboard/mobile`, `DevDashboard/cloud/web`).
  2. `userHome()` (`src/utils/env/user-home.ts`), behind `env.tools.getHome()` and `env.paths.getHome()`, never answers the
     real home in a test process, also after `env.testing.unset("GENESIS_TOOLS_HOME")`. New code asks these two, never
     `homedir()`. A live test that needs the real data sets `GENESIS_TOOLS_TEST_ALLOW_REAL_HOME=1`.
  3. `preload-test-child-env.ts`: `Bun.spawn`, `Bun.spawnSync` and `Worker` without `env` get the environment of the test.
     Bun itself hands them the one of the start of the process, which lacks the sandbox.
  4. `scripts/test-home-sandbox.ts`: on macOS the wrapper runs `bun test` in a kernel sandbox that refuses every write into
     the home. "Operation not permitted" on a path in your home is this layer, and the test is wrong.
     `GENESIS_TOOLS_TEST_HOME_SANDBOX=0` switches it off for a comparison.
  5. Swift: every test target links `GenesisKitTestHooks`, whose `GenesisKitTestHome.m` gives the process a temporary
     `GENESIS_TOOLS_HOME`, keeps `UserDefaults(suiteName:)` out of `~/Library/Preferences` and makes
     `NSPasteboard.general` a private pasteboard. Two lint rules keep it so: `swift-test-target-without-hooks`, and
     `swift-suite-name-per-run` for app code, where a snapshot or a bench uses `UserDefaults.scratch(_:)`.
- **Never start an executable the test just made and then rename or delete it.** macOS checks every new executable in
  `syspolicyd` after it starts; a check that found the file gone crashed `syspolicyd` five times in ten minutes on
  2026-10-14 and froze the whole Mac (WindowServer watchdog). Make a test program once with `persistentFixture` from
  `src/utils/test/persistent-fixture.ts` (kept, never renamed or deleted), and after the first run of such a test check
  that `pgrep -x syspolicyd` still prints the same pid. All 17 crash reports of 2026-12-28 and 29 stand in the reader of
  Mach-O files, and the last checked file was each time a copy of bun in a deleted home. The 19 GenesisKit tests that
  start and delete a shell script ran twice that day without a crash.
- **Rewriting untested code: a characterization test first.** Pin the current behaviour, prove the test passes on the old code, then rewrite. When the test fails after the rewrite, assume the rewrite is wrong. Change a test only for an intended behaviour change, and say in the commit what changed and why.
- **Red today, green yesterday, no relevant commit: check the calendar.** A dated fixture crosses a window when one input still resolves against the real clock: `--since=N days ago` for git, `find -mtime`, `date -v-7d`. Derive every cutoff from the injected `now`.
- **`bun test --timeout` bounds a test body only.** A hang at module scope (an import that never settles) blocks forever. The signal is the wrapper's `[test] suite complete` line missing. Do not grep bun's own "Ran N tests across M files": it prints once per process, and `bun run test` runs two.
- **`src/utils/profile/profile.test.ts` can poison itself:** its guard probe can leave `~/.genesis-tools/logs/__profiler_guard_probe__.log` behind, and every later run then fails on any branch. Check for that file before you blame a branch.
- **The test sandbox covers only `~/.genesis-tools`; every config a tool reads from elsewhere needs its own override in
  the preload.** The vault lookup fell back to Obsidian's own `obsidian.json` in the real home, so the question tests
  wrote `<fixture>/Questions/<date>.md` folders and about 5,000 entries into the user's notes vault for a month
  (`preload-test-sandbox.ts` now points `OBSIDIAN_CONFIG_DIR` at an empty folder, and the override is exclusive; PR
  #500, 2026-10-13 17:30). A new tool that reads another app's config (an editor, a browser profile, a notes app)
  gets the same treatment, and after a run of a suite with a user-data sink, check the target folder.
- **zsh does not split an unquoted variable** (unless the shell sets `shwordsplit`)**:** `bun run test $PATHS` with several paths in one variable runs nothing
  ("filters did not match"). Pass the paths as separate words and read the pass count.
- **A test of a child process that hangs until its limit, in a big parallel run only, can be bun itself.** On 2026-12-23
  (bun 1.4.2) `Bun.spawnSync(["git", …])` did not return although git had ended: the test worker ran at 97 % CPU and
  `ps` showed its child as `<defunct>`. Every later `spawnSync` of that worker waited for its limit too, so
  `rm.test.ts` lost its hook after 120 s and four calls of the retention tests took 30 s each. Three smaller runs of
  the same files did not repeat it. Look for the `<defunct>` child before you blame the test or git, and run the file
  alone. Give a `spawnSync` in product code a `timeout`, and never read its missing answer as "no".
