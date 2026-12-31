#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import {
    ALWAYS_EXCLUDES,
    DEFAULT_EXCLUDES,
    explicitPathArgs,
    firstFailure,
    fullRunPhases,
    maxRunMs,
    profileArgs,
    withPoolWorkers,
    withSerialIsolation,
} from "./test-args";
import { diagnose, lockStamp, STAMP_FILE } from "./test-deps";
import { HOME_SANDBOX_VARIABLE, insideHomeSandbox } from "./test-home-sandbox";
import { descendantsOf, reap } from "./test-reap";

/**
 * `bun test` wrapper that refuses to run against a broken dependency tree.
 *
 * The failure this prevents: inside a git worktree, any `bunx` call creates a
 * PARTIAL `node_modules/` that shadows the parent checkout's complete one. Every
 * subsequent `bun test` then dies with resolution errors like
 * `Cannot find module 'parse5/lib/common/doctype'` across a hundred unrelated
 * files, which reads exactly like the branch broke the world. It cost a real
 * debugging detour before anyone thought to look at `node_modules`.
 *
 * The guard is a handful of `stat` calls (~1ms), so it can sit in front of every
 * run. argv, output and exit code pass straight through — this must be invisible
 * when the tree is healthy.
 */

const ROOT = dirname(import.meta.dir);
const STAMP = join(ROOT, "node_modules", STAMP_FILE);
// Cut verification must not run lifecycle scripts or repair a frozen lock by rewriting it.
const isolatedInstall = process.env.GENESIS_TOOLS_TEST_INSTALL_POLICY === "isolated";
const INSTALL_COMMAND = ["bun", "install", ...(isolatedInstall ? ["--ignore-scripts", "--frozen-lockfile"] : [])];

function warn(message: string): void {
    process.stderr.write(`\x1b[33m[test] ${message}\x1b[0m\n`);
}

async function stampMatches(): Promise<boolean> {
    const file = Bun.file(STAMP);

    if (!(await file.exists())) {
        return false;
    }

    return (await file.text()).trim() === lockStamp(ROOT);
}

async function install(reason: string): Promise<void> {
    warn(`${reason} — running bun install`);

    const proc = Bun.spawn(INSTALL_COMMAND, { cwd: ROOT, env: process.env, stdio: ["inherit", "inherit", "inherit"] });
    const code = await proc.exited;

    if (code === 0) {
        await Bun.write(STAMP, lockStamp(ROOT));
        return;
    }

    // A non-zero exit is usually a POSTINSTALL failing (puppeteer downloading a
    // browser, a native build), which says nothing about whether the packages
    // the tests import actually landed. Re-check the tree instead of assuming:
    // blocking a green suite over an unrelated postinstall would make this guard
    // worse than the problem it prevents.
    if (isolatedInstall) {
        process.exit(code);
    }

    const stillBroken = diagnose(ROOT);

    if (stillBroken) {
        process.stderr.write(`\x1b[31m[test] bun install failed (exit ${code}) and ${stillBroken}\x1b[0m\n`);
        process.exit(code);
    }

    warn(`bun install exited ${code} (likely a postinstall), but the tree resolves — continuing`);
    // No stamp after a partial install: re-verify next run rather than recording
    // a state we are not sure about.
}

/**
 * Standalone sub-projects with their own dependency trees (own package.json,
 * NOT workspace members), whose tests the default sweep includes. Without their
 * install, module resolution fails in ways that read like broken code —
 * apps/eve's `Cannot find module 'eve/channels/auth'` sat in the full suite as
 * a phantom failure for exactly this reason.
 */
const SUBPROJECTS = ["apps/eve"];

/** Repairs the root tree and each sub-project's tree before any `bun test` starts. */
async function repairDependencies(): Promise<void> {
    const broken = diagnose(ROOT);

    if (broken) {
        await install(broken);
    } else if (!(await stampMatches())) {
        // Lockfile moved since the last verified install (branch switch, pull).
        await install("dependencies are stale");
    }

    for (const rel of SUBPROJECTS) {
        const dir = join(ROOT, rel);

        if (!(await Bun.file(join(dir, "package.json")).exists())) {
            continue;
        }

        // Empty canary list: only the node_modules-missing check applies — the
        // root canaries name root-tree packages a sub-project never has.
        const subBroken = diagnose(dir, []);
        if (!subBroken) {
            continue;
        }

        warn(`${rel}: ${subBroken} — running bun install`);
        const proc = Bun.spawn(INSTALL_COMMAND, {
            cwd: dir,
            env: process.env,
            stdio: ["inherit", "inherit", "inherit"],
        });
        const code = await proc.exited;

        if (code !== 0 && (isolatedInstall || diagnose(dir, []))) {
            process.stderr.write(
                `\x1b[31m[test] ${rel}: bun install failed (exit ${code}) and node_modules is still missing\x1b[0m\n`
            );
            process.exit(code);
        }
    }
}

