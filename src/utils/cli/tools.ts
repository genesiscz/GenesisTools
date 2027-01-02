import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal, mayStartChild, noteChild } from "@genesiscz/utils/process/child-scope";
import { namedBunExecPath } from "./bun-link";
import { DETACHED_ENV } from "./detached";
import type { ExecResult } from "./executor";

/**
 * This checkout's `tools` entrypoint, by absolute path. A bare `tools` resolves off $PATH to the main checkout,
 * so a worktree would run the main branch's code; a shell line that starts a tool uses this path instead.
 */
export function toolsEntrypoint(): string {
    return getToolsPath();
}

function getToolsPath(): string {
    return resolve(moduleDir(import.meta), "../../../tools");
}

export interface RunToolOptions {
    timeout?: number;
    env?: Record<string, string>;
    cwd?: string;
    /** Written to the child's stdin, then closed. Without it stdin is closed from the start. */
    stdin?: string;
    /** Ends the child (its whole process group) the way the timeout does, with `timedOut` set. */
    signal?: AbortSignal;
    /** Keeps at most this many bytes of each stream; past it the child is stopped and `truncated` is set. */
    maxOutputBytes?: number;
}

export interface CollectedOutput {
    stdout: string;
    stderr: string;
    exitCode: number;
    timedOut: boolean;
    /** Set when a stream passed `maxBytes`: the output is cut there and the child was stopped. */
    truncated?: boolean;
}

/** How long a killed child gets to close its pipes before its output is given up. */
const KILL_GRACE_MS = 1000;

/**
 * The work's value, or `"deadline"` once `ms` pass or `signal` aborts. The timer and the listener
 * are cleared however the race ends, a rejection included: a stream that errors must not leave a
 * timer holding the process open for the rest of the timeout.
 */
async function within<T>(work: Promise<T>, ms: number | undefined, signal?: AbortSignal): Promise<T | "deadline"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const expired = new Promise<"deadline">((resolve) => {
        if (ms !== undefined) {
            timer = setTimeout(() => resolve("deadline"), ms);
        }

        if (signal) {
            onAbort = () => resolve("deadline");

            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener("abort", onAbort, { once: true });
            }
        }
    });

    try {
        return await Promise.race([work, expired]);
    } finally {
        clearTimeout(timer);

        if (onAbort) {
            signal?.removeEventListener("abort", onAbort);
        }
    }
}

/**
 * A stream's text, keeping at most `maxBytes` of it. Past the cap it stops reading, cancels the
 * stream (the writer then gets EPIPE) and calls `onCap`, so a chatty child cannot grow memory.
 */
async function readCapped(
    stream: ReadableStream<Uint8Array>,
    maxBytes: number | undefined,
    onCap: () => void
): Promise<string> {
    if (maxBytes === undefined) {
        return new Response(stream).text();
    }

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            const room = maxBytes - size;

            if (value.byteLength > room) {
                chunks.push(value.subarray(0, room));
                onCap();
                reader.cancel().catch((error) => logger.debug({ error }, "cancelling a capped output stream failed"));
                break;
            }

            chunks.push(value);
            size += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }

    // `stream: true` holds back an incomplete trailing character, so a cut inside one never adds a U+FFFD
    // (3 bytes) and the text stays within the cap.
    return new TextDecoder().decode(Buffer.concat(chunks), { stream: true });
}

/** Signals the process group our detached child leads; an ended group is logged, not an error. */
function signalGroup(groupId: number, signal: NodeJS.Signals): void {
    try {
        // pid-verified: the pid of our own retained child, spawned detached as its group's leader; a group id is not reissued while a member lives.
        process.kill(-groupId, signal);
    } catch (error) {
        logger.debug({ error, groupId, signal }, "timed-out child group already ended");
    }
}

/**
 * A piped child's output and exit code, bounded by `deadlineMs` when given. On the deadline (or
 * when `signal` aborts) the child is killed and its output is kept if the pipes close within a
 * short grace. They may never close: a grandchild the kill did not reach (the `tools` wrapper's
 * own child, `claude` under `tools claude run`) holds them for as long as it lives, so the call
 * returns anyway, with empty output, instead of waiting on it. With `maxBytes`, a stream that
 * passes the cap is cut there and the child is stopped; the result then says `truncated`.
 */
