import { realpathSync, statSync } from "node:fs";
import { WATCH_DRIVERS, type WatchDriverId } from "../../fs/watch-driver/registry";
import type { WatchDriver, WatchedRoot } from "../../fs/watch-driver/types";
import { worktreeGitDir } from "../../git/hook-status";
import { StatusInventory } from "../../git/status-inventory";
import { logger } from "../../logger";
import type { WorktreeSnapshot, WorktreeSnapshotParams, WorktreeUnavailable, WorktreeWatcher } from "./types";

const log = logger.child({ component: "worktree-service" });

export interface WorktreeService {
    snapshot(params: WorktreeSnapshotParams, signal: AbortSignal): Promise<WorktreeSnapshot>;
    watchers(): WorktreeWatcher[];
    dispose(): Promise<void>;
}

interface RootEntry {
    driver: WatchDriverId;
    root: string;
    generation: string;
    state: "opening" | "ready" | "failed";
    closed: boolean;
    failure: WorktreeUnavailable | null;
    failedAt: number;
    watched: WatchedRoot | null;
    inventory: StatusInventory | null;
    openedAt: string;
    lastAnswerAt: string | null;
    lastUsed: number;
    busy: number;
    cooldownUntil: number;
}

const DEFAULT_FENCE_MS = 500;
const RETRY_FAILED_MS = 30_000;
/**
 * How long a watch this program added may go unused before a release ends it, when the caller names no time. Long on
 * purpose: Watchman 2026.07 keeps a deleted root's memory until the daemon restarts (a large frontend worktree: 104 MB stayed
 * after `watch-del`, and watching it again added 99 MB more), so ending a root that comes back soon costs memory. What a
 * release buys is a smaller saved state and no event work for the root; the memory returns at the next restart.
 */
export const DEFAULT_RELEASE_IDLE_MS = 6 * 60 * 60_000;
/** At most one release per driver in this time; it runs after a call, never on a timer. */
const RELEASE_EVERY_MS = 5 * 60_000;

/** The device and inode of the root folder and of its Git admin folder: a new clone at the same path is a new root. */
function generationOf(root: string, gitDir: string): string {
    const rootStat = statSync(root);
    const gitStat = statSync(gitDir);
    return `${rootStat.dev}.${rootStat.ino}-${gitStat.dev}.${gitStat.ino}`;
}

function markPrefix(entry: RootEntry): string {
    return `v1:${entry.driver}:${entry.watched?.instance ?? ""}:${entry.generation}:`;
}

/**
 * One inventory per driver and canonical root. The first call for a root answers `opening` at once and opens and
 * seeds in the background, so no caller waits for a crawl. At most `maxRoots` per driver, the least recently used
 * closed first. After a fence the driver gave up on, the root answers `fence-timeout` for `fenceCooldownMs` (5 s)
 * without a wait. A call whose caller left (its deadline closed the socket and aborted `signal`) and a driver error
 * cool nothing down: they say nothing about the next fence, and a 30 s cooldown after them refused about half of all
 * sampled boundaries (w_oijilj9q). No timer runs for an idle root.
 *
 * After a call, at most once per `releaseEveryMs` (5 min) per driver, the service asks the driver to `release` the
 * watches it added that no process used for `releaseIdleMs` (the caller's value, else 30 min; 0 turns it off) or whose
 * folder is gone. A root this service evicts ends its daemon watch at once, so `maxRoots` bounds the daemon too.
 *
 * `cost.cpuMs` adds the service's own CPU over the call to the Git children's. `cost.cpuShared` says that other service
 * work (another call, a background seed or reconcile) ran during it, so that share may hold some of theirs; the
 * watchers' event callbacks are not tracked and stay in it.
 */