/**
 * Opt-in gates are silent by design: a suite can be green while whole categories
 * (real APIs, e2e, native models, Apple Mail) never ran. Printing the skipped set
 * once per run makes that visible instead of folklore, and names the variable that
 * turns each one on.
 */
/**
 * Mirrors the opt-in gates in src/utils/test/skip.ts.
 *
 * Deliberately duplicated rather than imported: this runner executes BEFORE
 * `bun install` has repaired the dependency tree, and inside a worktree the
 * @genesiscz/utils alias resolves to the main checkout, so importing app code
 * here is exactly the fragility the runner exists to work around.
 * skip.test.ts asserts the two lists stay in step.
 */
const GATE_ENV_VARS: Record<string, string> = {
    network: "RUN_NETWORK_TESTS",
    live: "RUN_LIVE",
    liveSmoke: "RUN_LIVE_SMOKE",
    e2e: "RUN_E2E",
    notifyE2E: "RUN_NOTIFY_E2E",
    wip: "RUN_WIP_E2E",
    darwinkit: "RUN_DARWINKIT",
    solid: "RUN_SOLID",
    mailInfra: "RUN_MAIL_INFRA",
    integration: "RUN_INTEGRATION",
    agentsE2E: "RUN_AGENTS_E2E",
    aiAccounts: "RUN_AI_ACCOUNTS",
    claudeData: "RUN_CLAUDE_DATA",
    localModels: "RUN_LOCAL_MODELS",
    audioDevice: "RUN_AUDIO_DEVICE",
    realApis: "RUN_REAL_APIS",
    spotifyData: "RUN_SPOTIFY_DATA",
    voiceMemos: "RUN_VOICE_MEMOS",
};

function describeGates(): { enabled: string[]; disabled: string[] } {
    const enabled: string[] = [];
    const disabled: string[] = [];

    for (const [gate, variable] of Object.entries(GATE_ENV_VARS)) {
        // The same rule as isOptIn in src/utils/env/env-core.ts, which this runner cannot import.
        const value = process.env[variable]?.trim();
        const on = value != null && value !== "" && value !== "0" && value.toLowerCase() !== "false";
        (on ? enabled : disabled).push(gate);
    }

    return { enabled: enabled.sort(), disabled: disabled.sort() };
}

function reportGates(): void {
    if (process.env.GENESIS_TOOLS_TEST_QUIET_GATES === "1") {
        return;
    }

    const { enabled, disabled } = describeGates();

    if (enabled.length > 0) {
        process.stderr.write(`\x1b[32m[test] gates ON: ${enabled.join(", ")}\x1b[0m\n`);
    }

    if (disabled.length > 0) {
        const hints = disabled.map((gate) => GATE_ENV_VARS[gate]).join(" ");
        process.stderr.write(
            `\x1b[90m[test] skipped gates (${disabled.length}): ${disabled.join(", ")}\n` +
                `[test] enable with: ${hints
                    .split(" ")
                    .map((v) => `${v}=1`)
                    .join(" ")}\x1b[0m\n`
        );
    }

    process.stderr.write(`\x1b[90m[test] e2e suites are excluded from this run — use \`bun run test:e2e\`\x1b[0m\n`);

    if (skipDevDashboard()) {
        process.stderr.write(
            `\x1b[90m[test] DevDashboard is excluded (GENESIS_TOOLS_TEST_SKIP_DEVDASHBOARD) — run it with \`bun scripts/test.ts DevDashboard/mobile/src\` (serial; the suite hangs under --parallel)\x1b[0m\n`
        );
    }
}

/** The lines every run prints before its first `bun test`. */
function announceRun(): void {
    reportGates();

    // GENESIS_TOOLS_TEST_WORKER_LOG: the preload appends to one file, so a run starts it empty and two runs
    // never mix. `bun scripts/test-worker-log.ts` reads it afterwards.
    const workerLog = process.env.GENESIS_TOOLS_TEST_WORKER_LOG?.trim();

    if (workerLog) {
        const path = workerLog === "1" ? join(process.cwd(), "test-worker-log.jsonl") : workerLog;
        writeFileSync(path, "");
        process.stderr.write(
            `\x1b[90m[test] worker log: ${path} (read it with bun scripts/test-worker-log.ts)\x1b[0m\n`
        );
    }
}