export async function collectOutput(
    proc: {
        stdout: ReadableStream<Uint8Array>;
        stderr: ReadableStream<Uint8Array>;
        exited: Promise<number>;
        kill(signal?: NodeJS.Signals): void;
        readonly pid?: number;
        readonly exitCode: number | null;
        readonly signalCode: NodeJS.Signals | null;
    },
    deadlineMs?: number,
    /**
     * `group`: the child was spawned `detached`, as the leader of its own process group, so the
     * deadline signals the WHOLE group. Killing the leader alone left a grandchild (the agent under
     * `tools claude run`) running and changing files after the caller had reported exit 124.
     * `graceMs`: how long the pipes get to close after each signal.
     */
    {
        group = false,
        graceMs = KILL_GRACE_MS,
        signal,
        maxBytes,
    }: { group?: boolean; graceMs?: number; signal?: AbortSignal; maxBytes?: number } = {}
): Promise<CollectedOutput> {
    // The group is signalled by its id even when the leader is gone: it may have exited before the
    // deadline or on the SIGTERM, while a member that still holds the pipes must not outlive the
    // deadline. The id stays ours while any member lives, and an ended group only logs.
    const terminate = (signal: NodeJS.Signals) => {
        if (group && proc.pid !== undefined) {
            signalGroup(proc.pid, signal);
            return;
        }

        proc.kill(signal);
    };
    let truncated = false;
    let capReached: () => void = () => undefined;
    const capped = new Promise<"cap">((resolve) => {
        capReached = () => resolve("cap");
    });
    const onCap = () => {
        if (!truncated) {
            truncated = true;
            terminate("SIGTERM");
            capReached();
        }
    };
    const stdoutRead = readCapped(proc.stdout, maxBytes, onCap);
    const stderrRead = readCapped(proc.stderr, maxBytes, onCap);
    const collected = Promise.all([stdoutRead, stderrRead, proc.exited]);
    const finished = ([stdout, stderr, exitCode]: [string, string, number]): CollectedOutput => ({
        stdout,
        stderr,
        exitCode,
        timedOut: false,
        ...(truncated ? { truncated: true } : {}),
    });

    if (!deadlineMs && !signal && maxBytes === undefined) {
        return finished(await collected);
    }

    const first = await Promise.race([within(collected, deadlineMs || undefined, signal), capped]);

    if (first === "cap") {
        // Past the cap the child got SIGTERM: it has its own grace, then SIGKILL, then the call returns
        // with what was read, whether or not a member still holds the pipes.
        const afterTerm = await within(collected, graceMs);

        if (afterTerm !== "deadline") {
            return finished(afterTerm);
        }

        terminate("SIGKILL");
        const afterKill = await within(collected, graceMs);

        if (afterKill !== "deadline") {
            return finished(afterKill);
        }

        const settled = async (read: Promise<string>) => {
            const value = await within(read, 0);
            return value === "deadline" ? "" : value;
        };
        return {
            stdout: await settled(stdoutRead),
            stderr: await settled(stderrRead),
            exitCode: 137,
            timedOut: false,
            truncated: true,
        };
    }

    if (first !== "deadline") {
        return finished(first);
    }

    terminate("SIGTERM");
    const late = await within(collected, graceMs);

    if (late === "deadline") {
        // Still holding the pipes after SIGTERM: escalate, and stop waiting on it either way.
        terminate("SIGKILL");
        return { stdout: "", stderr: "", exitCode: 124, timedOut: true };
    }

    return { stdout: late[0], stderr: late[1], exitCode: 124, timedOut: true };
}

/**
 * The error of a tool start whose working folder is missing. Bun reports it as `ENOENT … posix_spawn '<program>'`,
 * which names the launcher although the launcher exists; this one names the folder.
 */
export class MissingWorkingFolderError extends Error {
    readonly code = "ENOENT";

    constructor(
        readonly path: string,
        cause: unknown
    ) {
        super(
            `the working folder ${path} does not exist, so the tool could not start (${cause instanceof Error ? cause.message : String(cause)})`,
            { cause }
        );
        this.name = "MissingWorkingFolderError";
    }
}

