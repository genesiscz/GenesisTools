/**
 * One feed of the journal per process. A subscriber hears which items changed since the last report; a browser tab of
 * the dashboard reads it through the web door. The feed reads the journal head on a timer, on one connection that
 * stays open.
 *
 * It does not watch the folder of the database. On macOS the folder watch (@parcel/watcher on FSEvents) opens and
 * closes a file to tell a create from a rename, and a close of `work.db-shm` or `work.db` in this process drops every
 * POSIX lock the process holds on that file, the locks of the open connection included. The next opener in another
 * process then truncates the wal-index under this process, which dies with a bus error inside SQLite (the live
 * dashboard, twice on 2026-12-07; the close was traced to `FSEventsCallback`).
 */
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { integrationsPath } from "../integrations/settings";
import { workConfigPath } from "../rules/load";
import { openWorkDb, workDbPath } from "./db";
import { journalHead } from "./rows";
import { type ChangedFact, subjectsOfChanges, subjectsOfWatches, type WorkSubject } from "./subjects";

const log = logger.child({ component: "work:feed" });

export interface WorkChange {
    /** The journal position after these changes. */
    seq: number;
    /** The ids of the items that changed. */
    items: string[];
    /** The request ids of the writes, so a tab can drop the echo of its own write. */
    requests: string[];
    /** How many of the changes came from a write that named no request id. */
    unnamed: number;
    /** What these changes touch. Absent from an older server: then everything is stale. */
    subjects?: WorkSubject[];
    /** `WorkFeed.outside()` after these changes. */
    outside?: number;
    /** The items whose watches were set or taken off: no change of the item, so nothing to tell a person about. */
    watched?: string[];
}

export interface WorkFeed {
    /** The journal position up to which every change is reported. */
    head(): number;
    /**
     * Grows with every change that the journal does not hold (a watch, a tag's colour, a sprint, a settings file), so a
     * reader that was away sees that one came. It starts at the time, so it also differs after a restart.
     */
    outside(): number;
    subscribe(onChange: (change: WorkChange) => void): () => void;
    /** Reads the journal now and reports what is new. The timer calls it. */
    check(): void;
}

// This read is the upper bound of the delay a tab sees. Measured on 2026-12-07 with a CLI write beside an open
// stream and no folder watch: at 1 s, each of eleven changes reached the stream between 0.75 s before and 0.47 s
// after the CLI had ended. The read is one indexed query.
const POLL_MS = 1000;
/** The most journal rows one read takes: a long backlog is reported in several events. */
const BATCH_ROWS = 500;