/**
 * Files whose tests are correct but LOAD-SENSITIVE: under the 16x parallel run
 * this machine hits fd/vnode pressure and FSEvents latency, and these suites —
 * real-filesystem walks, watchers, git subprocesses — start failing in ways
 * that vanish the moment they run alone (verified repeatedly: 0 failures in
 * isolation, the same 4-6 failures only inside the full parallel run). A full
 * suite therefore runs them in a SERIAL second phase after the parallel bulk.
 * Targeted runs (explicit paths) are untouched.
 */
const LOAD_SENSITIVE_FILES = [
    // CPU sampling compares recent and lifetime usage and needs an uncontended measurement window.
    "src/utils/process/processes.test.ts",
    // Native background QoS and Chrome shutdown stall under parallel process pressure.
    "src/daemon/lib/runner.test.ts",
    "src/utils/fs/disk-usage.test.ts",
    "src/utils/fs/watcher.test.ts",
    // CI's parallel workers timed out seven real-child cases in these suites.
    // Keep every assertion in the serial phase; the worker stall's cause is not established.
    "src/question/lib/pending/ask.test.ts",
    "src/scripts/lib/store.test.ts",
    "src/task/lib/stop-session.test.ts",
    // A later parallel CI run also stalled this real-child lock suite for 177 seconds.
    "plugins/genesis-tools/hooks/worktree-lock.test.ts",
    "src/macos/lib/clones/audit.test.ts",
    "src/stash/lib/patch.test.ts",
    // Direct native-syscall suites: getattrlistbulk intermittently answers
    // EINVAL under the parallel run's fd/vnode pressure, and these test the
    // syscall itself, so no readdir fallback can absorb it.
    "src/utils/macos/getattrlistbulk.test.ts",
    "src/utils/macos/getattrlistbulk-privatesize.test.ts",
    // @opentui's zig.ts dynamic-imports its per-platform native package at
    // module top level, and under parallel workers that import races into
    // "Cannot access 'default' before initialization" — bun records it as an
    // "Unhandled error between tests": +1 fail, ZERO failing testcases (junit
    // says failures=0), no (fail) line anywhere. This was the long-standing
    // phantom failure in every full run, on master too.
    "src/doctor/ui/tui/views/__tests__/drawer-content-packing.test.ts",
    "src/utils/prompts/p/backend.test.ts",
    // Both spawn a real child and assert on what it reports, so both fail only
    // under the parallel run's pressure and pass 1/1 alone (measured 2026-09-16).
    // quote.test.ts read an EMPTY stdout back from `/bin/sh` for one case of
    // sixteen; benchmark.test.ts saw a subprocess peak RSS above its 1 GB ceiling.
    "src/utils/shell/quote.test.ts",
    "scripts/history/benchmark.test.ts",
    // Its sibling: it runs the same generated-corpus benchmark through the compact candidate,
    // whose search refuses a source that changed mid-read ("Source changed or became unreadable
    // during search"). Measured 2026-10-09: 1 failure in 12 full local runs, 5/5 alone.
    "scripts/history/compact-candidate.test.ts",
    // Plants a child that busy-loops and asserts the analyzer sees it above a
    // 50% threshold over a 1 s window. Under the 16x parallel run the planted
    // child cannot get a whole core, so the measured percentage falls under the
    // threshold and the finding is never produced. Measured 2026-09-22: 0/6
    // failing alone, 1 failing in the full run.
    "src/doctor/__tests__/cpu-spin.test.ts",
    // Both spawn a real child per case and assert on what it reports back, so
    // both are bounded by the 5 s per-test timeout rather than by their own
    // work. Measured 2026-09-22, alone: capture-install 7/7, probe-purity 10/10.
    // In the full run capture-install hit the 5 s wall and probe-purity blew its
    // own 30 s budget, which is spawn latency under load, not a hang.
    "src/cmux/commands/capture-install.test.ts",
    "src/ai/lib/accounts/probe-purity.test.ts",
    // Its hang test gives the WHOLE measure worker 400 ms, and that includes the worker's
    // own start. Under the local 16x run the start alone used the budget, so even the
    // healthy leaf.ts had no sample. Measured 2026-10-09: failed in 2 of 2 full local runs
    // (on two branches), passed in all 8 CI runs at 811-828 ms.
    "src/ts/lib/measure.test.ts",
    // Same shape again, found on a second full run: the victim set ROTATES with
    // worker scheduling, so each full run surfaces a different few. Both spawn a
    // real child per case and both passed alone immediately after failing in the
    // full run (measured 2026-09-22: daemon 7/7, series-flags 4/4).
    "src/daemon/daemon.test.ts",
    "src/ai-spend/lib/series-flags.test.ts",
    // 🛑 These two are why a FULL local run never reached its completion marker
    // and died on the 15-minute tripwire with EXIT=137. They do not merely slow
    // down under the parallel run, they HANG: measured 2026-09-22, each finishes
    // alone in under a second (8/8 and 4/4), while the full run was still inside
    // both of them after 268 s and 273 s with their workers pegged at 100% CPU.
    // Two full runs stalled on them, on an unmodified tree, before this entry.
    "src/utils/ink/hooks/use-terminal-size.test.ts",
    "src/utils/security/keyring/keychain-guard.test.ts",
    // The two classes that headroom cannot fix, because neither is waiting on a
    // clock. process-sample busy-loops and then asserts the sampler attributed
    // that CPU to it, which is cpu-spin's problem one layer down: under 16x the
    // loop never owns a core, so the attribution it asserts is not there to find.
    // diff spawns a real `bun` per case via spawnSync and asserts on the child's
    // status and stdout, so a spawn that degrades under pressure reads as a wrong
    // answer rather than as a slow one. Measured 2026-09-22 alone: 11/11, 116/116.
    "src/benchmark/lib/process-sample.test.ts",
    "src/agents/lib/hooks/diff/diff.test.ts",
];

