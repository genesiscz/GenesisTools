import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { decisionFiles } from "@app/question/lib/decisions/read";
import { logDir } from "@app/question/lib/log-store";
import { sessionMessageQueueRoot } from "@genesiscz/utils/agent-sessions/message-queue";
import { databaseStamp } from "@genesiscz/utils/database/read-snapshot";
import {
    createWatcher,
    DEFAULT_IGNORE_PATTERNS,
    SQLITE_LOCK_FILE_IGNORE_GLOBS,
    type WatcherSubscription,
    watchPath,
} from "@genesiscz/utils/fs/watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { nativeInboxState } from "@genesiscz/utils/macos/native-inbox";
import { profiler } from "@genesiscz/utils/profile";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { workDbPath } from "@genesiscz/utils/work/store/db";
import { prepareWidgetAsset } from "../composer/assets";
import { widgetDispatcher } from "../composer/dispatch";
import { type OutboxDispatcher, processWidgetOutbox } from "../composer/engine";
import { recoverWidgetOutbox } from "../composer/outbox";
import { rememberedWidgetSources } from "./remembered-sources";
import {
    readWarmStartRoster,
    WIDGET_ROSTER_CACHE_HEARTBEAT_MS,
    widgetRosterFingerprint,
    writeWidgetRosterCache,
} from "./roster-cache";
import {
    type WidgetRosterProvider,
    type WidgetRosterScope,
    widgetRosterChange,
    widgetSessionRoots,
} from "./roster-index";
import { WidgetRosterReader } from "./roster-reader";
import { widgetSnapshot } from "./snapshot";
import { readWidgetState, widgetRoot } from "./storage";

const prof = profiler.scope("widget");

/** The safety refresh: a roster read and a snapshot, for changes no file event reported. */
const SAFETY_MS = 30_000;
/** The safety refresh while nobody can see the widget; below the maximum age of the roster cache. */
const AWAY_SAFETY_MS = 60_000;
/** With an inbox source unwatched, the safety refresh is what notices its changes. */
const DEGRADED_SAFETY_MS = 5000;
/** Every this many safety ticks the whole catalog is refreshed, for changes outside the watched session roots. */
const FULL_REFRESH_TICKS = 20;
/** Every this many safety ticks a snapshot is built with no event; a roster run that found a change builds its own. */
const SAFETY_SNAPSHOT_TICKS = 4;
/** Inbox sessions whose cards every snapshot carries beside the selected one's (`widgetSnapshot({ warm })`). */
export const WARM_SESSIONS = 16;

/**
 * How long an inbox item newly published in its session's slot took from its receipt, or undefined when that does
 * not measure the watch: the item arrived before this watch started, or while an older item was still published in
 * the same slot. A session shows one pending item at a time, so such an item waited for the older one to be answered,
 * not for a snapshot; timed from its own receipt, a decision posted behind another read as a 37 s publish
 * (2026-11-05, d_3 behind d_2 of one session).
 */
export function inboxPublishDelay(options: {
    at: number;
    /** When the slot's previous item was last published, if the slot held one. */
    previousSeenAt?: number;
    startedAt: number;
    now: number;
}): number | undefined {
    const latency = options.now - options.at;
    if (options.at < options.startedAt || latency < 0) {
        return undefined;
    }

    if (options.previousSeenAt !== undefined && options.at <= options.previousSeenAt) {
        return undefined;
    }

    return latency;
}

