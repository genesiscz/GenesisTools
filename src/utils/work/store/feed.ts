/**
 * One feed of the journal per process. A subscriber hears which items changed since the last report; a browser tab of
 * the dashboard reads it through the web door. The feed wakes on a change in the folder of the database (the WAL file
 * comes and goes with checkpoints, so the folder is the thing to watch) and reads the journal head every 5 s as the
 * safety net behind the watch.
 */
import type { Database } from "bun:sqlite";
import { basename, dirname } from "node:path";
import { createWatcher } from "@genesiscz/utils/fs/watcher";
import { logger } from "@genesiscz/utils/logger";
import { openWorkDb, workDbPath } from "./db";
import { journalHead } from "./rows";

const log = logger.child({ component: "work:feed" });

export interface WorkChange {
    /** The journal position after these changes. */
    seq: number;
    /** The ids of the items that changed. */
    items: string[];
    /** The request ids of the writes, so a tab can drop the echo of its own write. */
    requests: string[];
}

export interface WorkFeed {
    /** The journal position up to which every change is reported. */
    head(): number;
    subscribe(onChange: (change: WorkChange) => void): () => void;
    /** Reads the journal now and reports what is new. The watch and the safety timer call it. */
    check(): void;
}

const SAFETY_MS = 5000;

export function createWorkFeed(options: { path?: string; safetyMs?: number; watch?: boolean } = {}): WorkFeed {
    const path = options.path ?? workDbPath();
    const listeners = new Set<(change: WorkChange) => void>();
    let db: Database | null = null;
    let last = 0;
    let armed = false;

    const store = (): Database => {
        if (db === null) {
            db = openWorkDb(path);
            last = journalHead(db);
        }

        return db;
    };

    const check = (): void => {
        const source = store();
        const head = journalHead(source);

        if (head <= last) {
            return;
        }

        const rows = source
            .query<{ item: string; request: string | null }, [number]>(
                "SELECT item, request FROM changes WHERE seq > ? ORDER BY seq"
            )
            .all(last);
        last = head;
        const change: WorkChange = {
            seq: head,
            items: [...new Set(rows.map((row) => row.item))],
            requests: [...new Set(rows.flatMap((row) => (row.request !== null ? [row.request] : [])))],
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
        setInterval(check, options.safetyMs ?? SAFETY_MS).unref();

        if (options.watch === false) {
            return;
        }

        const names = new Set([basename(path), `${basename(path)}-wal`]);
        createWatcher(dirname(path), check, {
            debounceMs: 100,
            filter: (event) => names.has(basename(event.path)),
        }).catch((error) => {
            log.warn({ err: error }, "work feed: no folder events; the safety read still reports each change");
        });
    };

    return {
        head() {
            check();
            return last;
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

/** The feed of this process. It lives on `globalThis`, so a module reload (Vite) arms no second watch; it never closes. */
export function workFeed(): WorkFeed {
    globalThis.genesisToolsWorkFeed ??= createWorkFeed();
    return globalThis.genesisToolsWorkFeed;
}

export function subscribeWorkChanges(onChange: (change: WorkChange) => void): () => void {
    return workFeed().subscribe(onChange);
}