/**
 * Files that run in a `bun test` process of their OWN, one process per file, after the serial
 * phase. LOAD_SENSITIVE_FILES protects a file FROM the parallel run; this list protects the
 * rest of the run FROM the file: a file here is suspected of breaking the process that hosts
 * it, so nothing else may ever share that process. Same env, isolation, tripwire and argv as
 * the serial phase. Targeted runs (explicit paths) are untouched.
 *
 * record.test.ts, measured 2026-10-09 on Linux CI (bun 1.4.2, `--parallel`, 4 workers) in the
 * runs of PRs #481, #483 and #484: one worker goes bad, record.test.ts is ALWAYS the first
 * file in it to stall (its tests hit the 20 s timeout), and later files in the SAME worker
 * that await a child process (src/scripts/lib/store.test.ts, src/scripts/lib/journal.test.ts,
 * src/say/lib/credential.test.ts) then stall too. The worker log showed no leftover children.
 * Branches without its image tests (master, #485) did not stall once in about ten runs that
 * day. The suspect is its image decoding: it feeds broken and real images through
 * @napi-rs/canvas `loadImage` (src/utils/image/attachments.ts) and imports `createCanvas`.
 * That theory is NOT proven; this entry contains the damage whatever the cause turns out to be.
 */
const OWN_PROCESS_FILES = [
    "src/question/lib/record.test.ts",
    // Browser exit observation failed in the shared serial process but passed in a fresh process.
    "src/chrome-devtools/lib/headless.test.ts",
];