export async function watchWidget({
    root,
    selectedKey,
    signal,
    emit,
    selections,
    attention,
    dependencies = {},
}: {
    root?: string;
    selectedKey?: string;
    signal: AbortSignal;
    emit: (snapshot: Awaited<ReturnType<typeof widgetSnapshot>>, serialized: string) => void | Promise<void>;
    /**
     * The widget's picks as they happen (`{"select": key}` lines on stdin): the next snapshot names that session at
     * once, without waiting for the `selection` action to reach `state.json` (a process and a debounce, about 0.5 s).
     */
    selections?: (listener: (key: string, decision?: { id: string; token: string }) => void) => () => void;
    /** Whether nobody can see the widget (`{"away":true}` lines on stdin): the roster and the safety refresh slow down. */
    attention?: (listener: (away: boolean) => void) => () => void;
    dependencies?: {
        prepare?: typeof prepareWidgetAsset;
        snapshot?: typeof widgetSnapshot;
        dispatcher?: OutboxDispatcher;
        inboxPaths?: { answerLog: string; database: string; decisions: string; work?: string; config?: string };
        watchInbox?: typeof createWatcher;
        watchSessions?: typeof createWatcher;
        sessionRoots?: Record<WidgetRosterProvider, string[]>;
        writeRosterCache?: typeof writeWidgetRosterCache;
    };
}): Promise<void> {
    const directory = widgetRoot(root);
    await mkdir(directory, { recursive: true });
    await withFileLock(
        join(directory, "worker.lock"),
        async () => {
            // Cold-start phases, as milliseconds since this process started (the app waits on the first snapshot).
            prof.record("start lock", performance.now());
            // This lock is the widget's "running" signal; refreshing now keeps the plugin hooks' state file current.
            nativeInboxState({ refresh: true });
            await recoverWidgetOutbox(directory);
            const jobs = new Map<string, { revision: number; controller: AbortController; done: Promise<void> }>();
            const dispatcher = dependencies.dispatcher ?? widgetDispatcher({ signal });
            const prepare = dependencies.prepare ?? prepareWidgetAsset;
            let roster: WidgetRosterReader | undefined;
            const sources = rememberedWidgetSources();
            const readSnapshot: typeof widgetSnapshot =
                dependencies.snapshot ??
                ((options) =>
                    widgetSnapshot({
                        ...options,
                        sources: {
                            ...sources,
                            sessions: async () => roster?.rows ?? [],
                            agents: async () => roster?.agents ?? { generatedAt: "", parents: [], orphans: [] },
                            rosterStatus: () => ({
                                loading:
                                    !!roster?.backfill || (!roster?.agents.generatedAt && (roster?.loading ?? true)),
                                error: roster?.error,
                            }),
                        },
                    }));
            let dispatchTask: Promise<void> | undefined;
            let rosterCacheWrite: Promise<void> | undefined;
            const writeRosterCache = dependencies.writeRosterCache ?? writeWidgetRosterCache;
            let last = "";
            const startedAt = Date.now();
            let emitted = false;
            /** Per session slot: the item last published there, and when it was last published. */
            const profiledInbox = new Map<string, { at: number; id: string; seenAt: number }>();
            /** The widget's latest pick, until `state.json` names it too. */
            let picked: string | undefined;
            let decisionLookup: { id: string; token: string } | undefined;
            /** The last snapshot sent, so a decision link can ride on it at once (`showDecisionNow`). */
            let lastSnapshot: Awaited<ReturnType<typeof widgetSnapshot>> | undefined;
            /**
             * A decision link (`tools hub widget show-decision`) writes `state.showDecision`. A full refresh rebuilds
             * the whole snapshot first, and waits for a refresh already running: 0.5 to 1.3 s on 2026-10-27 at load 60
             * to 100, up to 14 s at load 600. So the last snapshot goes out again at once with the new state; the
             * widget acts on `showDecision.at` it has not seen, and the full refresh follows as before.
             */
            const showDecisionNow = async () => {
                if (!lastSnapshot || signal.aborted) {
                    return;
                }
                const state = await readWidgetState(directory).catch((error: unknown) => {
                    logger.debug({ error }, "Widget state unreadable for a decision link");
                    return undefined;
                });
                const request = state?.showDecision;
                if (
                    !state ||
                    !request ||
                    state.revision <= lastSnapshot.state.revision ||
                    request.at === lastSnapshot.state.showDecision?.at ||
                    signal.aborted
                ) {
                    return;
                }
                lastSnapshot = { ...lastSnapshot, state };
                prof.record("show-decision fast path", Date.now() - request.at, `id=${request.id}`);
                last = SafeJSON.stringify(lastSnapshot, { strict: true });
                await emit(lastSnapshot, last);
            };
            /** The stores as they were when the last snapshot began to read them. */
            let storesRead: string | undefined;
            let storesNow: () => string | undefined = () => "";
            const refresh = async () => {
                storesRead = storesNow();
                const state = await readWidgetState(directory);
                if (picked && state.selectedKey === picked) {
                    picked = undefined;
                }
                const referenced = new Set([
                    ...Object.values(state.drafts).flatMap((draft) => draft.assetIds),
                    ...state.outgoing
                        .filter((message) => !["sent", "cancelled", "unknown"].includes(message.state))
                        .flatMap((message) => message.assetIds),
                ]);
                for (const [id, job] of jobs) {
                    const asset = state.assets[id];
                    if (!referenced.has(id) || asset?.type !== "video" || asset.revision !== job.revision) {
                        job.controller.abort();
                    }
                }
                for (const id of referenced) {
                    const asset = state.assets[id];
                    const old = jobs.get(id);
                    if (
                        asset?.type !== "video" ||
                        asset.status !== "pending" ||
                        old?.revision === asset.revision ||
                        signal.aborted
                    ) {
                        continue;
                    }
                    old?.controller.abort();
                    const controller = new AbortController();
                    const abort = () => controller.abort();
                    signal.addEventListener("abort", abort, { once: true });
                    const done = (async () => {
                        await old?.done;
                        if (!controller.signal.aborted) {
                            await prepare({ root: directory, id, signal: controller.signal });
                        }
                    })()
                        .catch((error) => {
                            logger.debug({ error, id }, "Widget video preparation ended");
                        })
                        .finally(() => {
                            signal.removeEventListener("abort", abort);
                            if (jobs.get(id)?.controller === controller) {
                                jobs.delete(id);
                            }
                        });
                    jobs.set(id, { revision: asset.revision, controller, done });
                }
                if (!dispatchTask && !signal.aborted) {
                    dispatchTask = processWidgetOutbox({ root: directory, dispatcher, signal })
                        .catch((error) => logger.warn({ error }, "Widget outgoing processing stopped"))
                        .finally(() => {
                            dispatchTask = undefined;
                        });
                }
                // A snapshot reads a few new card images at most; the rest arrive with the next one, taken at once.
                const snapshot = await prof.measureAsync("watch snapshot", () =>
                    readSnapshot({
                        root: directory,
                        selectedKey: selectedKey ?? picked,
                        decisionLookup,
                        refresh: false,
                        warm: WARM_SESSIONS,
                        onImagesDeferred: () => void requestRefresh(),
                    })
                );
                // A state-only publication can finish while this snapshot is rebuilding its older card list.
                if (lastSnapshot && lastSnapshot.state.revision > snapshot.state.revision) {
                    snapshot.state = lastSnapshot.state;
                }
                const fingerprint = SafeJSON.stringify(snapshot, { strict: true });
                if (fingerprint !== last && !signal.aborted) {
                    last = fingerprint;
                    if (prof.enabled && snapshot.notifications?.complete) {
                        const active = new Set<string>();
                        for (const session of snapshot.notifications.sessions) {
                            for (const item of [session.unreadItem, session.pendingItem]) {
                                if (!item || item.kind === "result") {
                                    continue;
                                }
                                const key = item.key + (item.needsAnswer ? "|pending" : "|unread");
                                active.add(key);
                                const previous = profiledInbox.get(key);
                                const now = Date.now();
                                profiledInbox.set(key, { id: item.id, at: item.at, seenAt: now });
                                if (previous?.id === item.id && previous.at === item.at) {
                                    continue;
                                }

                                const latency = inboxPublishDelay({
                                    at: item.at,
                                    previousSeenAt: previous?.seenAt,
                                    startedAt,
                                    now,
                                });
                                if (latency !== undefined) {
                                    prof.record("inbox receipt-to-publish", latency, `id=${item.id}`);
                                }
                            }
                        }
                        for (const key of profiledInbox.keys()) {
                            if (!active.has(key)) {
                                profiledInbox.delete(key);
                            }
                        }
                    }
                    if (!emitted) {
                        emitted = true;
                        prof.record(
                            "start first snapshot",
                            performance.now(),
                            snapshot.rosterLoading ? "roster loading" : `sessions=${snapshot.sessions.length}`
                        );
                    }
                    lastSnapshot = snapshot;
                    await emit(snapshot, fingerprint);
                }
            };
            // The running refresh loop. Shutdown awaits it, so a refresh that was mid-flight at abort cannot
            // start an outbox processor or a video job after the worker lock is released.
            let refreshing: Promise<void> | undefined;
            let requested = false;
            const requestRefresh = async () => {
                requested = true;
                if (refreshing) {
                    return;
                }
                refreshing = (async () => {
                    try {
                        while (requested && !signal.aborted) {
                            requested = false;
                            await refresh();
                        }
                    } catch (error) {
                        if (!signal.aborted) {
                            logger.warn({ error }, "Widget refresh failed");
                        }
                    } finally {
                        refreshing = undefined;
                    }
                })();
                await refreshing;
            };
            if (!dependencies.snapshot) {
                let rosterReady = false;
                /** The roster the last snapshot was built from, and when it was last written to the cache. */
                let rosterShown: { fingerprint: string; failed: boolean; writtenAt: number } | undefined;
                roster = new WidgetRosterReader({
                    changed: () => {
                        if (!rosterReady) {
                            rosterReady = true;
                            prof.record("start first roster", performance.now());
                        }
                        // One-shot snapshots (the settings page) read this instead of rebuilding the tree cold.
                        if (roster && !roster.error && roster.agents.generatedAt) {
                            const { rows, agents, backfill } = roster;
                            // A run that found the same sessions and agents (the safety read of an idle roster)
                            // rebuilds no second snapshot and rewrites no 1.1 MB cache; the cache still gets a
                            // heartbeat write so its readers see a live writer.
                            const fingerprint = widgetRosterFingerprint({ rows, agents, backfill });
                            const now = Date.now();
                            const unchanged =
                                rosterShown !== undefined &&
                                !rosterShown.failed &&
                                rosterShown.fingerprint === fingerprint;
                            if (
                                unchanged &&
                                rosterShown &&
                                now - rosterShown.writtenAt < WIDGET_ROSTER_CACHE_HEARTBEAT_MS
                            ) {
                                return;
                            }

                            rosterShown = { fingerprint, failed: false, writtenAt: now };
                            // Kept so shutdown waits for it inside the worker lock: one landing after a replacement
                            // watch took the lock would put this older roster over that watch's newer one. Writes
                            // run in order (roster-cache.ts), so the latest settles after every earlier one.
                            rosterCacheWrite = writeRosterCache({
                                root: directory,
                                roster: { rows, agents, backfill },
                            }).catch((error) => {
                                logger.debug({ error }, "Widget roster cache not written");
                            });
                            if (unchanged) {
                                return;
                            }
                        } else if (rosterShown) {
                            // A failed run shows its error; the next good run rebuilds the snapshot even when its
                            // roster equals the one before the failure.
                            rosterShown = { ...rosterShown, failed: true };
                        }

                        void requestRefresh();
                        if (roster?.backfill) {
                            // One outstanding page. Even a slow snapshot writer cannot accumulate a queue of copies.
                            return Promise.all([refreshing, rosterCacheWrite]).then(() => undefined);
                        }
                    },
                });
                // The first read of a fresh worker takes seconds; until it lands, show what the previous watch of this
                // root last showed, and start that read now so the worker boots while the watchers are set up.
                const warm = await readWarmStartRoster(directory);
                if (warm) {
                    roster.seed(warm);
                }
                prof.record("start roster cache", performance.now(), warm ? "seeded" : "none");
                roster.refresh();
            }
            const subscription = watchPath(
                join(directory, "state.json"),
                () => {
                    void showDecisionNow().catch((error) =>
                        logger.debug({ error }, "Widget decision link was not published")
                    );
                    return requestRefresh();
                },
                { debounceMs: 180 }
            );
            const stopSelections = selections?.((key, decision) => {
                picked = key;
                decisionLookup = decision;
                void requestRefresh();
            });
            let queueSubscription: WatcherSubscription | undefined;
            const inboxSubscriptions: WatcherSubscription[] = [];
            const sessionSubscriptions: WatcherSubscription[] = [];
            let inboxDegraded = false;
            let sessionsDegraded = false;
            let safetyTicks = 0;
            let away = false;
            let cancelSafety: (() => void) | undefined;
            const scheduleSafety = () => {
                if (signal.aborted) {
                    return;
                }
                const timer = setTimeout(
                    () => {
                        safetyTicks++;
                        roster?.refresh();
                        if (sessionsDegraded || safetyTicks % FULL_REFRESH_TICKS === 0) {
                            roster?.request(["all"]);
                        }
                        if (inboxDegraded || safetyTicks % SAFETY_SNAPSHOT_TICKS === 0) {
                            void requestRefresh();
                        }
                        scheduleSafety();
                    },
                    inboxDegraded ? DEGRADED_SAFETY_MS : away ? AWAY_SAFETY_MS : SAFETY_MS
                );
                cancelSafety = () => clearTimeout(timer);
            };
            const stopAttention = attention?.((next) => {
                if (next === away) {
                    return;
                }

                away = next;
                roster?.setAway(next);
                if (cancelSafety) {
                    cancelSafety();
                    scheduleSafety();
                }

                if (!next) {
                    void requestRefresh();
                }
            });
            try {
                const queueDirectory = sessionMessageQueueRoot();
                try {
                    await mkdir(queueDirectory, { recursive: true, mode: 0o700 });
                    queueSubscription = await createWatcher(queueDirectory, requestRefresh, {
                        debounceMs: 180,
                        filter: (event) => event.path.endsWith(".json"),
                    });
                } catch (error) {
                    logger.warn(
                        { error, directory: queueDirectory },
                        "Widget session queue events unavailable; using safety refresh"
                    );
                }
                const configured = dependencies.inboxPaths ?? {
                    answerLog: logDir(),
                    database: toolDataDir("question", "qa.db"),
                    decisions: decisionFiles().file,
                    // The session to-do items live in the work store (work-items P9).
                    work: workDbPath(),
                    config: toolDataDir("hub", "config.json"),
                };
                const paths = {
                    answerLog: resolve(configured.answerLog),
                    database: resolve(configured.database),
                    decisions: resolve(configured.decisions),
                    config: configured.config ? resolve(configured.config) : null,
                    work: configured.work !== undefined ? resolve(configured.work) : null,
                };
                const directories = [
                    ...new Set([
                        paths.answerLog,
                        ...(paths.config ? [dirname(paths.config)] : []),
                        dirname(paths.database),
                        dirname(paths.decisions),
                        ...(paths.work !== null ? [dirname(paths.work)] : []),
                    ]),
                ];
                const roots = directories.filter(
                    (directory) =>
                        !directories.some(
                            (parent) =>
                                directory !== parent &&
                                directory.startsWith(parent.endsWith(sep) ? parent : parent + sep)
                        )
                );
                const stores = [paths.database, ...(paths.work !== null ? [paths.work] : [])];
                const walFiles = new Set(stores.map((path) => `${path}-wal`));
                // A store that cannot be stamped is not "unchanged": the snapshot is built and names what it cannot read.
                storesNow = () => {
                    try {
                        return stores.map(databaseStamp).join("|");
                    } catch (error) {
                        logger.debug({ error }, "Widget stores cannot be stamped");
                        return undefined;
                    }
                };
                // Every process that opens and closes a store makes and removes its WAL, also with nothing to write. The
                // inbox polls of the open sessions do that about seven times a minute, and each one built a snapshot.
                const inboxChanged = (events: { path: string }[]) => {
                    if (events.every((event) => walFiles.has(event.path))) {
                        const stamp = storesNow();

                        if (stamp !== undefined && stamp === storesRead) {
                            return;
                        }
                    }

                    return requestRefresh();
                };
                const watchInbox = dependencies.watchInbox ?? createWatcher;
                for (const sourceDirectory of roots) {
                    if (signal.aborted) {
                        break;
                    }
                    try {
                        await mkdir(sourceDirectory, { recursive: true });
                        inboxSubscriptions.push(
                            await watchInbox(sourceDirectory, inboxChanged, {
                                debounceMs: 100,
                                // This process opens qa.db and work.db: the watch must never open and close their
                                // lock-bearing files, so it ignores them and reads a write from the -wal file.
                                ignorePatterns: [...DEFAULT_IGNORE_PATTERNS, ...SQLITE_LOCK_FILE_IGNORE_GLOBS],
                                filter: (event) =>
                                    event.path === paths.config ||
                                    walFiles.has(event.path) ||
                                    event.path === paths.decisions ||
                                    (dirname(event.path) === paths.answerLog && event.path.endsWith(".jsonl")),
                            })
                        );
                        logger.debug({ directory: sourceDirectory, paths }, "Watching Widget inbox sources");
                    } catch (error) {
                        inboxDegraded = true;
                        logger.warn(
                            { error, directory: sourceDirectory },
                            "Widget inbox source events unavailable; using safety refresh"
                        );
                    }
                }
                if (roster) {
                    sessionsDegraded = !(await watchSessionRoots({
                        roster,
                        roots: dependencies.sessionRoots ?? widgetSessionRoots(),
                        watch: dependencies.watchSessions ?? createWatcher,
                        subscriptions: sessionSubscriptions,
                        signal,
                    }));
                }
                prof.record("start watchers armed", performance.now());
                scheduleSafety();
                // The full refresh catches up behind the first read, in the same resident worker.
                roster?.request(["all"], { immediate: true });
                await requestRefresh();
                await new Promise<void>((resolve) => {
                    if (signal.aborted) {
                        resolve();
                    } else {
                        signal.addEventListener("abort", () => resolve(), { once: true });
                    }
                });
            } finally {
                stopSelections?.();
                stopAttention?.();
                cancelSafety?.();
                roster?.stop();
                await subscription.unsubscribe();
                await queueSubscription?.unsubscribe();
                for (const subscription of [...inboxSubscriptions, ...sessionSubscriptions]) {
                    try {
                        await subscription.unsubscribe();
                    } catch (error) {
                        logger.warn({ error }, "Widget watcher cleanup failed");
                    }
                }
                await refreshing;
                for (const job of jobs.values()) {
                    job.controller.abort();
                }
                await Promise.allSettled([...jobs.values()].map((job) => job.done));
                await dispatchTask;
                // The roster is stopped above, so no write starts after this one.
                await rosterCacheWrite;
            }
        },
        // The previous watch of a widget that an app build just reopened is often still shutting down: it waits for
        // a refresh in flight (up to 14 s at load 600) and for its outbox. A short wait failed the new watch with
        // "Failed to acquire file lock", and the widget then showed "Lost the connection" with no watch at all
        // (2026-11-12 05:57). A second watch of a live widget still gives up, only later. The wait ends at once when
        // the watch is stopped (stdin closed, SIGTERM, a code change), and a lock it takes after that runs nothing.
        { timeoutMs: WORKER_LOCK_WAIT_MS, signal }
    ).catch((error: unknown) => {
        // A watch stopped while it waited for the lock ends like a watch stopped while it ran.
        if (signal.aborted && error === signal.reason) {
            return;
        }

        throw error;
    });
}

