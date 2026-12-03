import { relative, sep } from "node:path";
import watchman from "fb-watchman";
import type { WatchChange, WatchChanges, WatchDriver, WatchedRoot, WatchLoss } from "./types";

const COOKIE_PREFIX = ".watchman-cookie-";

/** The part of a Watchman client the driver uses; `watchmanDriver({ client })` passes another one (a test's fake). */
export interface WatchmanClient {
    command(args: unknown[], callback: (error: Error | null, response: unknown) => void): void;
    end(): void;
    on(event: "end" | "error", listener: () => void): unknown;
}
const VERSION_TIMEOUT_MS = 3_000;

/** The instance part of a Watchman clock `c:<start>:<pid>:<root number>:<ticks>`: everything but the ticks. */
function clockInstance(clock: string): string {
    const split = clock.lastIndexOf(":");
    return split > 0 ? clock.slice(0, split) : clock;
}

function toPosix(path: string): string {
    return sep === "\\" ? path.replace(/\\/g, "/") : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

/** How long `watch-project` and the first `clock` may take before the root counts as not opened. */
const OPEN_TIMEOUT_MS = 10_000;
/** What a fenced call may take past its own `sync_timeout` before this side gives up on the daemon. */
const FENCE_GRACE_MS = 2_000;

/** A Watchman command with no answer within its bound: the client is dropped, so the next call starts a new one. */
class CommandTimeout extends Error {}

/** A Watchman error that says its synchronization cookie did not come back in time. */
function isSyncTimeout(error: Error): boolean {
    return /sync_timeout|timed out waiting for cookie|cookie/i.test(error.message);
}

/**
 * The Watchman driver. One `fb-watchman` client per driver object, made at the first `open`, never at module scope.
 * The client reads `WATCHMAN_SOCK` itself, so a test or a benchmark points a child process at a private daemon.
 *
 * `since: null` is a `clock` with `sync_timeout`; any other boundary is one `query` with `since`, `sync_timeout`,
 * `relative_root` and the fields `name` and `exists`. `close` never runs `watch-del`: another program may use the
 * same watch, and Watchman reaps an idle one itself.
 */
export function watchmanDriver(
    bounds: { openMs?: number; graceMs?: number; client?: () => WatchmanClient } = {}
): WatchDriver {
    const openMs = bounds.openMs ?? OPEN_TIMEOUT_MS;
    const graceMs = bounds.graceMs ?? FENCE_GRACE_MS;
    const connect = bounds.client ?? (() => new watchman.Client());
    let client: WatchmanClient | null = null;
    let ended = false;

    const clientOf = (): WatchmanClient => {
        if (!client) {
            const made = connect();
            client = made;
            ended = false;
            // A client dropped after a timeout may still end later: only the current client's end closes the driver.
            const gone = () => {
                if (client === made) {
                    ended = true;
                    client = null;
                }
            };
            made.on("end", gone);
            made.on("error", gone);
        }

        return client;
    };

    const dropClient = (stale: WatchmanClient): void => {
        if (client === stale) {
            client = null;
        }

        stale.end();
    };

    type Callback = (error: Error | null, response: unknown) => void;

    /**
     * One command with its own typed overload, as a promise that an abort or the deadline rejects. A stalled daemon
     * never answers, so the deadline drops the client: its queued commands end with it and the next call reconnects.
     */
    const send = (
        issue: (client: WatchmanClient, callback: Callback) => void,
        options: { timeoutMs: number; signal?: AbortSignal }
    ): Promise<unknown> =>
        new Promise((resolve, reject) => {
            const { signal, timeoutMs } = options;

            if (signal?.aborted) {
                reject(new Error("aborted"));
                return;
            }

            const current = clientOf();
            let settled = false;
            const finish = (settle: () => void): void => {
                if (settled) {
                    return;
                }

                settled = true;
                signal?.removeEventListener("abort", onAbort);
                settle();
            };
            // An abort answers the caller at once. The deadline stays: the command is still with the daemon, and a
            // daemon that never answers it must still lose the client.
            const onAbort = () => finish(() => reject(new Error("aborted")));
            // The timeout settles first: dropping the client ends its queued commands at once, and their callback would
            // answer with the client's end instead. After an abort the promise is settled, and the client still goes.
            const timer = setTimeout(() => {
                finish(() => reject(new CommandTimeout(`watchman gave no answer in ${timeoutMs} ms`)));
                dropClient(current);
            }, timeoutMs);
            signal?.addEventListener("abort", onAbort, { once: true });
            issue(current, (error, response) => {
                clearTimeout(timer);
                finish(() => (error ? reject(error) : resolve(response)));
            });
        });

    const lossOf = (error: unknown): WatchChanges => {
        const failure = error instanceof Error ? error : new Error(String(error));

        if (failure instanceof CommandTimeout) {
            return { kind: "lost", reason: "fence-timeout", detail: failure.message };
        }

        if (ended) {
            return { kind: "lost", reason: "closed", detail: failure.message };
        }

        const reason: WatchLoss = isSyncTimeout(failure) ? "fence-timeout" : "driver-error";
        return { kind: "lost", reason, detail: failure.message };
    };

    const open: WatchDriver["open"] = async (spec) => {
        let watchRoot: string;
        let relativePath: string | undefined;
        let instance: string;

        try {
            const project = await send((c, done) => c.command(["watch-project", spec.root], done), {
                timeoutMs: openMs,
            });

            if (!isRecord(project) || typeof project.watch !== "string") {
                return { ok: false, reason: "open-failed", detail: "watch-project gave no watch root" };
            }

            watchRoot = project.watch;
            relativePath = typeof project.relative_path === "string" ? project.relative_path : undefined;
            const clock = await send((c, done) => c.command(["clock", watchRoot], done), {
                timeoutMs: openMs,
            });
            instance = isRecord(clock) && typeof clock.clock === "string" ? clockInstance(clock.clock) : "unknown";
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            const missing = /ENOENT|spawn|not found/i.test(detail);
            return { ok: false, reason: missing ? "not-installed" : "open-failed", detail };
        }

        const gitPrefix = toPosix(relative(spec.root, spec.gitDir));
        const insideRoot = gitPrefix !== "" && !gitPrefix.startsWith("..") && !/^[a-zA-Z]:/.test(gitPrefix);
        const seenWarnings = new Set<string>();
        let closed = false;

        const reported = (name: string): boolean => {
            const path = toPosix(name);
            const base = path.slice(path.lastIndexOf("/") + 1);

            if (base.startsWith(COOKIE_PREFIX)) {
                return false;
            }

            return !(insideRoot && (path === gitPrefix || path.startsWith(`${gitPrefix}/`)));
        };

        const watched: WatchedRoot = {
            get instance() {
                return instance;
            },
            async changesSince(since, options): Promise<WatchChanges> {
                if (closed) {
                    return { kind: "lost", reason: "closed" };
                }

                const started = performance.now();

                try {
                    if (since === null) {
                        const answer = await send(
                            (c, done) => c.command(["clock", watchRoot, { sync_timeout: options.fenceMs }], done),
                            { timeoutMs: options.fenceMs + graceMs, signal: options.signal }
                        );

                        if (!isRecord(answer) || typeof answer.clock !== "string") {
                            return { kind: "lost", reason: "driver-error", detail: "clock gave no clock" };
                        }

                        instance = clockInstance(answer.clock);
                        return {
                            kind: "changes",
                            clock: answer.clock,
                            changes: [],
                            fenceMs: performance.now() - started,
                        };
                    }

                    const query: Record<string, unknown> = {
                        since,
                        sync_timeout: options.fenceMs,
                        fields: ["name", "exists"],
                    };

                    if (relativePath) {
                        query.relative_root = relativePath;
                    }

                    const answer = await send((c, done) => c.command(["query", watchRoot, query], done), {
                        timeoutMs: options.fenceMs + graceMs,
                        signal: options.signal,
                    });
                    const fenceMs = performance.now() - started;

                    if (!isRecord(answer) || typeof answer.clock !== "string") {
                        return { kind: "lost", reason: "driver-error", detail: "query gave no clock" };
                    }

                    const previous = instance;
                    instance = clockInstance(answer.clock);

                    if (answer.is_fresh_instance === true || clockInstance(since) !== previous) {
                        return { kind: "lost", reason: "fresh-instance" };
                    }

                    if (typeof answer.warning === "string" && /recrawl/i.test(answer.warning)) {
                        if (!seenWarnings.has(answer.warning)) {
                            seenWarnings.add(answer.warning);
                            return { kind: "lost", reason: "recrawl", detail: answer.warning.slice(0, 300) };
                        }
                    }

                    if (!Array.isArray(answer.files)) {
                        return { kind: "lost", reason: "driver-error", detail: "query gave no files" };
                    }

                    const changes: WatchChange[] = [];

                    for (const file of answer.files) {
                        if (!isRecord(file) || typeof file.name !== "string" || typeof file.exists !== "boolean") {
                            return { kind: "lost", reason: "driver-error", detail: "query gave a malformed file row" };
                        }

                        if (reported(file.name)) {
                            changes.push({ path: toPosix(file.name), exists: file.exists });
                        }
                    }

                    return { kind: "changes", clock: answer.clock, changes, fenceMs };
                } catch (error) {
                    return lossOf(error);
                }
            },
            async close() {
                closed = true;
            },
        };

        return { ok: true, watched };
    };

    return {
        facts: { outlivesProcess: true, fence: "daemon-cookie", fencesLinkedWorktrees: true },
        async available() {
            const binary = Bun.which("watchman");

            if (!binary) {
                return { ok: false, reason: "not-installed" };
            }

            const run = Bun.spawnSync([binary, "--version"], {
                stdout: "pipe",
                stderr: "pipe",
                timeout: VERSION_TIMEOUT_MS,
            });

            if (run.exitCode !== 0) {
                return { ok: false, reason: `watchman --version exited ${run.exitCode}` };
            }

            return { ok: true, version: run.stdout.toString().trim() };
        },
        open,
        async dispose() {
            const current = client;
            client = null;
            current?.end();
        },
    };
}