export function createWorktreeService(
    options: {
        drivers?: Partial<Record<WatchDriverId, WatchDriver>>;
        maxRoots?: number;
        fenceCooldownMs?: number;
        releaseEveryMs?: number;
        now?: () => number;
    } = {}
): WorktreeService {
    const maxRoots = options.maxRoots ?? 16;
    const fenceCooldownMs = options.fenceCooldownMs ?? 5_000;
    const releaseEveryMs = options.releaseEveryMs ?? RELEASE_EVERY_MS;
    const now = options.now ?? Date.now;
    /** When each driver last started a release; a driver starts one only after a call, at most once per interval. */
    const releasedAt = new Map<WatchDriverId, number>();
    let releasing: Promise<void> | null = null;
    const drivers = new Map<WatchDriverId, Promise<WatchDriver>>();
    const roots = new Map<string, RootEntry>();
    /** The service work running now; a span that saw another one start or run is `shared`. */
    const running = new Set<{ shared: boolean }>();

    const begin = (): { shared: boolean } => {
        const span = { shared: running.size > 0 };

        for (const other of running) {
            other.shared = true;
        }

        running.add(span);
        return span;
    };

    for (const [id, driver] of Object.entries(options.drivers ?? {})) {
        const known = Object.keys(WATCH_DRIVERS).find((name): name is WatchDriverId => name === id);

        if (known && driver) {
            drivers.set(known, Promise.resolve(driver));
        }
    }

    const driverOf = (id: WatchDriverId): Promise<WatchDriver> => {
        let driver = drivers.get(id);

        if (!driver) {
            driver = WATCH_DRIVERS[id].load();
            drivers.set(id, driver);
        }

        return driver;
    };

    /** The closes under way: an eviction still ends its daemon watch while the service shuts down. */
    const closing = new Set<Promise<void>>();

    const closeEntry = (key: string, entry: RootEntry, options: { end?: boolean } = {}) => {
        roots.delete(key);
        entry.closed = true;
        const watched = entry.watched;
        entry.watched = null;
        entry.inventory = null;

        if (!watched) {
            return;
        }

        const work: Promise<void> = watched
            .close(options)
            .catch((error) => log.debug({ error, root: entry.root }, "closing a watch failed"))
            .finally(() => closing.delete(work));
        closing.add(work);
    };

    const makeRoom = (driver: WatchDriverId): boolean => {
        const ofDriver = [...roots.entries()].filter(([, entry]) => entry.driver === driver);

        if (ofDriver.length < maxRoots) {
            return true;
        }

        const idle = ofDriver
            .filter(([, entry]) => entry.busy === 0 && entry.state !== "opening")
            .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];

        if (!idle) {
            return false;
        }

        // The daemon's watch ends with the entry: kept for the idle time, evicted roots grew to 119 watches behind a limit
        // of 16, and fseventsd checks every event against each of them.
        closeEntry(idle[0], idle[1], { end: true });
        return true;
    };

    const open = async (entry: RootEntry, gitDir: string) => {
        try {
            const driver = await driverOf(entry.driver);
            const opened = await driver.open({ root: entry.root, gitDir });

            if (!opened.ok) {
                entry.state = "failed";
                entry.failure = opened.reason === "unsupported-root" ? "unsupported-root" : "no-driver";
                entry.failedAt = Date.now();
                log.debug({ root: entry.root, driver: entry.driver, opened }, "worktree watch did not open");
                return;
            }

            if (entry.closed) {
                await opened.watched.close();
                return;
            }

            entry.watched = opened.watched;
            entry.inventory = new StatusInventory({ root: entry.root, gitDir, watched: opened.watched });
            const seeded = await entry.inventory.snapshot({ since: null, fenceMs: 5_000 });

            if (seeded.state !== "ok") {
                entry.state = "failed";
                entry.failure = seeded.reason;
                entry.failedAt = Date.now();
                await opened.watched.close();
                entry.watched = null;
                entry.inventory = null;
                return;
            }

            if (entry.closed) {
                return;
            }

            entry.state = "ready";
            log.debug({ root: entry.root, driver: entry.driver }, "worktree inventory seeded");
        } catch (error) {
            const watched = entry.watched;
            entry.watched = null;
            entry.inventory = null;
            await watched
                ?.close()
                .catch((closeError) =>
                    log.debug({ error: closeError, root: entry.root }, "closing a failed watch failed")
                );
            entry.state = "failed";
            entry.failure = "no-driver";
            entry.failedAt = Date.now();
            log.debug({ error, root: entry.root, driver: entry.driver }, "worktree watch failed to open");
        }
    };

    const snapshotOf = async (
        params: WorktreeSnapshotParams,
        signal: AbortSignal,
        span: { shared: boolean }
    ): Promise<WorktreeSnapshot> => {
        const cpuBefore = process.cpuUsage();
        let root: string;

        try {
            root = realpathSync(params.root);
        } catch {
            return { state: "unavailable", reason: "not-a-worktree" };
        }

        const gitDir = worktreeGitDir(root);

        if (!gitDir) {
            return { state: "unavailable", reason: "not-a-worktree" };
        }

        const key = `${params.driver}\0${root}`;
        let entry = roots.get(key);
        let generation: string;

        try {
            generation = generationOf(root, gitDir);
        } catch (error) {
            log.debug({ error, root }, "worktree root changed while it was read");
            return { state: "unavailable", reason: "not-a-worktree" };
        }

        // A checkout replaced in place (a new clone at the same path) is a new root: its watch, inventory and marks go.
        if (entry && entry.generation !== generation) {
            closeEntry(key, entry);
            entry = undefined;
        }

        if (entry?.state === "failed" && Date.now() - entry.failedAt > RETRY_FAILED_MS) {
            closeEntry(key, entry);
            entry = undefined;
        }

        if (!entry) {
            if (!makeRoom(params.driver)) {
                return { state: "unavailable", reason: "over-capacity" };
            }

            entry = {
                driver: params.driver,
                root,
                generation,
                state: "opening",
                closed: false,
                failure: null,
                failedAt: 0,
                watched: null,
                inventory: null,
                openedAt: new Date().toISOString(),
                lastAnswerAt: null,
                lastUsed: Date.now(),
                busy: 0,
                cooldownUntil: 0,
            };
            roots.set(key, entry);
            const seeding = begin();
            void open(entry, gitDir).finally(() => running.delete(seeding));
            return { state: "unavailable", reason: "opening" };
        }

        entry.lastUsed = Date.now();

        if (entry.state === "opening") {
            return { state: "unavailable", reason: "opening" };
        }

        if (entry.state === "failed" || !entry.inventory) {
            return { state: "unavailable", reason: entry.failure ?? "no-driver" };
        }

        if (Date.now() < entry.cooldownUntil) {
            return { state: "unavailable", reason: "fence-timeout" };
        }

        const prefix = markPrefix(entry);
        const since = params.since?.startsWith(prefix) ? params.since.slice(prefix.length) : null;
        entry.busy += 1;

        try {
            const snap = await entry.inventory.snapshot({
                since,
                fenceMs: params.fenceMs ?? DEFAULT_FENCE_MS,
                signal,
            });

            if (snap.state !== "ok") {
                if (snap.loss === "fence-timeout" && !signal.aborted) {
                    entry.cooldownUntil = Date.now() + fenceCooldownMs;
                }

                // A stream that closed or failed stays failed for the watch's lifetime (Parcel keeps its error): retire the
                // entry so the next call opens a new watch instead of answering from a dead one until eviction.
                if (snap.loss === "closed" || snap.loss === "driver-error") {
                    closeEntry(key, entry);
                }

                return { state: "unavailable", reason: snap.reason };
            }

            entry.lastAnswerAt = new Date().toISOString();
            const used = process.cpuUsage(cpuBefore);
            const shared = span.shared;
            const inventory = entry.inventory;
            const reconciling = begin();
            void inventory
                .reconcileIfDue()
                .catch((error) => log.debug({ error, root }, "reconcile failed"))
                .finally(() => running.delete(reconciling));
            const { clock, ...rest } = snap;
            return {
                ...rest,
                mark: `${markPrefix(entry)}${clock}`,
                cost: { ...snap.cost, cpuMs: snap.cost.cpuMs + (used.user + used.system) / 1000, cpuShared: shared },
            };
        } finally {
            entry.busy -= 1;
        }
    };

    const releaseIfDue = (id: WatchDriverId, idleMs: number): void => {
        const at = now();

        if (idleMs <= 0 || releasing || at - (releasedAt.get(id) ?? Number.NEGATIVE_INFINITY) < releaseEveryMs) {
            return;
        }

        releasedAt.set(id, at);
        const work = begin();
        releasing = driverOf(id)
            .then((driver) => driver.release({ idleMs }))
            .then((outcome) => {
                if (!outcome.ok) {
                    log.debug({ driver: id, detail: outcome.detail }, "releasing idle watches failed");
                    return;
                }

                if (outcome.released.length > 0 || outcome.forgotten.length > 0) {
                    log.info(
                        { driver: id, released: outcome.released, forgotten: outcome.forgotten.length },
                        "released idle watches"
                    );
                }
            })
            .catch((error) => log.debug({ error, driver: id }, "releasing idle watches failed"))
            .finally(() => {
                running.delete(work);
                releasing = null;
            });
    };

    return {
        async snapshot(params, signal): Promise<WorktreeSnapshot> {
            const span = begin();

            try {
                return await snapshotOf(params, signal, span);
            } finally {
                running.delete(span);
                releaseIfDue(params.driver, params.releaseIdleMs ?? DEFAULT_RELEASE_IDLE_MS);
            }
        },
        watchers() {
            return [...roots.values()]
                .filter((entry) => entry.state === "ready" && entry.inventory)
                .map((entry) => ({
                    root: entry.root,
                    driver: entry.driver,
                    openedAt: entry.openedAt,
                    lastAnswerAt: entry.lastAnswerAt,
                    instance: entry.watched?.instance ?? "",
                    counters: entry.inventory?.counters() ?? {
                        answers: 0,
                        seeds: 0,
                        reseeds: {
                            "git-state": 0,
                            "ignore-rules": 0,
                            "too-many-paths": 0,
                            "fresh-instance": 0,
                            recrawl: 0,
                            overflow: 0,
                            drift: 0,
                        },
                        reconciles: 0,
                        drifts: 0,
                        fenceTimeouts: 0,
                    },
                }));
        },
        async dispose() {
            for (const [key, entry] of [...roots.entries()]) {
                closeEntry(key, entry);
            }

            await releasing;
            // Before the drivers go: a close that ends a watch still asks the daemon, within the driver's timeouts.
            await Promise.all([...closing]);

            const loaded = await Promise.allSettled([...drivers.values()]);
            drivers.clear();
            await Promise.allSettled(
                loaded.map((result) => (result.status === "fulfilled" ? result.value.dispose() : Promise.resolve()))
            );
        },
    };
}