/** How long a new watch waits for the previous one to release `worker.lock`. */
export const WORKER_LOCK_WAIT_MS = 30_000;

/**
 * Watches every provider's session roots and turns each burst of transcript changes into one roster request with
 * the index scopes it can affect. Returns false when a root could not be watched; the safety refresh then
 * refreshes the whole catalog on every tick instead.
 */
async function watchSessionRoots({
    roster,
    roots,
    watch,
    subscriptions,
    signal,
}: {
    roster: WidgetRosterReader;
    roots: Record<WidgetRosterProvider, string[]>;
    watch: typeof createWatcher;
    subscriptions: WatcherSubscription[];
    signal: AbortSignal;
}): Promise<boolean> {
    const onEvents = (events: { path: string }[]) => {
        const scopes = new Set<WidgetRosterScope>();
        // The changed files by scope, so the roster refreshes those transcripts instead of the scope's whole listing.
        const paths = new Map<WidgetRosterScope, Set<string>>();
        let read = false;
        const parentPaths = new Set<string>();
        let listed: Map<string, string> | undefined;
        const listedParent = (sessionId: string) => {
            listed ??= new Map(roster.agents.parents.map((parent) => [parent.sessionId, parent.filePath]));
            const file = listed.get(sessionId);
            if (!file) {
                return false;
            }
            parentPaths.add(file);
            return true;
        };
        for (const event of events) {
            const change = widgetRosterChange({ path: event.path, roots, listedParent });
            if (change === "read") {
                read = true;
            } else if (change) {
                scopes.add(change);
                paths.set(change, (paths.get(change) ?? new Set()).add(event.path));
            }
        }
        if (read || scopes.size > 0) {
            roster.request(scopes, { read, paths, parentPaths: parentPaths.size ? parentPaths : undefined });
        }
    };
    const all = [...new Set([...roots.claude, ...roots.codex, ...roots.grok])];
    let complete = true;
    for (const root of all) {
        if (signal.aborted) {
            break;
        }
        if (!existsSync(root)) {
            // A home that does not exist yet (another account) is found by the periodic full refresh.
            logger.debug({ root }, "Widget session root absent; not watched");
            continue;
        }
        try {
            // No debounce here: the roster request coalesces a burst itself, and a trailing debounce would never fire
            // while a busy transcript keeps writing.
            subscriptions.push(
                await watch(root, onEvents, {
                    debounceMs: 0,
                    ignorePatterns: [],
                    filter: (event) =>
                        widgetRosterChange({ path: event.path, roots, listedParent: () => true }) !== undefined,
                })
            );
        } catch (error) {
            complete = false;
            logger.warn({ error, root }, "Widget session root events unavailable; the safety refresh covers it");
        }
    }
    logger.debug({ roots: all.length, complete }, "Watching Widget session roots");
    return complete;
}

