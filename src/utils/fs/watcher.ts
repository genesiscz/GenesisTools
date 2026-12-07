import { existsSync, type FSWatcher, watch } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { AsyncSubscription, BackendType, Event } from "@parcel/watcher";

// No static import of the logger here. `tools ts imports analyze src/utils/fs/watcher.ts` put
// 17.8 ms of this module's 19 ms import cost on `@genesiscz/utils/logger` (its prompt backend
// pulls @clack/prompts and comment-json), and the logger is used on exactly one line, inside a
// callback that runs only when a circuit breaker trips.

export interface WatcherEvent {
    type: "create" | "update" | "delete";
    path: string;
}

export interface WatcherOptions {
    /** Debounce interval -- collect changes for N ms, fire once. Default: 2000 */
    debounceMs?: number;
    /** Glob patterns for directories to ignore at the OS level (e.g. "node_modules"). Default: common ignores */
    ignorePatterns?: string[];
    /** Maximum consecutive errors before circuit breaker trips. Default: 10 */
    maxErrors?: number;
    /** Custom filter -- return false to ignore an event. Applied after OS-level ignores. */
    filter?: (event: WatcherEvent) => boolean;
    /** Pause duration for transient infrastructure errors (ms). Default: 30000 */
    transientBackoffMs?: number;
    /** Callback when a transient error causes back-off */
    onTransientError?: (err: Error, backoffMs: number) => void;
    /**
     * The event source; @parcel/watcher's native subscribe when omitted. Tests pass a fake: debouncing,
     * filtering and unsubscribing are this module's own logic, and FSEvents delivery under load took
     * seconds, which made every test that waited on it slow and flaky (2026-10-04).
     */
    subscribe?: (
        dir: string,
        callback: (err: Error | null, events: Event[]) => void,
        opts: { ignore?: string[]; backend?: BackendType }
    ) => Promise<AsyncSubscription>;
}

/**
 * The @parcel/watcher backend to ask for, or undefined for its default. With no `backend`, every subscribe first
 * probes `watchman` through `popen()`, and @parcel/watcher 2.6.0 throws on the empty answer before it calls
 * `pclose()`: where watchman is not installed, each subscribe leaks one zombie `sh` and one file descriptor (CI's
 * worker log named 6 from outbox.test.ts and 1 from watcher.test.ts, 2026-10-14). So without watchman on PATH the
 * platform's own backend is named and no probe runs; with watchman installed the default (watchman) stays.
 */
export function nativeWatcherBackend(
    platform: NodeJS.Platform = process.platform,
    hasWatchman = Bun.which("watchman") !== null
): BackendType | undefined {
    if (hasWatchman) {
        return undefined;
    }

    switch (platform) {
        case "darwin":
            return "fs-events";
        case "linux":
            return "inotify";
        case "win32":
            return "windows";
        default:
            return undefined;
    }
}

export interface WatcherSubscription {
    /** Stop watching and release native resources */
    unsubscribe(): Promise<void>;
    /** Whether the watcher is still active */
    readonly active: boolean;
    /** Number of consecutive errors (resets on successful event) */
    readonly errorCount: number;
}

export type WatcherCallback = (events: WatcherEvent[]) => void | Promise<void>;

/**
 * Globs for the SQLite files that carry the POSIX locks of an open connection: the main file and its `-shm` file.
 * A process that watches the folder of a database it has open must pass them (beside `DEFAULT_IGNORE_PATTERNS`).
 * On macOS the FSEvents backend opens and closes a path to tell a create from a rename (`pathExists` in its
 * `FSEventsCallback`), and a close of `x.db` or `x.db-shm` drops every lock this process holds on that file. The
 * backend checks the ignore list before that call, so an ignored path is never opened. Watch the `-wal` file
 * instead: every write in WAL mode appends to it, and it carries no lock.
 */
export const SQLITE_LOCK_FILE_IGNORE_GLOBS: readonly string[] = [
    "**/*.db",
    "**/*.db-shm",
    "**/*.sqlite",
    "**/*.sqlite-shm",
];

export const DEFAULT_IGNORE_PATTERNS: string[] = [
    "node_modules",
    ".git",
    "dist",
    "build",
    "out",
    ".next",
    "__pycache__",
    ".venv",
    "coverage",
    ".cache",
    ".turbo",
    "vendor",
];

function mapEventType(type: Event["type"]): WatcherEvent["type"] {
    switch (type) {
        case "create":
            return "create";
        case "update":
            return "update";
        case "delete":
            return "delete";
        default:
            return "update";
    }
}

const TRANSIENT_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"]);

const TRANSIENT_MESSAGE_PATTERNS = ["econnrefused", "dns", "timeout", "network", "connection reset", "socket hang up"];

/** Classify whether an error is a transient infrastructure issue */
export function isTransientError(err: unknown): boolean {
    if (!(err instanceof Error)) {
        return false;
    }

    const code = (err as NodeJS.ErrnoException).code;

    if (code && TRANSIENT_ERROR_CODES.has(code)) {
        return true;
    }

    const msg = err.message.toLowerCase();

    for (const pattern of TRANSIENT_MESSAGE_PATTERNS) {
        if (msg.includes(pattern)) {
            return true;
        }
    }

    return false;
}

