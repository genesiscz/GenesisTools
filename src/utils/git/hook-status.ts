import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseStatusPorcelainV2Z, STATUS_PORCELAIN_ARGS, type StatusSummary } from "./porcelain";

/** What one Git read cost: the CPU of its children, its wall time and the number of Git processes. */
export interface GitReadCost {
    cpuMs: number;
    wallMs: number;
    spawns: number;
}

/** A Git read that says why it failed, never an empty answer for a failure. */
export type GitRead<T> =
    | { ok: true; value: T; cost: GitReadCost }
    | { ok: false; reason: "timeout" | "exit" | "spawn"; detail: string; cost: GitReadCost };

/** The default deadline of one Git process of the hook (the same as the hook's own `GIT_TIMEOUT_MS`). */
export const HOOK_GIT_TIMEOUT_MS = 5_000;
const MAX_BUFFER = 64_000_000;
/** What the async reads keep of Git's stderr: enough for a message, never a flood. */
const MAX_STDERR_BYTES = 64 * 1024;

/**
 * A child's stream as text, read up to `maxBytes`. Past the limit the stream is cancelled and `over` is true, so a
 * caller reports a failure instead of buffering whatever Git printed before its deadline.
 */
export async function readStreamCapped(
    stream: ReadableStream<Uint8Array>,
    maxBytes: number
): Promise<{ text: string; over: boolean }> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            return { text: Buffer.concat(chunks).toString("utf8"), over: false };
        }

        size += value.byteLength;

        if (size > maxBytes) {
            await reader.cancel();
            return { text: Buffer.concat(chunks).toString("utf8"), over: true };
        }

        chunks.push(value);
    }
}

/**
 * The one argument list of the hook's status read. `pathspecs` are appended after `--`.
 *
 * `--no-optional-locks`: without it a status read holds `.git/index.lock`, and a commit of another session in the same
 * checkout fails. The price: a file with a new mtime and the same content is compared again on each read, until a commit
 * or a plain `git status` writes the index.
 * `--no-renames` keeps the before-state lookup keyed by the path as it was when a command began. `core.preloadIndex=false`
 * stats the index on one thread: the same answer for a third of the CPU on this Mac. `--no-ahead-behind`: neither hook
 * uses upstream commit counts.
 */
export function hookStatusArgs(options: { trackedOnly?: boolean; pathspecs?: readonly string[] } = {}): string[] {
    const args = [
        "--no-optional-locks",
        "-c",
        "core.preloadIndex=false",
        ...STATUS_PORCELAIN_ARGS,
        "--no-renames",
        "--no-ahead-behind",
        ...(options.trackedOnly ? ["--untracked-files=no"] : []),
    ];

    if (options.pathspecs && options.pathspecs.length > 0) {
        args.push("--", ...options.pathspecs);
    }

    return args;
}

/**
 * Runs one Git process synchronously. The exit codes in `answers` are answers (0 and 1 by default: `config --get` says
 * "unset" with 1); anything else is a failure with its reason. A status read passes `[0]`: it never exits 1 for a dirty tree.
 */
export function runGitSync(
    root: string,
    args: readonly string[],
    timeoutMs = HOOK_GIT_TIMEOUT_MS,
    answers: readonly number[] = [0, 1]
): GitRead<string> {
    const started = performance.now();
    let run: ReturnType<typeof Bun.spawnSync>;

    try {
        run = Bun.spawnSync(["git", "-C", root, ...args], {
            stdout: "pipe",
            stderr: "pipe",
            timeout: timeoutMs,
            maxBuffer: MAX_BUFFER,
        });
    } catch (error) {
        return {
            ok: false,
            reason: "spawn",
            detail: String(error),
            cost: { cpuMs: 0, wallMs: performance.now() - started, spawns: 1 },
        };
    }

    const cost: GitReadCost = {
        cpuMs: Number(run.resourceUsage?.cpuTime.total ?? 0n) / 1000,
        wallMs: performance.now() - started,
        spawns: 1,
    };

    if (run.exitedDueToTimeout) {
        return { ok: false, reason: "timeout", detail: `git did not finish within ${timeoutMs} ms`, cost };
    }

    if (run.exitCode === null || !answers.includes(run.exitCode)) {
        const stderr = run.stderr ? run.stderr.toString().slice(0, 400) : "";
        return { ok: false, reason: "exit", detail: `exit ${run.exitCode ?? run.signalCode}: ${stderr}`, cost };
    }

    return { ok: true, value: run.stdout ? run.stdout.toString() : "", cost };
}

