import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { waitForPath } from "@genesiscz/utils/fs/watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { priorityToolsOnDisk } from "@genesiscz/utils/process/priority";
import { shellQuote } from "@genesiscz/utils/shell/quote";
import { skip } from "@genesiscz/utils/test/skip";
import { taskWorkingDir } from "./config";
import { runTask, runUsage, TASK_SIGTERM_CLEANUP_MS, TASK_SIGTERM_GRACE_MS, taskArgv, taskPath } from "./runner";
import type { DaemonTask, RunResult } from "./types";

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "daemon-runner-"));
    tempDirs.push(dir);
    return dir;
}

// runTask makes its working folders under the daemon folder; a GENESIS_TOOLS_DAEMON_DIR from the shell would point
// them at a real one, so every test here gets its own.
let envBefore: ReturnType<typeof env.testing.snapshot> | undefined;

beforeEach(() => {
    envBefore = env.testing.snapshot();
    env.testing.set("GENESIS_TOOLS_DAEMON_DIR", makeTempDir());
});

afterEach(() => {
    if (envBefore) {
        env.testing.restore(envBefore);
    }

    for (const dir of tempDirs.splice(0)) {
        if (existsSync(dir)) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

const HELD_TIMEOUT_MS = 400;

/** The runner's two limits, which end when the test says so and never by the clock: a slow Mac cannot reach one first. */
function heldLimits() {
    const limits = new Map<number, () => void>();
    const startTimer = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
        if (ms !== HELD_TIMEOUT_MS && ms !== TASK_SIGTERM_GRACE_MS) {
            return startTimer(run, ms);
        }

        limits.set(ms, run);
        return startTimer(() => undefined, 0);
    }) as typeof setTimeout);
    return {
        set: () => [...limits.keys()],
        reach: (ms: number) => limits.get(ms)?.(),
        /** The task ended, so nothing may signal its process group any more. */
        ended: () => limits.clear(),
        /** Ends a task that still runs (SIGTERM, then the SIGKILL of the grace), and gives the timers back. */
        release: () => {
            limits.get(HELD_TIMEOUT_MS)?.();
            limits.get(TASK_SIGTERM_GRACE_MS)?.();
            timers.mockRestore();
        },
    };
}

