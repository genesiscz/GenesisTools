import { openSync, statSync } from "node:fs";
import { jsonlPath, workerLogPath } from "@app/task/lib/paths";
import type { TaskRunMode } from "@app/task/types";
import { env } from "@genesiscz/utils/env";
import { readJsonlFile } from "@genesiscz/utils/log-session/jsonl-reader";
import type { JsonlExitRecord } from "@genesiscz/utils/log-session/types";
import { logger } from "@genesiscz/utils/logger";

const WORKER_ENV = "TASK_RUN_WORKER";

export function isDetachedRunWorker(): boolean {
    return env.task.isDetachedWorker();
}

export function shouldSuperviseDetachedRun(): boolean {
    // Foreground CI/agents: stdin may be piped but stdout is still a TTY — run
    // in-process so output streams through. Background `tools task run &` with
    // redirects typically has neither stdin nor stdout attached to a TTY.
    return !process.stdin.isTTY && !process.stdout.isTTY && !isDetachedRunWorker();
}

function findExitRecord(records: Awaited<ReturnType<typeof readJsonlFile>>): JsonlExitRecord | undefined {
    return records.find(
        (record): record is JsonlExitRecord =>
            record.type === "exit" && typeof (record as JsonlExitRecord).code === "number"
    );
}

/**
 * Waits for the session's exit record, which carries the same code and duration `get` reads. It ends with an
 * error when `signal` aborts; without one it waits as long as the caller does.
 */
export async function pollSessionExit(session: string, pollMs = 50, signal?: AbortSignal): Promise<JsonlExitRecord> {
    const path = jsonlPath(session);

    for (;;) {
        signal?.throwIfAborted();
        const records = await readJsonlFile(path);
        const exit = findExitRecord(records);
        if (exit) {
            return exit;
        }

        await Bun.sleep(pollMs);
    }
}

export type DetachedRunOutcome =
    | { kind: "exit"; exit: JsonlExitRecord }
    | { kind: "worker-lost"; workerExitCode: number };

/**
 * Waits for the detached worker's run to end. A worker that ends without leaving an exit record (it died before
 * the command started, or was killed) is reported as lost, so the caller does not poll a session that never ends.
 */
export async function superviseDetachedRun(opts: {
    session: string;
    workerExited: Promise<number>;
    pollMs?: number;
}): Promise<DetachedRunOutcome> {
    const stopPolling = new AbortController();
    const polled = pollSessionExit(opts.session, opts.pollMs, stopPolling.signal).then(
        (exit): DetachedRunOutcome => ({ kind: "exit", exit })
    );
    const ended = opts.workerExited.then(async (workerExitCode): Promise<DetachedRunOutcome> => {
        // The worker writes its exit record before it ends, so read once more: a fast finish is not a loss.
        const exit = findExitRecord(await readJsonlFile(jsonlPath(opts.session)));

        return exit ? { kind: "exit", exit } : { kind: "worker-lost", workerExitCode };
    });

    try {
        return await Promise.race([polled, ended]);
    } finally {
        stopPolling.abort();
        polled.catch((err) => logger.debug({ err, session: opts.session }, "task: stopped polling for the run's exit"));
    }
}

const WORKER_LOG_HINT_BYTES = 4096;
const WORKER_LOG_HINT_CHARS = 300;

async function lastWorkerLogLine(session: string): Promise<string | null> {
    const path = workerLogPath(session);

    try {
        const size = statSync(path).size;
        const tail = await Bun.file(path)
            .slice(Math.max(0, size - WORKER_LOG_HINT_BYTES))
            .text();
        const last = tail
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .pop();

        return last ? last.slice(0, WORKER_LOG_HINT_CHARS) : null;
    } catch (err) {
        logger.debug({ err, path }, "task: no worker log to quote");

        return null;
    }
}

/** One line that says why a lost worker's run has no exit, with the last line the worker itself printed. */
export async function describeLostWorker(opts: {
    session: string;
    workerExitCode: number;
    commandStarted: boolean;
}): Promise<string> {
    const what = opts.commandStarted ? "before it recorded the command's exit" : "before the command started";
    const last = await lastWorkerLogLine(opts.session);
    const hint = last ? `: ${last}` : ` (worker output: ${workerLogPath(opts.session)})`;

    return `the run worker exited with code ${opts.workerExitCode} ${what}${hint}`;
}

function buildWorkerCmdPrefix(toolsEntry: string): string[] {
    if (/[/\\]task[/\\]index\.tsx?$/i.test(toolsEntry)) {
        return [process.execPath, toolsEntry];
    }

    return [process.execPath, toolsEntry, "task"];
}

export function spawnDetachedRunWorker(opts: {
    toolsEntry: string;
    session: string;
    command: string[];
    mode: TaskRunMode;
    forceTty?: boolean;
    forceNoTty?: boolean;
}): ReturnType<typeof Bun.spawn> {
    const cmd = [...buildWorkerCmdPrefix(opts.toolsEntry), "run", "--session", opts.session];

    if (opts.forceTty) {
        cmd.push("--tty");
    } else if (opts.forceNoTty || opts.mode === "pipe") {
        cmd.push("--no-tty");
    }

    cmd.push("--", ...opts.command);

    // Not the session .log: OrderedCaptureWriter already mirrors every captured line there, so
    // pointing the worker's own stdout at the same file writes every line a second time.
    const logFd = openSync(workerLogPath(opts.session), "a");

    return Bun.spawn({
        cmd,
        env: { ...env.getProcessEnv(), [WORKER_ENV]: "1" },
        cwd: process.cwd(),
        stdin: "ignore",
        stdout: logFd,
        stderr: logFd,
        detached: true,
    });
}