function isEnoent(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Runs one spawn of a tool in `cwd`. When Bun throws ENOENT and the folder is gone, the error names the folder
 * (`MissingWorkingFolderError`); any other error passes as it is.
 */
function spawnInFolder<T>(cwd: string, spawn: (cwd: string) => T): T {
    try {
        return spawn(cwd);
    } catch (error) {
        if (isEnoent(error) && !existsSync(cwd)) {
            throw new MissingWorkingFolderError(cwd, error);
        }

        throw error;
    }
}

/**
 * Spawn a GenesisTools tool and capture its output.
 * Usage: `execTool(["claude", "usage"])` runs `tools claude usage`
 */
export async function execTool(args: string[], options?: RunToolOptions): Promise<ExecResult> {
    mayStartChild();
    const signal = loadSignal(options?.signal);
    // Only a bounded run gets its own process group, so its deadline (or abort) can end everything
    // it started. An unbounded run stays in the caller's group and still gets the caller's Ctrl-C.
    // An output cap counts: past it the child is stopped, and so must everything it started.
    const bounded = options?.timeout !== undefined || signal !== undefined || options?.maxOutputBytes !== undefined;
    const proc = spawnInFolder(options?.cwd ?? process.cwd(), (cwd) =>
        Bun.spawn([namedBunExecPath("tools"), "run", getToolsPath(), ...args], {
            cwd,
            stdin: options?.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
            stdout: "pipe",
            stderr: "pipe",
            env: { ...env.getProcessEnv(), ...options?.env },
            detached: bounded,
        })
    );
    noteChild(proc.pid);
    const { stdout, stderr, exitCode, timedOut, truncated } = await collectOutput(proc, options?.timeout, {
        group: bounded,
        signal,
        maxBytes: options?.maxOutputBytes,
    });

    return {
        success: exitCode === 0,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode,
        ...(timedOut ? { timedOut: true } : {}),
        ...(truncated ? { truncated: true } : {}),
    };
}

export interface DetachedToolOptions extends Omit<RunToolOptions, "timeout"> {
    /**
     * Start the tool through `sh -c '("$@" &)'`: the subshell backgrounds it and exits, so the tool is a child of
     * launchd before this call returns. An agent harness that kills the caller's whole process tree when its shell
     * call ends (Claude Code's Bash tool does) then cannot reach it. The returned pid is the shell's. POSIX only;
     * Windows starts the tool directly.
     */
    reparent?: boolean;
}

/**
 * Start a GenesisTools tool detached and return at once, e.g. a dashboard server that must outlive
 * the caller. Resolved like `execTool`, so a worktree runs its own code, not the main checkout's.
 */
export function spawnToolDetached(args: string[], options?: DetachedToolOptions): number {
    const command = [namedBunExecPath("tools"), "run", getToolsPath(), ...args];
    const argv =
        options?.reparent && process.platform !== "win32" ? ["/bin/sh", "-c", '("$@" &)', "sh", ...command] : command;
    const proc = spawnInFolder(options?.cwd ?? process.cwd(), (cwd) =>
        Bun.spawn(argv, {
            cwd,
            stdio: ["ignore", "ignore", "ignore"],
            // The `tools` wrapper skips its orphan watchdog for this start.
            env: { ...env.getProcessEnv(), ...options?.env, [DETACHED_ENV]: "1" },
            detached: true,
        })
    );
    proc.unref();
    return proc.pid;
}

/**
 * Spawn a GenesisTools tool with inherited stdio (interactive).
 * Usage: `execToolInteractive(["telegram-bot", "configure"])`
 */
export async function execToolInteractive(
    args: string[],
    options?: Omit<RunToolOptions, "timeout">
): Promise<ExecResult> {
    mayStartChild();
    const proc = spawnInFolder(options?.cwd ?? process.cwd(), (cwd) =>
        Bun.spawn([namedBunExecPath("tools"), "run", getToolsPath(), ...args], {
            cwd,
            stdio: ["inherit", "inherit", "inherit"],
            env: { ...env.getProcessEnv(), ...options?.env },
        })
    );
    noteChild(proc.pid);

    const exitCode = await proc.exited;

    return {
        success: exitCode === 0,
        stdout: "",
        stderr: "",
        exitCode,
    };
}
