import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { runningWidgetRoot } from "@genesiscz/utils/macos/native-inbox";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { WidgetRoster } from "./roster-index";
import { streamWidgetRoster } from "./roster-pages";
import { realWidgetSources, type WidgetSources } from "./snapshot";
import { widgetRoot } from "./storage";

/**
 * The resident watch rewrites the cache after every roster run that changed it, and an unchanged one at least every
 * 55 s, so an older file means its writer stopped or hangs.
 */
export const WIDGET_ROSTER_CACHE_MAX_AGE_MS = 90_000;

/**
 * How often the watch rewrites a roster that did not change, so a reader can still tell a live writer from a stopped
 * one: the safety refresh reads the roster every 30 s, so an unchanged roster is written every second read, well
 * inside `WIDGET_ROSTER_CACHE_MAX_AGE_MS`. A changed roster is written at once.
 */
export const WIDGET_ROSTER_CACHE_HEARTBEAT_MS = 55_000;

/** What a roster shows, without the time it was read: two reads that found the same sessions and agents are equal. */
export function widgetRosterFingerprint(roster: WidgetRoster): string {
    const agents = { ...roster.agents, generatedAt: "" };
    return Bun.hash(
        SafeJSON.stringify({ rows: roster.rows, agents, backfill: roster.backfill }, { strict: true })
    ).toString(36);
}

/**
 * How old a cache the watch still shows at start-up, before its own first read lands (2 s cold at load 75, ~10 s
 * under heavy load). Older than this, the list would mislead more than the "Connecting" placeholder does.
 */
export const WIDGET_ROSTER_WARM_START_MAX_AGE_MS = 24 * 3_600_000;

interface WidgetRosterCacheFile extends WidgetRoster {
    version: 1;
    pid: number;
    writtenAt: number;
}

export function widgetRosterCachePath(root?: string): string {
    return join(widgetRoot(root), "roster-cache.json");
}

function isRosterCache(value: unknown): value is WidgetRosterCacheFile {
    if (!value || typeof value !== "object") {
        return false;
    }

    const file: Partial<Record<keyof WidgetRosterCacheFile, unknown>> = value;
    const agents = file.agents;
    const progress = file.backfill;
    return (
        file.version === 1 &&
        typeof file.pid === "number" &&
        typeof file.writtenAt === "number" &&
        (progress === undefined ||
            (progress !== null &&
                typeof progress === "object" &&
                "revision" in progress &&
                typeof progress.revision === "string" &&
                "cursor" in progress &&
                typeof progress.cursor === "number" &&
                Number.isSafeInteger(progress.cursor) &&
                progress.cursor >= 0)) &&
        Array.isArray(file.rows) &&
        !!agents &&
        typeof agents === "object" &&
        "parents" in agents &&
        Array.isArray(agents.parents) &&
        "orphans" in agents &&
        Array.isArray(agents.orphans)
    );
}

/** Written by the resident watch after each completed roster run: the roster it shows, for one-shot readers. */
export async function writeWidgetRosterCache({
    root,
    roster,
    now = Date.now(),
}: {
    root?: string;
    roster: WidgetRoster;
    now?: number;
}): Promise<void> {
    const path = widgetRosterCachePath(root);
    const file: WidgetRosterCacheFile = { version: 1, pid: process.pid, writtenAt: now, ...roster };
    // An earlier write's failure was already reported to its own caller; this one goes ahead either way.
    const write = (pendingRosterWrites.get(path) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => replaceRosterCache(path, file));
    pendingRosterWrites.set(path, write);

    try {
        await write;
    } finally {
        if (pendingRosterWrites.get(path) === write) {
            pendingRosterWrites.delete(path);
        }
    }
}

/**
 * Writes to one cache file run one at a time, in the order they were asked for: an older roster must never replace
 * a newer one. Every roster run asks for a write, often before the last finished.
 */
const pendingRosterWrites = new Map<string, Promise<void>>();

function replaceRosterCache(path: string, file: WidgetRosterCacheFile): void {
    atomicWriteFileSync(path, SafeJSON.stringify(file, { strict: true }));
}