export function createWorkFeed(
    options: { path?: string; settingsPaths?: readonly string[]; pollMs?: number; batchRows?: number } = {}
): WorkFeed {
    const path = options.path ?? workDbPath();
    const settingsPaths = options.settingsPaths ?? [workConfigPath(), integrationsPath()];
    const listeners = new Set<(change: WorkChange) => void>();
    let db: Database | null = null;
    let last = 0;
    let armed = false;
    let unjournaled = 0;
    // Every watch as one line, item first. The journal holds no watch, so a new one is seen only by comparing.
    let watches = new Set<string>();

    const readWatches = (source: Database): Set<string> =>
        new Set(
            source
                .query<{ item: string; who: string }, []>("SELECT item, who FROM watches")
                .all()
                .map((row) => `${row.item}\n${row.who}`)
        );

    // What the journal does not hold, one fingerprint per subject: a tag's colour, a sprint, a machine setting.
    const readOutside = (source: Database): Map<"tags" | "sprints" | "settings", string> => {
        const rows = (table: "tags" | "sprints") =>
            SafeJSON.stringify(source.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
        const print = (path: string) => {
            const file = statSync(path, { throwIfNoEntry: false });
            return file === undefined ? "" : `${file.mtimeMs} ${file.size} ${file.ino}`;
        };
        return new Map([
            ["tags", rows("tags")],
            ["sprints", rows("sprints")],
            ["settings", settingsPaths.map(print).join("\n")],
        ]);
    };
    let outside = new Map<"tags" | "sprints" | "settings", string>();

    const store = (): Database => {
        if (db === null) {
            db = openWorkDb(path);
            last = journalHead(db);
            watches = readWatches(db);
            outside = readOutside(db);
            unjournaled = Date.now();
        }

        return db;
    };

    const batchRows = options.batchRows ?? BATCH_ROWS;

    const check = (): void => {
        const source = store();
        const head = journalHead(source);
        const now = readWatches(source);
        const flipped = [...now.symmetricDifference(watches)];
        const watched = [...new Set(flipped.map((line) => line.slice(0, line.indexOf("\n"))))];
        watches = now;
        const seen = readOutside(source);
        const rewritten = [...seen].flatMap(([name, print]) => (outside.get(name) === print ? [] : [name]));
        outside = seen;

        if (watched.length > 0 || rewritten.length > 0) {
            unjournaled += 1;
        }

        if (head <= last && watched.length === 0 && rewritten.length === 0) {
            return;
        }

        const rows = source
            .query<
                {
                    seq: number;
                    item: string;
                    kind: ChangedFact["kind"];
                    other: string | null;
                    movedTo: string | null;
                    request: string | null;
                },
                [number, number, number]
            >(
                // A link or an unlink changes what the item at its other end shows too (a parent's children).
                `SELECT seq, item, kind, request,
                    json_extract(payload, '$.set.project') AS movedTo,
                    CASE WHEN kind IN ('linked', 'unlinked') THEN json_extract(payload, '$.to') END AS other
                 FROM changes WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`
            )
            // Nothing above the head read just before: a write between the two reads would be reported twice.
            .all(last, head, batchRows);
        const end = rows.at(-1);
        last = end !== undefined && rows.length === batchRows ? end.seq : Math.max(head, last);

        if (last < head) {
            // The rest comes on a later turn of the loop, so requests are answered between two batches.
            setImmediate(check);
        }

        const change: WorkChange = {
            seq: last,
            items: [...new Set(rows.flatMap((row) => (row.other !== null ? [row.item, row.other] : [row.item])))],
            requests: [...new Set(rows.flatMap((row) => (row.request !== null ? [row.request] : [])))],
            // What is outside the journal names no request, so such a report is never dropped as a tab's own echo.
            unnamed: rows.filter((row) => row.request === null).length + watched.length + rewritten.length,
            subjects: [
                ...new Set([
                    ...subjectsOfChanges(
                        source,
                        rows.map((row) => ({ ...row, movedProject: row.movedTo !== null }))
                    ),
                    ...subjectsOfWatches(source, watched),
                    ...rewritten,
                ]),
            ],
            outside: unjournaled,
            ...(watched.length > 0 ? { watched } : {}),
        };

        for (const listener of [...listeners]) {
            try {
                listener(change);
            } catch (error) {
                log.warn({ err: error }, "work feed: a subscriber threw; the others still hear the change");
            }
        }
    };

    const arm = (): void => {
        if (armed) {
            return;
        }

        armed = true;
        store();
        setInterval(check, options.pollMs ?? POLL_MS).unref();
    };

    return {
        head() {
            check();
            return last;
        },
        outside() {
            check();
            return unjournaled;
        },
        subscribe(onChange) {
            arm();
            listeners.add(onChange);
            return () => {
                listeners.delete(onChange);
            };
        },
        check,
    };
}

declare global {
    var genesisToolsWorkFeed: WorkFeed | undefined;
}

/** The feed of this process. It lives on `globalThis`, so a module reload (Vite) arms no second timer; it never closes. */
export function workFeed(): WorkFeed {
    globalThis.genesisToolsWorkFeed ??= createWorkFeed();
    return globalThis.genesisToolsWorkFeed;
}

export function subscribeWorkChanges(onChange: (change: WorkChange) => void): () => void {
    return workFeed().subscribe(onChange);
}