describe("taskPath", () => {
    it("puts the checkout first, so a bare `tools` task resolves, and adds the system bin folders", () => {
        const repo = resolve(import.meta.dir, "../../..");
        expect(existsSync(join(repo, "tools"))).toBe(true);
        expect(taskPath("/usr/bin:/bin").split(":")).toEqual([repo, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
    });

    it("does not repeat a folder the inherited PATH already has", () => {
        expect(
            taskPath("/usr/sbin:/usr/bin")
                .split(":")
                .filter((dir) => dir === "/usr/sbin")
        ).toHaveLength(1);
    });
});

describe("runTask", () => {
    // skip.onWindows: runTask wraps the command in `sh -c` (Unix shell). On
    // Windows CI that yields exit 127 (110ms — the tree-kill/no-hang fix
    // works; this is a separate runTask Windows-portability gap, not a hang).
    it.skipIf(skip.onWindows)("times out a command that prints output but never exits", async () => {
        const logsDir = makeTempDir();
        const printed = join(makeTempDir(), "printed");
        const limits = heldLimits();
        const task: DaemonTask = {
            name: "hung-task",
            command: `echo work done; touch ${printed}; while :; do sleep 0.02; done`,
            every: "every 1 minute",
            retries: 0,
            enabled: true,
            timeoutMs: HELD_TIMEOUT_MS,
        };
        let result: RunResult;

        try {
            const running = runTask(task, 1, logsDir);
            expect(await waitForPath(printed, { timeoutMs: 60_000 })).toBe(true);
            limits.reach(HELD_TIMEOUT_MS);
            // Nobody reaches the second limit: the SIGTERM alone ends the shell and its children.
            result = await running;
            limits.ended();
        } finally {
            limits.release();
        }

        expect(result.exitCode).toBeNull();

        const log = readFileSync(result.logFile, "utf-8");
        expect(log).toContain("work done");
        expect(log).toContain('"timedOut":true');
    });

    // The usage poll releases its Codex homes on SIGTERM; the runner used to SIGKILL 500 ms later, and 123 of
    // 300 timed-out polls escalated to SIGKILL (2026-10-05..12). A cleanup inside the agreed budget must finish.
    // The two limits of the runner end when this test says so, and each step of the task says when it is done, so a
    // slow Mac cannot reach a limit first.
    it.skipIf(skip.onWindows)("waits for a SIGTERM cleanup, and kills it only when the grace is over", async () => {
        const logsDir = makeTempDir();
        const signals = makeTempDir();
        const step = (name: string) => join(signals, name);
        const appeared = async (name: string) => {
            expect(await waitForPath(step(name), { timeoutMs: 60_000 })).toBe(true);
        };
        const limits = heldLimits();
        const task: DaemonTask = {
            name: "slow-cleanup-task",
            command: [
                `trap 'touch ${step("cleaning")}; until [ -e ${step("finish")} ]; do sleep 0.02; done; echo cleaned; exit 0' TERM`,
                "echo ready",
                `touch ${step("ready")}`,
                "while :; do sleep 0.02; done",
            ].join("; "),
            every: "every 1 minute",
            retries: 0,
            enabled: true,
            timeoutMs: HELD_TIMEOUT_MS,
        };

        try {
            const running = runTask(task, 1, logsDir);
            await appeared("ready");
            expect(limits.set()).toEqual([HELD_TIMEOUT_MS]);
            limits.reach(HELD_TIMEOUT_MS);
            await appeared("cleaning");
            // The cleanup runs, and only the grace can end it.
            expect(limits.set()).toEqual([HELD_TIMEOUT_MS, TASK_SIGTERM_GRACE_MS]);
            writeFileSync(step("finish"), "");
            const result = await running;
            limits.ended();

            // Only stdout records: the meta record repeats the command, which contains both words.
            const stdout = readFileSync(result.logFile, "utf-8")
                .trim()
                .split("\n")
                .map((line) => SafeJSON.parse(line, { strict: true }) as { type: string; data?: string })
                .filter((record) => record.type === "stdout")
                .map((record) => record.data);
            expect(stdout).toEqual(["ready", "cleaned"]);
            expect(result.exitCode).toBeNull();
            expect(TASK_SIGTERM_GRACE_MS).toBeGreaterThan(TASK_SIGTERM_CLEANUP_MS);
        } finally {
            limits.release();
        }
    });

    // The vault refuses to remember or auto-allow a bun whose working folder changed after it started, and the
    // home folder changes every few seconds, so a task must start in a folder nothing writes into.
    it.skipIf(skip.onWindows)("hands the run's extra env (the power decision) to the child", async () => {
        const logsDir = makeTempDir();
        const task: DaemonTask = {
            name: "env-task",
            command: 'printf "%s" "$GT_POWER_DECIDED"',
            every: "every 1 minute",
            retries: 0,
            enabled: true,
        };

        const result = await runTask(task, 1, logsDir, {
            reason: "scheduled",
            priority: "normal",
            env: { GT_POWER_DECIDED: "daemon.env-task@1765000000000" },
        });

        expect(result.exitCode).toBe(0);
        expect(stdoutOf(result.logFile)).toEqual(["daemon.env-task@1765000000000"]);
    });

    it.skipIf(skip.onWindows)("tells a task its name and how often it runs", async () => {
        const task: DaemonTask = {
            name: "work-intake",
            command: 'echo "$GENESIS_TOOLS_TASK, $GENESIS_TOOLS_TASK_EVERY"',
            every: "every 30 minutes",
            retries: 0,
            enabled: true,
        };

        const result = await runTask(task, 1, makeTempDir());

        expect(stdoutOf(result.logFile)).toEqual(["work-intake, every 30 minutes"]);
    });

    it.skipIf(skip.onWindows)("starts every task in the daemon's own empty working folder", async () => {
        const logsDir = makeTempDir();
        const task: DaemonTask = {
            name: "cwd-task",
            command: "pwd -P",
            every: "every 1 minute",
            retries: 0,
            enabled: true,
        };

        const result = await runTask(task, 1, logsDir);

        const stdout = stdoutOf(result.logFile);
        expect(result.exitCode).toBe(0);
        expect(stdout).toHaveLength(1);
        expect(stdout[0]?.startsWith(`${realpathSync(taskWorkingDir())}/cwd-task-`)).toBe(true);
        // An empty run folder is removed after the run.
        expect(readdirSync(taskWorkingDir())).toEqual([]);
    });

    it.skipIf(skip.onWindows)("a file one run writes never reaches the next run's working folder", async () => {
        const logsDir = makeTempDir();
        const writer: DaemonTask = {
            name: "writer-task",
            command: "touch marker && pwd -P",
            every: "every 1 minute",
            retries: 0,
            enabled: true,
        };
        const reader: DaemonTask = { ...writer, command: "ls -A && pwd -P" };

        const first = await runTask(writer, 1, logsDir);
        const second = await runTask(reader, 1, logsDir);
        const [firstDir] = stdoutOf(first.logFile);
        const secondOut = stdoutOf(second.logFile);

        expect(second.exitCode).toBe(0);
        // `ls -A` printed nothing, so the only line is the folder, and it is not the first run's.
        expect(secondOut).toHaveLength(1);
        expect(secondOut[0]).not.toBe(firstDir);
        // The writer's file stays where it wrote it; the reader's empty folder is gone.
        expect(readdirSync(firstDir ?? "")).toEqual(["marker"]);
        expect(existsSync(secondOut[0] ?? "")).toBe(false);
        rmSync(firstDir ?? "", { recursive: true, force: true });
    });
});

function stdoutOf(logFile: string): (string | undefined)[] {
    return readFileSync(logFile, "utf-8")
        .trim()
        .split("\n")
        .map((line) => SafeJSON.parse(line, { strict: true }) as { type: string; data?: string })
        .filter((record) => record.type === "stdout")
        .map((record) => record.data);
}

describe("taskArgv", () => {
    it("runs low under background QoS, normal as the daemon runs, and high out of background", () => {
        const macos = { perl: true, taskpolicy: true };
        expect(taskArgv("echo hi", "low", macos)).toEqual(["/usr/sbin/taskpolicy", "-b", "sh", "-c", "echo hi"]);
        expect(taskArgv("echo hi", "normal", macos)).toEqual(["sh", "-c", "echo hi"]);
        expect(taskArgv("echo hi", "high", macos).slice(0, 2)).toEqual(["/usr/bin/perl", "-e"]);
        expect(taskArgv("echo hi", "high", macos).slice(3)).toEqual(["sh", "-c", "echo hi"]);
        expect(taskArgv("echo hi", "high", { perl: false, taskpolicy: true })).toEqual(["sh", "-c", "echo hi"]);
    });

    it("runs low as normal where taskpolicy does not exist, so a Linux task does not fail with ENOENT", () => {
        expect(taskArgv("echo hi", "low", { perl: true, taskpolicy: false })).toEqual(["sh", "-c", "echo hi"]);
    });

    it("offers no darwin wrapper off macOS, so a Linux perl never runs the darwin setpriority call", () => {
        const linux = priorityToolsOnDisk("linux");
        expect(linux).toEqual({ perl: false, taskpolicy: false });
        expect(taskArgv("echo hi", "high", linux)).toEqual(["sh", "-c", "echo hi"]);
        expect(taskArgv("echo hi", "low", linux)).toEqual(["sh", "-c", "echo hi"]);
    });

    it.skipIf(process.platform !== "darwin")(
        "a high task started from a background process is not throttled, a low one is",
        async () => {
            // A daemon from a Background plist (before Standard); `taskpolicy -b` puts this parent in the same state.
            // The state itself (PRIO_DARWIN_PROCESS: 1 is background), never the PRI of `ps`: the scheduler lowers that one
            // on a busy Mac.
            const state = "/usr/bin/perl -e 'print getpriority(4, 0)'";
            const throttled = async (priority: "high" | "low"): Promise<string> => {
                const proc = Bun.spawn(["/usr/sbin/taskpolicy", "-b", ...taskArgv(state, priority)], {
                    env: process.env,
                    stdout: "pipe",
                    stderr: "pipe",
                });
                const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
                return stdout;
            };

            expect(await Promise.all([throttled("low"), throttled("high")])).toEqual(["1", "0"]);
        },
        20_000
    );
});

describe("run log meta", () => {
    it("records why the run happened, its priority and the slot it stands in for", async () => {
        const logsBaseDir = makeTempDir();
        const task: DaemonTask = {
            name: "meta-task",
            command: "true",
            every: "every day at 03:00",
            retries: 0,
            enabled: true,
        };
        const result = await runTask(task, 1, logsBaseDir, {
            reason: "catch-up",
            // Not `low`: a busy Mac hardly runs a background process, and this test is about the record.
            priority: "high",
            scheduledFor: new Date("2026-10-12T01:00:00.000Z"),
        });
        const meta = SafeJSON.parse(readFileSync(result.logFile, "utf8").split("\n")[0] ?? "{}", { strict: true });

        expect(meta).toMatchObject({
            type: "meta",
            reason: "catch-up",
            priority: "high",
            scheduledFor: "2026-10-12T01:00:00.000Z",
        });
        expect(result.exitCode).toBe(0);
    });

    // D28 (2026-11-18): the build purge is tuned by what each run costs, so the exit record carries it.
    it.skipIf(skip.onWindows)("records the CPU of the run, the children it waited for included", async () => {
        const logsBaseDir = makeTempDir();
        // The child burns 200 ms of its own CPU (not of wall time, which a busy machine stretches), at most 10 s, and
        // prints what it measured; the run's record must hold at least that much.
        const script =
            "const end = Date.now() + 10000; const cpu = () => process.cpuUsage(); " +
            "while ((cpu().user + cpu().system) / 1000 < 200 && Date.now() < end) {} " +
            "console.log(Math.floor((cpu().user + cpu().system) / 1000));";
        const task: DaemonTask = {
            name: "cost-task",
            command: `${shellQuote(process.execPath)} -e ${shellQuote(script)}; true`,
            every: "every 1 hour",
            retries: 0,
            enabled: true,
        };
        const result = await runTask(task, 1, logsBaseDir);
        const lines = readFileSync(result.logFile, "utf8").trim().split("\n");
        const exit = SafeJSON.parse(lines.at(-1) ?? "{}", { strict: true });

        const childCpuMs = Number(stdoutOf(result.logFile)[0]);

        expect(exit.type).toBe("exit");
        expect(childCpuMs).toBeGreaterThanOrEqual(200);
        expect(exit.usage.cpuMs).toBeGreaterThanOrEqual(childCpuMs - 5);
        expect(exit.usage.wallMs).toBeGreaterThan(0);
        // duration_ms is rounded to a whole millisecond, wallMs is not.
        expect(exit.usage.wallMs).toBeLessThan(result.duration_ms + 1);
        expect(exit.usage.cpuMs).toBeCloseTo(exit.usage.userMs + exit.usage.systemMs, 3);
        expect(exit.usage.maxRssMb).toBeGreaterThan(0);
        expect(result.usage).toEqual(exit.usage);
    });

    it("keeps the microseconds of the CPU times and the fraction of the wall time", () => {
        // Bun's rusage is in microseconds and bytes; whole milliseconds would read 1234, 2, 1236 and 12.
        const raw: Bun.ResourceUsage = {
            contextSwitches: { voluntary: 0, involuntary: 0 },
            cpuTime: { user: 1_234_567, system: 2_001, total: 1_236_568 },
            maxRSS: 3 * 1_048_576,
            messages: { sent: 0, received: 0 },
            ops: { in: 0, out: 0 },
            shmSize: 0,
            signalCount: 0,
            swapCount: 0,
        };

        expect(runUsage(raw, 12.3456)).toEqual({
            userMs: 1234.567,
            systemMs: 2.001,
            cpuMs: 1236.568,
            maxRssMb: 3,
            wallMs: 12.346,
        });
        expect(runUsage(undefined, 1)).toBeUndefined();
    });

    it.skipIf(skip.onWindows)(
        "logs the process's own lifetime, without the wait for a pipe a child keeps open",
        async () => {
            const logsBaseDir = makeTempDir();
            // The shell exits at once, while a child keeps stdout open until this test's folder is gone: the runner waits
            // its drain grace for the pipe, which duration_ms holds and wallMs must not.
            const held = makeTempDir();
            const task: DaemonTask = {
                name: "drain-task",
                command: `(while [ -d ${held} ]; do sleep 0.02; done) & exit 0`,
                every: "every 1 hour",
                retries: 0,
                enabled: true,
            };
            const result = await runTask(task, 1, logsBaseDir);

            expect(result.exitCode).toBe(0);
            expect(result.usage?.wallMs).toBeDefined();
            expect(result.duration_ms - (result.usage?.wallMs ?? 0)).toBeGreaterThanOrEqual(200);
        }
    );

    it.skipIf(skip.onWindows)("runs a task whose name fills a whole path component", async () => {
        const logsBaseDir = makeTempDir();
        const task: DaemonTask = {
            name: "n".repeat(250),
            command: "pwd",
            every: "every 1 hour",
            retries: 0,
            enabled: true,
        };
        const result = await runTask(task, 1, logsBaseDir);

        expect(result.exitCode).toBe(0);
        expect(stdoutOf(result.logFile)[0]).toContain(`/${"n".repeat(64)}-${result.runId}-`);
        expect(readdirSync(taskWorkingDir())).toEqual([]);
    });
});