/** Splits stdin chunks into lines; a partial line waits for the rest, and a runaway one is dropped. */
export class StdinLines {
    private rest = "";

    constructor(private readonly onLine: (line: string) => void) {}

    readonly push = (chunk: Buffer | string): void => {
        const lines = (this.rest + chunk.toString()).split("\n");
        const rest = lines.pop() ?? "";
        this.rest = rest.length > 4096 ? "" : rest;
        for (const line of lines) {
            if (line.trim()) {
                this.onLine(line);
            }
        }
    };
}

/** The session key of a `{"select": "<key>"}` control line from the widget, else undefined. */
export function widgetDecisionLine(line: string): { id: string; token: string } | undefined {
    try {
        const value: unknown = SafeJSON.parse(line, { strict: true });
        if (
            value &&
            typeof value === "object" &&
            "decision" in value &&
            "token" in value &&
            typeof value.decision === "string" &&
            value.decision &&
            typeof value.token === "string" &&
            value.token
        ) {
            return { id: value.decision, token: value.token };
        }
    } catch (error) {
        logger.debug({ error }, "Widget decision control line ignored");
    }
    return undefined;
}

export function widgetSelectionLine(line: string): string | undefined {
    try {
        const value: unknown = SafeJSON.parse(line, { strict: true });
        if (
            value &&
            typeof value === "object" &&
            "select" in value &&
            typeof value.select === "string" &&
            value.select
        ) {
            return value.select;
        }
    } catch (error) {
        logger.debug({ error }, "Widget control line ignored");
    }

    return undefined;
}