/**
 * DevDashboard is a sub-project carrying three test runners of its own: bun for
 * the mobile unit suites, WDIO for the Appium specs, vitest for the cloud. bun's
 * discovery picks up all three, so the 34 WDIO and Playwright specs error on an
 * undefined `this.skip` and the cloud files cannot load `better-sqlite3` — 30
 * phantom failures that are green under their own runners.
 *
 * Those phantoms are cheap (~1.4s). The real cost is the 55 mobile unit files
 * (~15s locally), and together the tree adds 97 files and ~31s to the ubuntu
 * job — against a 4-minute budget that master already fills to 218.83s. A job
 * killed by that budget writes no `[test] suite complete` marker, which is the
 * ONE thing that turns this workflow red, so the whole run fails without a
 * single test having failed.
 *
 * CI therefore sets the variable below and skips the tree. Nothing changes
 * locally: a targeted run ignores every exclude, so the mobile suites stay one
 * command away.
 *
 * ⚠️ That command is `bun scripts/test.ts DevDashboard/mobile/src`, NOT
 * `bun run test …`. The npm script hardcodes `--parallel`, and this suite
 * deadlocks under the 16x parallel run: it prints the `16x PARALLEL` banner and
 * then never writes a `[test] suite complete` marker.
 *
 * 🛑 ROOT CAUSE FOUND 2026-09-15, and the earlier guess here was WRONG. This text
 * used to blame "RN/expo module init" and conclude "it is this tree that breaks
 * parallel mode rather than parallel mode being broken". Both halves are false:
 * `bun test --parallel=2` on two plain `src/utils/*.test.ts` files hangs 5/5 in a
 * long-lived worktree, touching no RN, no expo and no WDIO.
 *
 * It is two upstream bugs in the bun this repo pins (1.3.13), both fixed in 1.4.1:
 *   - TRIGGER: the test scanner leaks one directory fd per visited directory
 *     (oven-sh/bun issue 39783, fixed by 40016). Past macOS OPEN_MAX (10240),
 *     posix_spawn fails with EBADF. Reproduced here: a piped `Bun.spawnSync` is
 *     correct 5/5 with the highest fd at 10233 and fails SILENTLY 5/5 at 10303.
 *   - AMPLIFIER: the coordinator neither reports that failure nor caps retries
 *     (issue 40782, fixed by 40784), so it respawns the slot forever.
 * A worktree carrying a generated `ios/Pods` tree (2021 directories) crosses the
 * fd ceiling; the main checkout does not, which is why only some checkouts bomb.
 * ⚠️ 1.4.0 is NOT enough — it turns the hang into an EBADF fast-fail.
 *
 * 🛑 The `--config "$PWD/bunfig.toml"` workaround this text used to recommend is
 * WITHDRAWN. It was a false positive, and it is worth recording how, because the
 * shape repeats. bun documents the flag as `-c, --config=<val>`, so a SPACE form
 * leaves the path behind as a positional test filter and `--config` itself takes no
 * value. The measured run only passed because two real test paths were also on the
 * command line; wiring the same flag into this runner, where the parallel phase
 * passes no positional paths, left the bunfig path as the ONLY filter and the phase
 * matched zero files. Re-measured 2026-09-15 in the `ios/Pods` worktree, two plain
 * `src/utils/*.test.ts` files, `--parallel=2`, 45 s cap, three runs per arm:
 *   bare                          hangs 3/3
 *   `--config=<repo bunfig.toml>` hangs 3/3   (the documented form)
 *   `--config=<empty file>`       hangs 3/3   (so it is not a preload)
 *   orphan guard disabled         hangs 3/3   (so it is not the watchdog)
 *   `--config <space> <path>`     passes 3/3  (the artifact above)
 *   serial, no `--parallel`       passes 3/3
 *
 * The real fix is the runtime. Five runs per arm in the same worktree, then three
 * more interleaved: bun 1.4.2 passes every run in 427-540 ms, bun 1.3.13 hangs
 * every run.
 *
 * 🛑 CI moved to 1.4.2 (2026-09-15) but the REPO still supports 1.3.13, which is what
 * developers run. So this stays a live local condition, not a closed bug: a green CI
 * run says nothing about the checkout in front of you. If a directory-heavy worktree
 * hangs under `--parallel`, run it serially rather than hunting a bug in the tests, and
 * rely on the wall-clock tripwire below to end a stall in minutes instead of hours.
 * Never reach for a 1.4-only API just because CI is green.
 */
const DEVDASHBOARD_EXCLUDES = ["**/DevDashboard/**"];

