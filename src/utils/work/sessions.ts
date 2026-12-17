/**
 * The agent sessions by name (work UX round 4, point 12): the sessions the store names, as the worker of an item or
 * its maker, and the machine's recent sessions from the history index. Each row carries the session's title (the
 * stamp's when it holds one, else the index's), its project, its model, when it was last active and whether a live
 * place answers for it. The read is bounded: the store's own names, at most `limit` recent sessions per harness of
 * the index, and a probe only for the newest sessions active inside the window; it never walks the whole history. A
 * session T3 Code runs goes by the title of its T3 thread.
 */
import type { Database } from "bun:sqlite";
import { listRecentCachedSessions, readCachedSessionNames } from "@genesiscz/utils/agent-sessions/cached-title";
import { harnessDrivers } from "@genesiscz/utils/ai/providers/harness-index";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { Actor, WorkerStamp } from "./model/item";
import type { Liveness } from "./read";

const log = logger.child({ component: "work:sessions" });

/** How far back a session of the machine counts, and which sessions are probed, by default. */
export const SESSION_HOURS = 24;
export const SESSION_LIMIT = 100;
/** The most sessions one read asks for a live place, newest first; the rest answer `live: null`. */
const PROBE_MAX = 40;
const PROBE_CONCURRENCY = 6;
const PROBE_TIMEOUT_MS = 4_000;

export interface SessionRow {
    sessionId: string;
    /** The harness word the store writes ("claude-code", "codex"). */
    harness: string;
    /** The harness's own name ("Claude Code"); null for a word no driver claims. */
    harnessLabel: string | null;
    /** The session's title: the stamp's, else the history index's; null when neither knows one. */
    title: string | null;
    /** The project the session ran in, as the history index or the session's own stamp names it. */
    project: string | null;
    model: string | null;
    /** When it was last active: the index's newest write or the store's newest mark of it, whichever is later. */
    lastAt: string;
    /** A live place answers for it; null when it was not probed (older than the window) or nobody can tell. */
    live: boolean | null;
    /** How many items name it: as their worker, their maker or their assignee. */
    items: number;
    /** The store's projects whose items name it. */
    projects: string[];
}

export interface SessionsResult {
    sessions: SessionRow[];
    truncated: boolean;
}

export interface IndexedSession {
    sessionId: string;
    harness: string;
    title: string | null;
    project: string | null;
    /** Epoch milliseconds of its newest write. */
    lastAt: number;
}

/** What the machine knows of its agent sessions. The handler reads the history index; a test passes its own. */
export interface SessionIndex {
    /** The main sessions active since `since` (epoch ms), newest first, at most `limit` of each harness. */
    recent(input: { since: number; limit: number }): IndexedSession[];
    /** The ones of these sessions that the index holds, by session id. */
    named(sessions: readonly { harness: string; sessionId: string }[]): Map<string, IndexedSession>;
}