/** A recent atomic publication survives a restart of its writer. */
export async function readWidgetRosterCache({
    root,
    now = Date.now(),
    maxAgeMs = WIDGET_ROSTER_CACHE_MAX_AGE_MS,
}: {
    root?: string;
    now?: number;
    maxAgeMs?: number;
} = {}): Promise<WidgetRoster | undefined> {
    const path = widgetRosterCachePath(root);
    const file = Bun.file(path);
    if (!(await file.exists())) {
        return undefined;
    }

    try {
        const parsed: unknown = SafeJSON.parse(await file.text(), { strict: true });
        if (!isRosterCache(parsed)) {
            logger.debug({ path }, "Widget roster cache has an unknown shape; reading the index");
            return undefined;
        }

        const age = now - parsed.writtenAt;
        if (age < 0 || age > maxAgeMs) {
            logger.debug({ path, age, writerPid: parsed.pid }, "Widget roster cache is stale; reading the index");
            return undefined;
        }

        return { rows: parsed.rows, agents: parsed.agents, ...(parsed.backfill ? { backfill: parsed.backfill } : {}) };
    } catch (error) {
        logger.debug({ error, path }, "Widget roster cache unreadable; reading the index");
        return undefined;
    }
}

/**
 * The roster the previous watch of this state root last showed, for the first snapshot of a new watch. Its writer is
 * not asked to be alive: the new watch holds the root's lock, so the writer is that previous watch, now gone.
 */
export function readWarmStartRoster(root?: string): Promise<WidgetRoster | undefined> {
    return readWidgetRosterCache({ root, maxAgeMs: WIDGET_ROSTER_WARM_START_MAX_AGE_MS });
}

/** Where a roster came from: the running widget watch's published cache, or a cold read of this process. */
export type WidgetRosterOrigin = "widget-roster" | "scan";

/**
 * The session roster for any reader outside the widget (the session watch, `ai sessions active`): the running widget
 * watch's published roster when it is fresh (about 3 ms; the watch follows every transcript and rewrites it on each
 * change), else the same cold read the widget itself does (`streamWidgetRoster`). `prefer: "scan"` skips the cache;
 * `prefer: "widget-roster"` refuses the cold read and returns undefined with no fresh cache.
 */
export async function currentWidgetRoster({
    root,
    prefer = "auto",
}: {
    root?: string;
    prefer?: "auto" | WidgetRosterOrigin;
} = {}): Promise<{ roster: WidgetRoster; origin: WidgetRosterOrigin } | undefined> {
    if (prefer !== "scan") {
        const cached = await readWidgetRosterCache({ root });
        if (cached && !cached.backfill) {
            return { roster: cached, origin: "widget-roster" };
        }

        if (prefer === "widget-roster") {
            return undefined;
        }

        logger.debug(
            { root, backfill: !!cached?.backfill },
            "no complete widget roster cache; reading the roster cold"
        );
    }

    return { roster: await streamWidgetRoster(), origin: "scan" };
}

/**
 * The sources a one-shot snapshot reads: the running watch's roster when it has a fresh one, so the settings page
 * does not rebuild the agents tree cold (1.8 s of CPU), and the index otherwise. Everything else is read fresh.
 */
export async function oneShotWidgetSources(root?: string, { requireComplete = false } = {}): Promise<WidgetSources> {
    const roster = await readWidgetRosterCache({ root });
    if (!roster && !requireComplete) {
        const directory = widgetRoot(root);
        const lock = Bun.file(join(directory, "worker.lock"));
        if (
            (await lock.exists()) &&
            Date.now() - lock.lastModified < WIDGET_ROSTER_CACHE_MAX_AGE_MS &&
            runningWidgetRoot({ root: directory })
        ) {
            // The watch just took the lock and is preparing its first page. Settings subscribes to the file.
            return {
                ...realWidgetSources,
                sessions: async () => [],
                agents: async () => ({ generatedAt: "", parents: [], orphans: [] }),
                rosterStatus: () => ({ loading: true }),
            };
        }
    }
    if (!roster || (requireComplete && roster.backfill)) {
        let reading: Promise<WidgetRoster> | undefined;
        const read = () => (reading ??= streamWidgetRoster());
        return {
            ...realWidgetSources,
            sessions: async () => (await read()).rows,
            agents: async () => (await read()).agents,
        };
    }

    return {
        ...realWidgetSources,
        sessions: async () => roster.rows,
        agents: async () => roster.agents,
        rosterStatus: () => ({ loading: !!roster.backfill }),
    };
}