function skipDevDashboard(): boolean {
    const value = process.env.GENESIS_TOOLS_TEST_SKIP_DEVDASHBOARD;

    return value != null && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

const EXCLUDES = skipDevDashboard() ? [...DEFAULT_EXCLUDES, ...DEVDASHBOARD_EXCLUDES] : DEFAULT_EXCLUDES;

// Force NODE_ENV=test even when the caller's shell exports something else:
// two of the keychain safety layers (os-keyring's under-test block and the
// keychainService() sandboxed item name) key off it, and they must hold in
// subprocesses tests spawn, which inherit this env.
// GENESIS_TOOLS_TEST_RUNTIME is what the preload sets too. Here it is in the environment of the START of each test
// process, the one a worker or a child without `env` gets, so such a program knows that it belongs to a test.
// The number of the pool is for this runner; a test that starts a runner of its own must not find it.
const testEnv = { ...process.env, NODE_ENV: "test", GENESIS_TOOLS_TEST_RUNTIME: "1", GT_POOL_CORES: undefined };
const args = withPoolWorkers(process.argv.slice(2), process.env.GT_POOL_CORES);
const hasExplicitPaths = explicitPathArgs(args).length > 0;

/**
 * Wall-clock ceiling for one `bun test` process.
 *
 * CI already tells a stall from a failure: its test step carries a timeout and
 * the missing `[test] suite complete` marker turns the job red. Locally there
 * was nothing, and on 2026-09-14 a coordinator sat at 94% CPU for 5 h 27 m
 * before anyone noticed it (handoff h_bkfbdh03). This is the tripwire, not a fix:
 * the cause is upstream and documented above, CI now runs a version that has the
 * fix, and every developer still runs one that does not — so what this repo owns
 * locally is noticing fast.
 *
 * 🛑 Killing the coordinator is NOT enough, which is why the tripwire reaps its
 * workers too. This comment used to claim the opposite — that the orphan-worker
 * guard's watchdog ends each worker within POLL_SECONDS of its parent dying — and
 * that claim is false in the one case that matters. Two things defeat it. Bun starts
 * every `--test-worker` in its OWN process group (measured: pgid == pid), so a
 * process-group kill never reaches them. And the guard's watchdog shell dies early,
 * reinstalling only on the next `[test].preload` evaluation, which a worker hung
 * INSIDE a single test file never reaches — so that worker stays unguarded forever.
 *
 * Measured 2026-09-19: six workers at PPID 1, every one with a guard note on disk and
 * ZERO watchdogs alive, spinning at ~100% CPU for up to 7 h 13 m. About 27 CPU-hours
 * across the set, six of sixteen cores, on a machine nobody thought was busy.
 *
 * Generous on purpose. The full suite is ~55 s on this machine and ~260 s on the
 * runner, so fifteen minutes only ever fires on a real stall.
 * `GENESIS_TOOLS_TEST_MAX_MINUTES` raises it, and 0 turns it off.
 */

// Set once the tripwire has killed a phase, so finish() withholds the marker.
let stalled = false;

/**
 * Every `bun test` this runner starts is isolated per file, serial runs included
 * (`withSerialIsolation`). `--parallel` implies `--isolate`, and the suite is written for
 * that: fifty test files use `mock.module`, which bun keeps for the whole process, often with
 * only the exports that one file needs. A serial run shared one module registry, so such a
 * mock reached every later file (`store.read is not a function`,
 * `AIConfig.invalidate is not a function`).
 *
 * Serial is not a corner case: CLAUDE.md sends a directory-heavy worktree to a serial run
 * because of the bun 1.3.13 `--parallel` hang above. Measured 2026-09-25 on the whole suite,
 * run serially: 156 failures in 34 files without isolation (14152 pass), and 14310 pass with
 * 0 failures with it. The price is time, 232 s against 166 s for that phase. A caller who
 * passes `--isolate` or `--no-isolate` keeps that choice.
 */
async function runBunTest(testArgs: string[]): Promise<number> {
    const command = insideHomeSandbox(["bun", "test", ...withSerialIsolation(testArgs)], {
        root: ROOT,
        env: testEnv,
        warn,
    });
    const proc = Bun.spawn(command, {
        cwd: ROOT,
        stdio: ["inherit", "inherit", "inherit"],
        env: testEnv,
    });
    const ceiling = maxRunMs(process.env.GENESIS_TOOLS_TEST_MAX_MINUTES, warn);

    if (ceiling === 0) {
        return await proc.exited;
    }

    const tripwire = setTimeout(() => {
        stalled = true;
        // Snapshot first, while the coordinator still lives and its ppid chain names the
        // workers. After the kill below they are reparented orphans and unfindable.
        const workers = descendantsOf(proc.pid);

        process.stderr.write(
            `\n\x1b[31m[test] 🛑 no exit after ${ceiling / 60_000} minute(s) — killing pid ${proc.pid}.\x1b[0m\n` +
                `\x1b[31m[test] This is a STALL, not a test failure. See the bun parallel-hang note in scripts/test.ts.\x1b[0m\n` +
                `\x1b[31m[test] Raise or disable it with GENESIS_TOOLS_TEST_MAX_MINUTES=<n> (0 = off).\x1b[0m\n`
        );
        proc.kill("SIGKILL");

        const killed = reap(workers);

        if (killed > 0) {
            process.stderr.write(`\x1b[31m[test] reaped ${killed} orphaned worker process(es).\x1b[0m\n`);
        }
    }, ceiling);

    try {
        return await proc.exited;
    } finally {
        clearTimeout(tripwire);
    }
}

/**
 * The one line CI greps to tell "the suite finished" from "the suite was killed".
 *
 * bun prints its own `Ran N tests across M files.` once per PROCESS, and a full
 * run is SEVERAL processes (the parallel bulk, the serial load-sensitive phase,
 * then one per OWN_PROCESS_FILES entry). That line being present therefore
 * proves only that one of them got there — a stalled later phase would still
 * show a completed parallel one. This marker is written after every phase has
 * exited, and nowhere else; the exit code is the first phase that failed.
 *
 * A phase the tripwire SIGKILLed did not finish, so it must not print the marker
 * either. Without this check the tripwire would hand CI the exact false green the
 * marker exists to prevent: a killed run reporting "suite complete".
 */
function finish(code: number): never {
    if (stalled) {
        process.stderr.write(`[test] suite STALLED — killed by the wall-clock tripwire, no completion marker\n`);
        process.exit(code);
    }

    if (code !== 0 && insideHomeSandbox([], { root: ROOT, env: testEnv }).length > 0) {
        process.stderr.write(
            `\x1b[90m[test] macOS blocks every write of a test into your home folder ("Operation not permitted"). ` +
                `${HOME_SANDBOX_VARIABLE}=0 runs without that block.\x1b[0m\n`
        );
    }

    process.stderr.write(`[test] suite complete (exit ${code})\n`);
    process.exit(code);
}

// ---------------------------------------------------------------------------
// --profile: one isolated `bun test <file>` per worker, exact wall time per file.
//
// bun's own --parallel run is opaque about time: its junit reporter writes
// time="0" for every suite (bun 1.3.13, serial and parallel alike), and its
// console reporter prints passing files only on GitHub Actions. So when the
// question is "which files are slow", the wrapper answers it itself: a pool of
// isolated processes, wall clock per file, sorted, plus a JSON copy under
// .claude/work/ for anything that wants to diff two runs. Isolation costs a
// module cache per file, so totals here run above a bun-native run; the
// ranking is what this mode is for, not the sum.
//
// Read the ranking with one caveat, measured 2026-09-09: a file that spawns
// child processes in a loop inflates 6-10x under --jobs 8 (ai-credentials-guard
// 22 s in the profile, 2.1 s alone; tdd-gate 20 s vs 2.0 s). That is
// contention, not work, and optimising such a file buys nothing on a machine
// that is not already saturated. Confirm any suspect with --jobs 1 before
// touching it; only a file that stays heavy alone is really heavy.
// ---------------------------------------------------------------------------

interface ProfileRow {
    file: string;
    ms: number;
    pass: number;
    fail: number;
    exitCode: number;
    loadSensitive: boolean;
}

function matchesAny(file: string, patterns: string[]): boolean {
    return patterns.some((pattern) => new Bun.Glob(pattern).match(file));
}

async function discoverTestFiles(roots: string[]): Promise<string[]> {
    const glob = new Bun.Glob("**/*.test.{ts,tsx}");
    const found = new Set<string>();

    for (const root of roots) {
        if (/\.test\.tsx?$/.test(root)) {
            found.add(root);
            continue;
        }

        for await (const file of glob.scan({ cwd: join(ROOT, root), dot: false })) {
            const relative = root === "." ? file : join(root, file);

            if (relative.includes("node_modules/") || matchesAny(relative, EXCLUDES)) {
                continue;
            }

            found.add(relative);
        }
    }

    return [...found].sort();
}

function countsIn(output: string): { pass: number; fail: number } {
    return {
        pass: Number(/^\s*(\d+) pass$/m.exec(output)?.[1] ?? 0),
        fail: Number(/^\s*(\d+) fail$/m.exec(output)?.[1] ?? 0),
    };
}

async function profileFile(file: string): Promise<ProfileRow> {
    const started = performance.now();
    const proc = Bun.spawn(insideHomeSandbox(["bun", "test", file], { root: ROOT, env: testEnv }), {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: testEnv,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    const { pass, fail } = countsIn(`${stdout}\n${stderr}`);

    return {
        file,
        ms: Math.round(performance.now() - started),
        pass,
        fail,
        exitCode,
        loadSensitive: LOAD_SENSITIVE_FILES.includes(file),
    };
}

async function runProfile(jobs: number, roots: string[]): Promise<number> {
    const files = await discoverTestFiles(roots.length > 0 ? roots : ["."]);
    const rows: ProfileRow[] = [];
    const started = performance.now();
    let next = 0;
    process.stderr.write(`\x1b[90m[test] profile: ${files.length} file(s), ${jobs} worker(s)\x1b[0m\n`);

    await Promise.all(
        Array.from({ length: Math.min(jobs, files.length) }, async () => {
            while (next < files.length) {
                const file = files[next++];
                rows.push(await profileFile(file));
            }
        })
    );

    rows.sort((a, b) => b.ms - a.ms);
    const wall = Math.round(performance.now() - started);
    const summed = rows.reduce((sum, row) => sum + row.ms, 0);
    const failed = rows.filter((row) => row.exitCode !== 0);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const report = join(ROOT, ".claude", "work", `test-profile-${stamp}.json`);
    // biome-ignore lint/style/noRestrictedGlobals: this runner executes before node_modules exist, so it cannot import SafeJSON
    await Bun.write(report, JSON.stringify({ wallMs: wall, summedMs: summed, jobs, files: rows }, null, 2));

    const shown = rows.slice(0, 30);
    process.stderr.write(`\n     wall   pass  fail  file  (LS = load-sensitive, runs serially in a normal run)\n`);

    for (const row of shown) {
        const flag = row.loadSensitive ? " LS" : "";
        const status = row.exitCode === 0 ? "" : `  EXIT ${row.exitCode}`;
        process.stderr.write(
            `${String((row.ms / 1000).toFixed(1)).padStart(8)}s ${String(row.pass).padStart(5)} ${String(row.fail).padStart(5)}  ${row.file}${flag}${status}\n`
        );
    }

    process.stderr.write(
        `\n[test] profile: ${rows.length} files, wall ${(wall / 1000).toFixed(0)}s on ${jobs} workers, summed ${(summed / 1000).toFixed(0)}s, ${failed.length} file(s) failed; full table: ${report}\n`
    );

    return failed.length > 0 ? 1 : 0;
}

/**
 * bun's per-test default is 5 s, which is a budget for the TEST, not for the machine it shares.
 *
 * Under the 16x parallel run a test that spawns a child waits on the scheduler as well as on
 * its own work, and the ones that cross the line are whichever happened to land together:
 * measured across three full runs on 2026-09-22 the failures were cpu-spin + capture-install +
 * probe-purity, then daemon + series-flags, then control/workflow + jev/route — never the same
 * pair twice, every one of them green alone. Quarantining each victim into the serial phase
 * cannot converge on a rotating set, so the phase gets headroom instead: those files need
 * 1.5 s to 3.3 s for their WHOLE suite alone, so 20 s is roughly 6x their real cost.
 *
 * 🛑 This is not a way to let a hung test pass. Nothing here waits 20 s and succeeds; a genuine
 * hang still fails, just later, and the wall-clock tripwire above still kills a stalled phase.
 * An explicit --timeout on the command line wins, so a targeted run can still tighten it.
 */
const PARALLEL_TIMEOUT_MS = 20_000;

/** One run: the profile mode, the named files, or the full suite in phases. Returns its exit code. */
async function runSuite(): Promise<number> {
    if (args.includes("--profile")) {
        const { jobs, roots } = profileArgs(args, Math.min(8, cpus().length));
        return await runProfile(jobs, roots);
    }

    if (hasExplicitPaths) {
        return await runBunTest([...args, ...ALWAYS_EXCLUDES.map((glob) => `--path-ignore-patterns=${glob}`)]);
    }

    const phases = fullRunPhases({
        args,
        excludes: EXCLUDES,
        loadSensitive: LOAD_SENSITIVE_FILES,
        ownProcess: OWN_PROCESS_FILES,
        parallelTimeoutMs: PARALLEL_TIMEOUT_MS,
    });
    const exits: number[] = [];
    const report: string[] = [];

    for (const phase of phases) {
        if (phase.banner) {
            process.stderr.write(`\x1b[90m[test] ${phase.banner}\x1b[0m\n`);
        }

        const code = await runBunTest(phase.testArgs);
        exits.push(code);
        report.push(`${phase.name} ${code}`);

        // A killed phase ends the run: the phases after it would only report on a machine that
        // just needed the tripwire.
        if (stalled) {
            break;
        }
    }

    process.stderr.write(`[test] phase exits: ${report.join(", ")}\n`);
    return firstFailure(exits);
}

/**
 * The power rules decide the whole run, the dependency repair included: gate run.test.files for named paths,
 * run.test.suite for the full suite. A held run prints why and a FOR AGENTS block, writes no completion marker and
 * exits 75. Under CI, GT_POWER=off or an outer gate (GT_POWER_DECIDED, a hook stage) the run goes ahead, and the
 * `bun test` children get GT_POWER_DECIDED. The run records metric check.run.
 */
async function runUnderPowerRules(work: () => Promise<number>): Promise<number> {
    // lazy: this runner starts before `bun install` repairs the tree (see the header), and the power module needs
    // that tree (zod, pino), so a static import would crash the runner where it must repair. Cold cost 0.05-0.14 s
    // (/usr/bin/time, three runs, 2026-12-08).
    const power = await import("@genesiscz/utils/power").catch((error: unknown) => {
        warn(
            `the power rules were not read (${error instanceof Error ? error.message : String(error)}); the run is not gated`
        );
        return null;
    });
    if (!power) {
        return await work();
    }

    let code = 0;
    const result = await power.runGated({
        gate: hasExplicitPaths ? "run.test.files" : "run.test.suite",
        caller: { where: "GenesisTools", command: `bun scripts/test.ts ${args.join(" ")}`.trim() },
        work: async (childEnv) => {
            Object.assign(testEnv, childEnv);
            code = await work();
            if (stalled) {
                return { kind: "timeout" };
            }

            return code === 0 ? { kind: "pass" } : { kind: "fail", exitCode: code };
        },
    });
    if (!result.ran) {
        process.exit(power.exitCodeOf(result));
    }

    return code;
}

finish(
    await runUnderPowerRules(async () => {
        await repairDependencies();
        announceRun();
        return await runSuite();
    })
);