/** Sync, for a hook. `Bun.spawnSync`, so the cost carries the child's CPU. */
export function readHookStatus(
    root: string,
    options: { trackedOnly?: boolean; timeoutMs?: number } = {}
): GitRead<StatusSummary> {
    const run = runGitSync(root, hookStatusArgs({ trackedOnly: options.trackedOnly }), options.timeoutMs, [0]);

    if (!run.ok) {
        return run;
    }

    return { ok: true, value: parseStatusPorcelainV2Z(run.value), cost: run.cost };
}

/** Async, for the service. */
export async function readHookStatusAsync(
    root: string,
    options: { pathspecs?: readonly string[]; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<GitRead<StatusSummary>> {
    const started = performance.now();
    const timeoutMs = options.timeoutMs ?? HOOK_GIT_TIMEOUT_MS;
    const args = ["git", "-C", root, "-c", "core.fsmonitor=false", ...hookStatusArgs({ pathspecs: options.pathspecs })];
    let proc: ReturnType<typeof Bun.spawn>;

    try {
        proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs, signal: options.signal });
    } catch (error) {
        return {
            ok: false,
            reason: "spawn",
            detail: String(error),
            cost: { cpuMs: 0, wallMs: performance.now() - started, spawns: 1 },
        };
    }

    const [stdout, stderr, exitCode] = await Promise.all([
        readStreamCapped(proc.stdout as ReadableStream<Uint8Array>, MAX_BUFFER).then((read) => {
            if (read.over) {
                proc.kill();
            }
            return read;
        }),
        readStreamCapped(proc.stderr as ReadableStream<Uint8Array>, MAX_STDERR_BYTES),
        proc.exited,
    ]);
    const cost: GitReadCost = {
        cpuMs: Number(proc.resourceUsage()?.cpuTime.total ?? 0n) / 1000,
        wallMs: performance.now() - started,
        spawns: 1,
    };

    if (stdout.over) {
        return { ok: false, reason: "exit", detail: `git printed more than ${MAX_BUFFER} bytes`, cost };
    }

    if (proc.signalCode !== null && performance.now() - started >= timeoutMs) {
        return { ok: false, reason: "timeout", detail: `git did not finish within ${timeoutMs} ms`, cost };
    }

    if (exitCode !== 0) {
        return {
            ok: false,
            reason: "exit",
            detail: `exit ${exitCode ?? proc.signalCode}: ${stderr.text.slice(0, 400)}`,
            cost,
        };
    }

    return { ok: true, value: parseStatusPorcelainV2Z(stdout.text), cost };
}

/** The largest Git admin text file (a gitfile, `HEAD`) read here: each holds one path or one ref line. */
const MAX_ADMIN_FILE_BYTES = 64 * 1024;

/** The text of a small regular file; null when it is missing, no regular file, or over `MAX_ADMIN_FILE_BYTES`. */
export function readSmallFile(path: string): string | null {
    const stat = statSync(path, { throwIfNoEntry: false });

    if (!stat?.isFile() || stat.size > MAX_ADMIN_FILE_BYTES) {
        return null;
    }

    return readFileSync(path, "utf8");
}

/** The worktree's Git admin folder, read from `.git` without a Git process; null when `root` is no worktree. */
export function worktreeGitDir(root: string): string | null {
    const dotGit = resolve(root, ".git");
    const stat = statSync(dotGit, { throwIfNoEntry: false });

    if (!stat) {
        return null;
    }

    if (stat.isDirectory()) {
        return dotGit;
    }

    if (!stat.isFile()) {
        return null;
    }

    // Git reads a gitfile as "gitdir: <path>" with only the line terminators stripped: a space at the end of the
    // path is part of the folder name, a line break inside it too, and an empty path is no gitfile.
    const raw = readSmallFile(dotGit);

    if (raw === null) {
        return null;
    }

    const text = raw.replace(/[\r\n]+$/, "");

    if (!text.startsWith("gitdir: ")) {
        return null;
    }

    const target = text.slice("gitdir: ".length);

    if (target === "") {
        return null;
    }

    return isAbsolute(target) ? target : resolve(root, target);
}