/**
 * Never watch a folder that holds a SQLite database this process has open. On macOS the FSEvents backend opens and
 * closes a file to tell a create from a rename, and that close drops every POSIX lock the process holds on the file,
 * the locks of the open connection included (`.claude/rules/database.md`).
 */
export async function createWatcher(
    dir: string,
    callback: WatcherCallback,
    opts?: WatcherOptions
): Promise<WatcherSubscription> {
    const resolvedDir = resolve(dir);
    const debounceMs = opts?.debounceMs ?? 2000;
    const ignorePatterns = opts?.ignorePatterns ?? DEFAULT_IGNORE_PATTERNS;
    const maxErrors = opts?.maxErrors ?? 10;
    const filter = opts?.filter;
    const transientBackoffMs = opts?.transientBackoffMs ?? 30000;
    const onTransientError = opts?.onTransientError;
    // Lazy-import @parcel/watcher (native addon), unless the caller brings its own event source.
    const subscribe = opts?.subscribe ?? (await import("@parcel/watcher")).default.subscribe;
    const backend = nativeWatcherBackend();

    // Accumulate events for debounce (latest event type per path wins)
    const pendingEvents = new Map<string, WatcherEvent>();
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveErrors = 0;
    let isActive = true;
    let subscription: AsyncSubscription | undefined;
    let endWhenSubscribed = false;

    // An error source may trip the circuit breaker while `subscribe` is still running, before there is a
    // subscription to end; it is then ended as soon as `subscribe` returns.
    const endSubscription = async (): Promise<void> => {
        if (!subscription) {
            endWhenSubscribed = true;
            return;
        }

        await subscription.unsubscribe();
    };

    const flushEvents = async () => {
        debounceTimer = null;

        if (pendingEvents.size === 0) {
            return;
        }

        // Snapshot events for this flush; keep pendingEvents intact until success
        const events = Array.from(pendingEvents.values());
        const flushedPaths = new Set(pendingEvents.keys());

        try {
            await callback(events);
            consecutiveErrors = 0;

            // Only remove events that were successfully processed.
            // New events that arrived during the callback stay in pendingEvents.
            for (const path of flushedPaths) {
                pendingEvents.delete(path);
            }
        } catch (err) {
            if (isTransientError(err)) {
                if (onTransientError) {
                    onTransientError(err as Error, transientBackoffMs);
                }

                // Schedule retry after backoff -- do NOT increment consecutiveErrors
                debounceTimer = setTimeout(flushEvents, transientBackoffMs);
                return;
            }

            consecutiveErrors++;

            if (consecutiveErrors >= maxErrors) {
                isActive = false;
                await endSubscription();
            }
        }
    };

    subscription = await subscribe(
        resolvedDir,
        (err: Error | null, events: Event[]) => {
            if (!isActive) {
                return;
            }

            if (err) {
                consecutiveErrors++;

                if (consecutiveErrors >= maxErrors) {
                    isActive = false;
                    endSubscription().catch(async (err) => {
                        const { logger } = await import("@genesiscz/utils/logger");
                        logger.warn({ err }, "[watcher] circuit-breaker unsubscribe failed");
                    });
                }

                return;
            }

            // Reset error count on successful event delivery
            consecutiveErrors = 0;

            for (const event of events) {
                const mapped: WatcherEvent = {
                    type: mapEventType(event.type),
                    path: event.path,
                };

                if (filter && !filter(mapped)) {
                    continue;
                }

                pendingEvents.set(event.path, mapped);
            }

            if (pendingEvents.size > 0) {
                if (debounceTimer) {
                    clearTimeout(debounceTimer);
                }

                debounceTimer = setTimeout(flushEvents, debounceMs);
            }
        },
        {
            ignore: ignorePatterns,
            ...(backend ? { backend } : {}),
        }
    );

    if (endWhenSubscribed) {
        await subscription.unsubscribe();
    }

    const handle: WatcherSubscription = {
        async unsubscribe() {
            if (!isActive) {
                return;
            }

            isActive = false;

            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
            }

            pendingEvents.clear();
            await endSubscription();
        },

        get active() {
            return isActive;
        },

        get errorCount() {
            return consecutiveErrors;
        },
    };

    return handle;
}

export interface WatchPathOptions {
    /** Collect events for N ms and fire once. Default: 0 (fire per event). */
    debounceMs?: number;
}

const DEFAULT_WAIT_FOR_PATH_POLL_MS = 500;

type WaitForPathDeadline = { timeoutMs: number; signal?: AbortSignal } | { timeoutMs?: number; signal: AbortSignal };

export type WaitForPathOptions = WaitForPathDeadline & {
    /**
     * Safety-net poll behind the directory watch, in ms. Default 500; 0 disables it.
     *
     * Measured on bun 1.3.13, darwin 25.3: after the first `FSWatcher.close()` in a process, every
     * `fs.watch` created afterwards delivers at most one event (10/10 events before any close, 1/10
     * after). A long-lived process that waits for files one after another therefore goes deaf on the
     * second wait and sits out its whole timeout. Two `existsSync` calls a second heal that within
     * half a second; the watch still answers first whenever it works.
     */
    pollMs?: number;
};

