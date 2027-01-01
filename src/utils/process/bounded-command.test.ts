import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { type BoundedCommandResult, boundedCommand } from "./bounded-command";
import { CHILD_DEADLINE_EXIT, childDeadlineTermination } from "./child-deadline";
import { noteChild, withChildren } from "./child-scope";

let dir: string | undefined;
let survivor: number | undefined;

afterEach(() => {
    if (survivor && isProcessAlive(survivor)) {
        // pid-verified: the sleep this test started and recorded itself, still running.
        process.kill(survivor, "SIGKILL");
    }

    if (dir) {
        rmSync(dir, { recursive: true, force: true });
    }

    survivor = undefined;
    dir = undefined;
});

/**
 * A SIGKILLed orphan stays a zombie until init reaps it, and `kill(pid, 0)` still succeeds on a zombie.
 * CI 2026-10-09 failed 3 of 20 runs on exactly that: the descendant was dead, its reaper had not run yet.
 */
function isRunning(pid: number): boolean {
    if (!isProcessAlive(pid)) {
        return false;
    }

    const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { env: process.env })
        .stdout.toString()
        .trim();

    return state !== "" && !state.startsWith("Z");
}

async function stopsRunningWithin(pid: number, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (isRunning(pid)) {
        if (Date.now() >= deadline) {
            return false;
        }

        await Bun.sleep(25);
    }

    return true;
}

/**
 * Runs `script` (which must write its TERM-ignoring descendant's pid to the given file) until that
 * descendant got going before the deadline. A loaded machine can start the shell after a 150 ms
 * deadline already fired; then nothing was ever created, and the run is repeated with a longer one.
 */
async function runWithDescendant(
    script: (pidFile: string) => string
): Promise<{ result: BoundedCommandResult; pid: number }> {
    dir = mkdtempSync(join(tmpdir(), "bounded-command-"));

    for (const timeoutMs of [150, 600, 2000]) {
        const pidFile = join(dir, `descendant-${timeoutMs}.pid`);
        const result = await boundedCommand({ command: ["sh", "-c", script(pidFile)], timeoutMs });

        if (existsSync(pidFile)) {
            survivor = Number(readFileSync(pidFile, "utf8").trim());
            return { result, pid: survivor };
        }
    }

    throw new Error("The descendant never started, even with a 2 s deadline.");
}

test("a deadline kills a TERM-ignoring descendant even after the group leader exited", async () => {
    const { result, pid } = await runWithDescendant(
        (pidFile) => `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 5' & wait`
    );

    expect(result.error?.code).toBe("ETIMEDOUT");
    expect(await stopsRunningWithin(pid, 2000)).toBe(true);
}, 10_000);

// Regression test: "close" cleared the SIGKILL escalation, so a descendant that ignored SIGTERM and did not hold our pipes outlived its deadline.
test("a deadline kills a TERM-ignoring descendant that let go of our pipes", async () => {
    const { result, pid } = await runWithDescendant(
        (pidFile) => `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 5' </dev/null >/dev/null 2>&1 & wait`
    );

    expect(result.error?.code).toBe("ETIMEDOUT");
    expect(await stopsRunningWithin(pid, 2000)).toBe(true);
}, 10_000);

test("streams both output channels while preserving the captured result", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const result = await boundedCommand({
        command: [
            process.execPath,
            "-e",
            'process.stdout.write("one"); process.stderr.write("warning"); setTimeout(() => { process.stdout.write("two"); }, 100);',
        ],
        timeoutMs: 2000,
        onStdout: (chunk) => {
            stdout.push(Buffer.from(chunk).toString());
        },
        onStderr: (chunk) => {
            stderr.push(Buffer.from(chunk).toString());
        },
    });
    expect(result.status).toBe(0);
    expect(result.error).toBeUndefined();
    expect(stdout.join("")).toBe("onetwo");
    expect(stderr.join("")).toBe("warning");
    expect(result.stdout).toBe(stdout.join(""));
    expect(result.stderr).toBe(stderr.join(""));
});

test("a streaming callback failure terminates the command instead of escaping its event handler", async () => {
    const result = await boundedCommand({
        command: [process.execPath, "-e", 'console.log("ready"); setTimeout(() => {}, 5000);'],
        timeoutMs: 2000,
        onStdout: () => {
            throw new Error("fixture output failure");
        },
    });
    expect(result.error?.message).toBe("fixture output failure");
    expect(result.stdout).toContain("ready");
});

test("a start listener that throws ends the child before the caller hears of it", async () => {
    let pid = 0;
    const result = await withChildren(
        (started) => {
            pid = started;
            throw new Error("fixture start failure");
        },
        () => boundedCommand({ command: ["/bin/sleep", "5"], timeoutMs: 4000 })
    );
    survivor = pid;

    expect(result.error?.message).toBe("fixture start failure");
    expect(result.signal).not.toBeNull();
    expect(await stopsRunningWithin(pid, 2000)).toBe(true);
});

test("a program that nobody could write down does not go on alone, whoever started it", async () => {
    const child = Bun.spawn(["/bin/sleep", "5"], { env: process.env });
    survivor = child.pid;
    const noted = withChildren(
        () => {
            throw new Error("fixture start failure");
        },
        async () => noteChild(child.pid)
    );

    await expect(noted).rejects.toThrow("fixture start failure");
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
});

test("the child-deadline watchdog's kill statuses read as cut short; an ordinary exit does not", async () => {
    const killed = await boundedCommand({ command: ["/bin/sh", "-c", "kill -9 $$"], timeoutMs: 10_000 });
    const finished = await boundedCommand({ command: ["/bin/sh", "-c", "exit 3"], timeoutMs: 10_000 });

    // The wrapped child's SIGKILL arrives as exit 137, with no signal on the result.
    expect({ status: killed.status, signal: killed.signal }).toEqual({ status: 137, signal: null });
    expect(childDeadlineTermination(killed.status)).toBe("it was killed by signal 9");
    expect(childDeadlineTermination(CHILD_DEADLINE_EXIT)).toBe("the child deadline killed it");
    expect(childDeadlineTermination(finished.status)).toBeNull();
    expect(childDeadlineTermination(null)).toBeNull();
});
