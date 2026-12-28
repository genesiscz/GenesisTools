import { existsSync } from "node:fs";
import { relative, sep } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import watchman from "fb-watchman";
import type { WatchChange, WatchChanges, WatchDriver, WatchedRoot, WatchLoss, WatchRelease } from "./types";
import { fileLedger, type WatchmanLedger } from "./watchman-ledger";

const COOKIE_PREFIX = ".watchman-cookie-";
const log = logger.child({ component: "watchman-driver" });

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
/** How often an answering watch marks its root used in the ledger; far below any idle time worth setting. */
const TOUCH_EVERY_MS = 60_000;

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
 * same watch. Watchman never ends an idle watch by itself, so `release` does: a root that `watch-list` did not hold
 * before this driver's `watch-project` goes into the ledger, every open, answer (at most once a minute) and close
 * marks it used, and `release` runs `watch-del` only for a ledger root that is idle or gone, is not open in this
 * process, and has no subscription or trigger of another client.
 */
export function watchmanDriver(
    bounds: {
        openMs?: number;
        graceMs?: number;
        client?: () => WatchmanClient;
        ledger?: WatchmanLedger;
        now?: () => number;
        exists?: (path: string) => boolean;
    } = {}
): WatchDriver {
    const openMs = bounds.openMs ?? OPEN_TIMEOUT_MS;
    const graceMs = bounds.graceMs ?? FENCE_GRACE_MS;
    const connect = bounds.client ?? (() => new watchman.Client());
    const now = bounds.now ?? Date.now;
    const exists = bounds.exists ?? existsSync;
    let ledger: WatchmanLedger | null = bounds.ledger ?? null;
    const ledgerOf = (): WatchmanLedger => {
        ledger ??= fileLedger();
        return ledger;
    };
    /** Watch roots open in this process, with how many `WatchedRoot`s hold each. */
    const inUse = new Map<string, number>();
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

    /** The daemon's watched roots, or null when it did not answer. */
    const watchedRoots = async (): Promise<Set<string> | null> => {
        try {
            const answer = await send((c, done) => c.command(["watch-list"], done), { timeoutMs: openMs });

            if (!isRecord(answer) || !Array.isArray(answer.roots)) {
                log.debug({ command: "watch-list", answer }, "Watchman answered watch-list without a roots list");
                return null;
            }

            return new Set(answer.roots.filter((root): root is string => typeof root === "string"));
        } catch (error) {
            log.debug({ command: "watch-list", error }, "Watchman did not answer watch-list");
            return null;
        }
    };

    /** How many subscriptions and triggers any client holds on a root, or null when the daemon did not say. */
    const holdersOf = async (root: string): Promise<number | null> => {
        try {
            const [subscriptions, triggers] = await Promise.all([
                send((c, done) => c.command(["debug-get-subscriptions", root], done), { timeoutMs: openMs }),
                send((c, done) => c.command(["trigger-list", root], done), { timeoutMs: openMs }),
            ]);

            if (
                !isRecord(subscriptions) ||
                !Array.isArray(subscriptions.subscriptions) ||
                !isRecord(triggers) ||
                !Array.isArray(triggers.triggers)
            ) {
                log.debug(
                    { commands: ["debug-get-subscriptions", "trigger-list"], root, subscriptions, triggers },
                    "Watchman answered without a subscriptions or a triggers list"
                );
                return null;
            }

            return subscriptions.subscriptions.length + triggers.triggers.length;
        } catch (error) {
            log.debug(
                { commands: ["debug-get-subscriptions", "trigger-list"], root, error },
                "Watchman did not say who holds the root"
            );
            return null;
        }
    };

    /** The opens between `watch-project` and their hold on the root. */
    const acquiring = new Set<Promise<unknown>>();
    let removing: Promise<void> = Promise.resolve();

    /** Runs `acquire` while no release removes a watch. */
    const duringNoRemoval = async <T>(acquire: () => Promise<T>): Promise<T> => {
        let seen: Promise<void> | undefined;

        while (seen !== removing) {
            seen = removing;
            await seen;
        }

        const work = acquire();
        acquiring.add(work);

        try {
            return await work;
        } finally {
            acquiring.delete(work);
        }
    };

    /** Runs `remove` after the opens under way took their holds; a later open waits for it. */
    const withNoOpenUnderWay = async <T>(remove: () => Promise<T>): Promise<T> => {
        const previous = removing;
        let done: () => void = () => {};
        removing = new Promise<void>((resolve) => {
            done = resolve;
        });

        try {
            await previous;
            await Promise.allSettled([...acquiring]);
            return await remove();
        } finally {
            done();
        }
    };

    /** `release`, for every root of the ledger or for the one in `only`. */
    const releaseRoots = async (options: {
        idleMs: number;
        dryRun?: boolean;
        only?: string;
    }): Promise<WatchRelease> => {
        const roots = Object.fromEntries(
            Object.entries(ledgerOf().read()).filter(([root]) => options.only === undefined || root === options.only)
        );
        const released: Extract<WatchRelease, { ok: true }>["released"] = [];
        const kept: Extract<WatchRelease, { ok: true }>["kept"] = [];
        const forgotten: string[] = [];

        if (Object.keys(roots).length === 0) {
            return { ok: true, released, kept, forgotten };
        }

        const watched = await watchedRoots();

        if (!watched) {
            return { ok: false, detail: "watch-list gave no answer" };
        }

        const at = now();

        for (const [root, entry] of Object.entries(roots)) {
            if (!watched.has(root)) {
                forgotten.push(root);
                continue;
            }

            const gone = !exists(root);

            if (!gone && (inUse.get(root) ?? 0) > 0) {
                kept.push({ root, reason: "in-use" });
                continue;
            }

            if (!gone && at - entry.lastUsedAt < options.idleMs) {
                kept.push({ root, reason: "recent" });
                continue;
            }

            const holders = await holdersOf(root);

            if (holders === null || holders > 0) {
                kept.push({ root, reason: holders === null ? "holders-unknown" : "subscribed" });
                continue;
            }

            const failure = await withNoOpenUnderWay(async () => {
                // The questions above waited on the daemon: this process or another may have opened the root meanwhile.
                if (!gone && (inUse.get(root) ?? 0) > 0) {
                    kept.push({ root, reason: "in-use" });
                    return null;
                }

                const latest = ledgerOf().read()[root];

                if (!gone && latest && now() - latest.lastUsedAt < options.idleMs) {
                    kept.push({ root, reason: "recent" });
                    return null;
                }

                if (!options.dryRun) {
                    try {
                        await send((c, done) => c.command(["watch-del", root], done), { timeoutMs: openMs });
                    } catch (error) {
                        return error instanceof Error ? error.message : String(error);
                    }

                    ledgerOf().forget([root]);
                }

                released.push({ root, reason: gone ? "gone" : "idle" });
                return null;
            });

            if (failure !== null) {
                return { ok: false, detail: failure };
            }
        }

        if (!options.dryRun && forgotten.length > 0) {
            // A root an open took up after `watch-list` answered has a fresh entry, which stays.
            await withNoOpenUnderWay(async () => ledgerOf().forget(forgotten.filter((root) => !inUse.has(root))));
        }

        return { ok: true, released, kept, forgotten };
    };

    /** Watches the root and takes this process's hold on it. */
    const acquire = async (root: string) => {
        const before = await watchedRoots();
        const project = await send((c, done) => c.command(["watch-project", root], done), {
            timeoutMs: openMs,
        });

        if (!isRecord(project) || typeof project.watch !== "string") {
            return null;
        }

        const watchRoot = project.watch;
        const relativePath = typeof project.relative_path === "string" ? project.relative_path : undefined;

        if (before && !before.has(watchRoot)) {
            ledgerOf().record(watchRoot, now());
        } else {
            ledgerOf().touch(watchRoot, now());
        }

        const clock = await send((c, done) => c.command(["clock", watchRoot], done), {
            timeoutMs: openMs,
        });
        const instance = isRecord(clock) && typeof clock.clock === "string" ? clockInstance(clock.clock) : "unknown";
        inUse.set(watchRoot, (inUse.get(watchRoot) ?? 0) + 1);
        return { watchRoot, relativePath, instance };
    };

    const open: WatchDriver["open"] = async (spec) => {
        let acquired: Awaited<ReturnType<typeof acquire>>;

        try {
            acquired = await duringNoRemoval(() => acquire(spec.root));
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            const missing = /ENOENT|spawn|not found/i.test(detail);
            return { ok: false, reason: missing ? "not-installed" : "open-failed", detail };
        }

        if (!acquired) {
            return { ok: false, reason: "open-failed", detail: "watch-project gave no watch root" };
        }

        const { watchRoot, relativePath } = acquired;
        let { instance } = acquired;

        const gitPrefix = toPosix(relative(spec.root, spec.gitDir));
        const insideRoot = gitPrefix !== "" && !gitPrefix.startsWith("..") && !/^[a-zA-Z]:/.test(gitPrefix);
        const seenWarnings = new Set<string>();
        let closed = false;
        let touchedAt = now();

        const markUsed = (): void => {
            const at = now();

            if (at - touchedAt >= TOUCH_EVERY_MS) {
                touchedAt = at;
                ledgerOf().touch(watchRoot, at);
            }
        };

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
                        markUsed();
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

                    markUsed();
                    return { kind: "changes", clock: answer.clock, changes, fenceMs };
                } catch (error) {
                    return lossOf(error);
                }
            },
            async close(closing) {
                if (closed) {
                    return;
                }

                closed = true;
                const holders = (inUse.get(watchRoot) ?? 1) - 1;

                if (holders > 0) {
                    inUse.set(watchRoot, holders);
                } else {
                    inUse.delete(watchRoot);
                }

                ledgerOf().touch(watchRoot, now());

                if (closing?.end && holders <= 0) {
                    const outcome = await releaseRoots({ idleMs: 0, only: watchRoot });

                    if (!outcome.ok) {
                        log.debug({ root: watchRoot, detail: outcome.detail }, "ending a closed watch failed");
                    }
                }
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
        release: (options) => releaseRoots(options),
        async dispose() {
            const current = client;
            client = null;
            current?.end();
        },
    };
}