/**
 * Watch ONE path (a file that may not exist yet) with `node:fs`, no native addon.
 *
 * The watch is attached to the parent DIRECTORY, never to the file. A file watcher is bound to an
 * inode, so the first write-temp-then-rename swaps the inode out from under it and it goes deaf
 * (measured 2026-09-16: a second rename produced no event at all). A directory watcher reports
 * every entry by name, so both renames and later in-place writes arrive as events for `basename`.
 *
 * Costs about 0.5 ms to arm against roughly 5 to 8 ms for loading `@parcel/watcher` plus its first
 * subscribe, which is why single-path waits do not go through `createWatcher`. The parent
 * directory must already exist; this function does not create it. Not recursive, not
 * cross-directory: for a tree, use `createWatcher`.
 */
export function watchPath(path: string, callback: WatcherCallback, opts?: WatchPathOptions): WatcherSubscription {
    const resolvedPath = resolve(path);
    const dir = dirname(resolvedPath);
    if (!existsSync(dir)) {
        throw new Error(`watchPath: parent directory does not exist: ${dir}`);
    }

    const name = basename(resolvedPath);
    const debounceMs = opts?.debounceMs ?? 0;

    let isActive = true;
    let pending: WatcherEvent | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const fire = async () => {
        debounceTimer = null;
        const event = pending;
        pending = null;

        if (!event || !isActive) {
            return;
        }

        try {
            await callback([event]);
        } catch (err) {
            const { logger } = await import("@genesiscz/utils/logger");
            logger.warn({ err, path: resolvedPath }, "[watcher] watchPath callback failed");
        }
    };

    const watcher: FSWatcher = watch(dir, { persistent: true }, (eventType, filename) => {
        if (!isActive || filename === null || filename.toString() !== name) {
            return;
        }

        // `rename` covers create, delete and the atomic rename-into-place; the file's presence
        // afterwards says which. `change` is an in-place write.
        const exists = existsSync(resolvedPath);
        const type: WatcherEvent["type"] = eventType === "change" ? "update" : exists ? "create" : "delete";
        pending = { type, path: resolvedPath };

        if (debounceMs === 0) {
            void fire();
            return;
        }

        if (debounceTimer) {
            clearTimeout(debounceTimer);
        }

        debounceTimer = setTimeout(fire, debounceMs);
    });

    watcher.on("error", (err) => {
        void import("@genesiscz/utils/logger").then(({ logger }) =>
            logger.warn({ err, path: resolvedPath }, "[watcher] watchPath fs.watch error")
        );
    });

    return {
        async unsubscribe() {
            if (!isActive) {
                return;
            }

            isActive = false;

            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
            }

            pending = null;
            watcher.close();
        },

        get active() {
            return isActive;
        },

        get errorCount() {
            return 0;
        },
    };
}

/**
 * Resolve `true` as soon as `path` exists, `false` on timeout or abort. Never throws for those
 * outcomes: one `watchPath` subscription, one deadline timer and a slow existence poll behind the
 * watch (see `pollMs`). The path existing before the call resolves at once; a file landing between
 * the existence check and the watch being armed is caught by a second check after arming.
 * Requires `timeoutMs` or `signal`. The parent directory must already exist.
 */
export async function waitForPath(path: string, opts: WaitForPathOptions): Promise<boolean> {
    if (opts.timeoutMs === undefined && opts.signal === undefined) {
        throw new Error("waitForPath requires timeoutMs or signal");
    }

    const resolvedPath = resolve(path);

    if (existsSync(resolvedPath)) {
        return true;
    }

    if (opts?.signal?.aborted) {
        return false;
    }

    let settle: (appeared: boolean) => void = () => {};
    const outcome = new Promise<boolean>((resolvePromise) => {
        settle = resolvePromise;
    });

    let subscription: WatcherSubscription | null = null;

    try {
        subscription = watchPath(resolvedPath, (events) => {
            if (events.some((event) => event.type !== "delete")) {
                settle(true);
            }
        });
    } catch {
        subscription = null;
    }

    if (existsSync(resolvedPath)) {
        settle(true);
    }

    const timer = opts?.timeoutMs === undefined ? null : setTimeout(() => settle(false), opts.timeoutMs);
    const pollMs = opts?.pollMs ?? DEFAULT_WAIT_FOR_PATH_POLL_MS;
    const poll =
        pollMs > 0
            ? setInterval(() => {
                  if (existsSync(resolvedPath)) {
                      settle(true);
                  }
              }, pollMs)
            : null;
    const onAbort = () => settle(false);
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    try {
        return await outcome;
    } finally {
        if (timer) {
            clearTimeout(timer);
        }

        if (poll) {
            clearInterval(poll);
        }

        opts?.signal?.removeEventListener("abort", onAbort);
        await subscription?.unsubscribe();
    }
}