export interface SessionsQuery {
    db: Database;
    alive: Liveness;
    index: SessionIndex;
    /** Epoch milliseconds. */
    now: number;
    /** Only the sessions of this project: its items name them, or they ran in it. */
    project?: string;
    /** A part of the title, the id, the harness or the project, without case. */
    q?: string;
    /** Only the sessions a live place answers for. */
    live?: boolean;
    hours?: number;
    limit?: number;
    /**
     * The title of the T3 Code thread each asked session runs in (w_kyrht81c); a session T3 runs goes by it. Absent:
     * every session keeps its harness title.
     */
    threadTitles?: (sessionIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
}

interface HarnessName {
    word: string;
    plugin: string;
    label: string;
    spellings: ReadonlySet<string>;
}

/** Each harness with the word the store writes for it, its plugin id in the history index and its name. */
function harnessNames(): HarnessName[] {
    return harnessDrivers().map((driver) => ({
        word: driver.parts.host.agent,
        plugin: driver.identity.plugin,
        label: driver.identity.label,
        spellings: new Set(
            [driver.id, driver.parts.host.agent, ...driver.identity.aliases].map((s) => s.toLowerCase())
        ),
    }));
}

function harnessOf(names: readonly HarnessName[], word: string): HarnessName | undefined {
    const key = word.toLowerCase();
    return names.find((name) => name.spellings.has(key));
}

/** The history index of this machine (`~/.genesis-tools/claude-history/index.db`), read only, one read per harness. */
export function historySessionIndex(path?: string): SessionIndex {
    const at = path !== undefined ? { path } : {};

    return {
        recent({ since, limit }) {
            return harnessNames().flatMap((harness) => {
                const rows = listRecentCachedSessions({ providerId: harness.plugin, limit, ...at }).filter(
                    (row) => row.mtime >= since
                );
                // The picker's title of the index falls back to the first prompt; a name is the title or the summary.
                const names = readCachedSessionNames({
                    providerId: harness.plugin,
                    sessionIds: rows.map((row) => row.sessionId),
                    ...at,
                });
                return rows.map((row) => ({
                    sessionId: row.sessionId,
                    harness: harness.word,
                    title: names.get(row.sessionId)?.title ?? null,
                    project: row.project,
                    lastAt: row.mtime,
                }));
            });
        },
        named(sessions) {
            const found = new Map<string, IndexedSession>();
            const names = harnessNames();

            for (const harness of names) {
                const ids = sessions
                    .filter((session) => harnessOf(names, session.harness) === harness)
                    .map((session) => session.sessionId);

                for (const [id, row] of readCachedSessionNames({
                    providerId: harness.plugin,
                    sessionIds: ids,
                    ...at,
                })) {
                    found.set(id, {
                        sessionId: id,
                        harness: harness.word,
                        title: row.title,
                        project: row.project,
                        lastAt: row.mtime,
                    });
                }
            }

            return found;
        },
    };
}

interface Sighting {
    sessionId: string;
    harness: string;
    title: string | null;
    model: string | null;
    project: string | null;
    /** The newest store time that names it, ISO. */
    lastAt: string;
    /** The newest stamp's time, so an older stamp does not take its title over a newer one. */
    stampAt: string;
    items: Set<string>;
    projects: Set<string>;
}

interface ItemNames {
    id: string;
    project: string;
    worker: string | null;
    created_by: string;
    created_ts: string;
    updated_ts: string;
    assignee: string | null;
}

function parsed<T>(text: string | null): T | null {
    if (text === null) {
        return null;
    }

    try {
        return SafeJSON.parse(text, { strict: true }) as T;
    } catch (error) {
        log.debug({ error }, "work sessions: a stamp of the store did not parse; it names nobody");
        return null;
    }
}

/** The sessions the store names: the worker of an item, its maker, and an assignee that is one of them. */
function storeSightings(db: Database, project: string | undefined): Map<string, Sighting> {
    const rows = db
        .query<ItemNames, string[]>(
            `SELECT id, project, worker, created_by, created_ts, updated_ts, json_extract(fields, '$.assignee') AS assignee FROM items${project !== undefined ? " WHERE project = ?" : ""}`
        )
        .all(...(project !== undefined ? [project] : []));
    const seen = new Map<string, Sighting>();
    const assigned: { id: string; item: string; project: string; ts: string }[] = [];

    const sight = (who: WorkerStamp | Actor | null, item: ItemNames, ts: string): void => {
        if (who === null || who.kind !== "agent" || who.sessionId === null || who.sessionId.length === 0) {
            return;
        }

        const own = seen.get(who.sessionId);
        const row: Sighting = own ?? {
            sessionId: who.sessionId,
            harness: who.harness,
            title: null,
            model: null,
            project: null,
            lastAt: ts,
            stampAt: "",
            items: new Set(),
            projects: new Set(),
        };

        if (ts >= row.stampAt) {
            row.title = who.sessionTitle ?? row.title;
            row.model = who.model ?? row.model;
            row.stampAt = ts;
        } else {
            row.title = row.title ?? who.sessionTitle;
            row.model = row.model ?? who.model;
        }

        if ("project" in who && who.project !== null) {
            row.project = row.project ?? who.project;
        }

        row.lastAt = ts > row.lastAt ? ts : row.lastAt;
        row.items.add(item.id);
        row.projects.add(item.project);
        seen.set(who.sessionId, row);
    };

    for (const row of rows) {
        sight(parsed<WorkerStamp>(row.worker), row, row.updated_ts);
        sight(parsed<Actor>(row.created_by), row, row.created_ts);

        if (row.assignee !== null && row.assignee.length > 0) {
            assigned.push({ id: row.assignee, item: row.id, project: row.project, ts: row.updated_ts });
        }
    }

    // An assignee names a session only when it is the id of one the store already knows: the harness is never guessed.
    for (const entry of assigned) {
        const row = seen.get(entry.id);

        if (row !== undefined) {
            row.items.add(entry.item);
            row.projects.add(entry.project);
        }
    }

    return seen;
}

function iso(ms: number): string {
    return new Date(ms).toISOString();
}

function later(a: string, b: string): string {
    return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** A probe with a deadline: a place lookup that hangs answers "nobody can tell". */
async function probe(alive: Liveness, row: SessionRow): Promise<boolean | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        return await Promise.race([
            alive(row.sessionId, row.harness),
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
            }),
        ]);
    } catch (error) {
        log.debug({ error, sessionId: row.sessionId }, "work sessions: the live probe failed; live stays unknown");
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function probeNewest(rows: readonly SessionRow[], alive: Liveness): Promise<void> {
    const queue = rows.slice(0, PROBE_MAX);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < queue.length) {
            const row = queue[next];
            next += 1;
            row.live = await probe(alive, row);
        }
    };

    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, queue.length) }, () => worker()));
}

function matches(row: SessionRow, needle: string): boolean {
    return [row.title, row.sessionId, row.harness, row.harnessLabel, row.project, ...row.projects].some(
        (value) => typeof value === "string" && value.toLowerCase().includes(needle)
    );
}

function guarded<T>(what: string, read: () => T, fallback: T): T {
    try {
        return read();
    } catch (error) {
        // The history index is optional: without it the store's own names still answer.
        log.warn({ error }, `work sessions: the history index could not answer ${what}`);
        return fallback;
    }
}

/**
 * The harness of a session by its id (w_avqbr4be): from the store's stamps (a worker or a maker of an item), else from
 * the history index. Null for a name that is no session this machine knows: a person, a role, a team.
 */
export function sessionHarness(db: Database, index: SessionIndex, sessionId: string): string | null {
    for (const column of ["worker", "created_by"] as const) {
        const found = db
            .query<{ harness: string | null }, [string]>(
                `SELECT json_extract(${column}, '$.harness') AS harness FROM items WHERE json_extract(${column}, '$.sessionId') = ? AND json_extract(${column}, '$.kind') = 'agent' LIMIT 1`
            )
            .get(sessionId);

        if (typeof found?.harness === "string" && found.harness.length > 0) {
            return found.harness;
        }
    }

    const asked = harnessNames().map((harness) => ({ harness: harness.word, sessionId }));
    const indexed = guarded("a session's harness", () => index.named(asked), new Map<string, IndexedSession>());
    return indexed.get(sessionId)?.harness ?? null;
}

/** A session T3 Code runs goes by the title of its T3 thread, the name its person sees there (w_kyrht81c). */
async function nameByThread(
    rows: ReadonlyMap<string, SessionRow>,
    threadTitles: SessionsQuery["threadTitles"]
): Promise<void> {
    if (threadTitles === undefined || rows.size === 0) {
        return;
    }

    try {
        const titles = await threadTitles([...rows.keys()]);

        for (const row of rows.values()) {
            row.title = titles.get(row.sessionId) ?? row.title;
        }
    } catch (error) {
        // T3 Code's state is optional: without it every session keeps its harness title.
        log.warn({ error }, "work sessions: the T3 thread titles could not be read");
    }
}

/** The sessions by name, live ones first, then the newest; see the module comment for the bounds. */
export async function namedSessions(query: SessionsQuery): Promise<SessionsResult> {
    const hours = query.hours ?? SESSION_HOURS;
    const limit = query.limit ?? SESSION_LIMIT;
    const since = query.now - hours * 3_600_000;
    const harnesses = harnessNames();
    const rows = new Map<string, SessionRow>();
    const sightings = storeSightings(query.db, query.project);

    for (const seen of sightings.values()) {
        rows.set(seen.sessionId, {
            sessionId: seen.sessionId,
            harness: seen.harness,
            harnessLabel: harnessOf(harnesses, seen.harness)?.label ?? null,
            title: seen.title,
            project: seen.project,
            model: seen.model,
            lastAt: seen.lastAt,
            live: null,
            items: seen.items.size,
            projects: [...seen.projects].sort(),
        });
    }

    const recent = guarded("the recent sessions", () => query.index.recent({ since, limit }), []);
    const wanted = query.project?.toLowerCase();

    for (const session of recent) {
        const known = rows.get(session.sessionId);

        if (known !== undefined) {
            known.title = known.title ?? session.title;
            known.project = session.project ?? known.project;
            known.lastAt = later(known.lastAt, iso(session.lastAt));
            continue;
        }

        if (wanted !== undefined && session.project?.toLowerCase() !== wanted) {
            continue;
        }

        rows.set(session.sessionId, {
            sessionId: session.sessionId,
            harness: session.harness,
            harnessLabel: harnessOf(harnesses, session.harness)?.label ?? null,
            title: session.title,
            project: session.project,
            model: null,
            lastAt: iso(session.lastAt),
            live: null,
            items: 0,
            projects: [],
        });
    }

    const untitled = [...rows.values()].filter((row) => row.title === null || row.project === null);
    const indexed = guarded("the named sessions", () => query.index.named(untitled), new Map<string, IndexedSession>());

    for (const row of untitled) {
        const found = indexed.get(row.sessionId);

        if (found !== undefined) {
            row.title = row.title ?? found.title;
            row.project = row.project ?? found.project;
            row.lastAt = later(row.lastAt, iso(found.lastAt));
        }
    }

    await nameByThread(rows, query.threadTitles);

    const newest = [...rows.values()].sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
    await probeNewest(
        newest.filter((row) => Date.parse(row.lastAt) >= since),
        query.alive
    );

    const needle = query.q?.trim().toLowerCase() ?? "";
    const kept = newest
        .filter((row) => needle === "" || matches(row, needle))
        .filter((row) => query.live !== true || row.live === true)
        .sort((a, b) => Number(b.live === true) - Number(a.live === true));
    return { sessions: kept.slice(0, limit), truncated: kept.length > limit };
}
