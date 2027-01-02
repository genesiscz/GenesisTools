import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { aiDataDir } from "@genesiscz/utils/ai/config/paths";
import { type Migration, runMigrations } from "@genesiscz/utils/database/migrations";
import { applyPragmas } from "@genesiscz/utils/database/pragmas";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";

/**
 * What the byte scans of transcripts found (`scanAppendOnly`), kept between processes in
 * `~/.genesis-tools/ai/cache/transcript-scans.db`. The hub server and the widget watch start again at every code change,
 * and `tools hub agents` runs without a server too: each of those processes scanned every transcript of the last seven
 * days from its first byte: 14 GB from the disk and 16 s of CPU for one tree of 150 sessions (2026-12-30).
 *
 * It is a cache: a row that is missing or does not fit its file costs a scan, and a store that cannot be opened costs
 * every process its own scans, as before.
 */
export interface StoredScan {
    ino: number;
    /** Size and change times of the file when `mark` was last seen to hold: the same generation needs no read. */
    generation: string;
    committed: number;
    mark: string;
    state: unknown;
}

interface ScanRow {
    ino: number;
    generation: string;
    committed: number;
    mark: string;
    state: string;
}

const MIGRATIONS: Migration[] = [
    {
        id: "2026-12-transcript-scans",
        description: "one row per scan kind and transcript",
        apply(db) {
            db.run(`CREATE TABLE scans (
                kind TEXT NOT NULL,
                path TEXT NOT NULL,
                ino INTEGER NOT NULL,
                generation TEXT NOT NULL,
                committed INTEGER NOT NULL,
                mark TEXT NOT NULL,
                state TEXT NOT NULL,
                saved_at INTEGER NOT NULL,
                PRIMARY KEY (kind, path)
            ) WITHOUT ROWID`);
            db.run("CREATE INDEX scans_saved_at ON scans (saved_at)");
        },
    },
];

/** A row is dropped this long after it was saved, its transcript gone or not: one more scan a month. */
const KEEP_MS = 30 * 24 * 3_600_000;
/** A reader waits at most this long for another process's write, then it scans. */
const BUSY_MS = 250;
/** After a failure the store is left alone this long, so a broken file is not tried once per transcript. */
const RETRY_MS = 60_000;

let open: { path: string; db: Database } | null = null;
let failedAt = 0;
let pruned = false;
const pending = new Map<string, { kind: string; path: string; scan: StoredScan; state: string }>();
let flushQueued = false;

export function scanStorePath(): string {
    return aiDataDir("cache", "transcript-scans.db");
}

function database(): Database | null {
    const path = scanStorePath();

    // Before the open connection too: a query or a write that failed would else be tried again at once.
    if (Date.now() - failedAt < RETRY_MS) {
        return null;
    }

    if (open?.path === path) {
        return open.db;
    }

    closeScanStore();
    mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path, { create: true });

    try {
        applyPragmas(db, { busyTimeoutMs: BUSY_MS, synchronous: "NORMAL" });
        runMigrations(db, MIGRATIONS, { tableName: "transcript_scans" });
    } catch (error) {
        db.close();
        throw error;
    }

    open = { path, db };
    return db;
}

function failed(error: unknown, doing: string): void {
    failedAt = Date.now();
    logger.debug(
        { error, path: scanStorePath(), doing },
        "[transcripts] scan store unavailable; transcripts are scanned"
    );
}

/** Closes the store of this process; the next use opens it again. */
export function closeScanStore(): void {
    open?.db.close();
    open = null;
}

export function loadScan(kind: string, path: string): StoredScan | null {
    try {
        const row = database()
            ?.query<ScanRow, [string, string, number]>(
                "SELECT ino, generation, committed, mark, state FROM scans WHERE kind = ? AND path = ? AND saved_at >= ?"
            )
            .get(kind, path, Date.now() - KEEP_MS);

        return row ? { ...row, state: SafeJSON.parse(row.state, { strict: true }) } : null;
    } catch (error) {
        failed(error, "load");
        return null;
    }
}

/** Writes the queued scans in one transaction. `saveScan` queues it for the end of the caller's synchronous work. */
export function flushScans(): void {
    flushQueued = false;
    const rows = [...pending.values()];
    pending.clear();

    if (rows.length === 0) {
        return;
    }

    try {
        const db = database();

        if (!db) {
            return;
        }

        const now = Date.now();
        const save = db.query(
            `INSERT INTO scans (kind, path, ino, generation, committed, mark, state, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (kind, path) DO UPDATE SET ino = excluded.ino, generation = excluded.generation,
               committed = excluded.committed, mark = excluded.mark, state = excluded.state, saved_at = excluded.saved_at`
        );
        db.transaction(() => {
            for (const { kind, path, scan, state } of rows) {
                save.run(kind, path, scan.ino, scan.generation, scan.committed, scan.mark, state, now);
            }

            if (!pruned) {
                db.run("DELETE FROM scans WHERE saved_at < ?", [now - KEEP_MS]);
            }
        }).immediate();
        pruned = true;
    } catch (error) {
        failed(error, "save");
    }
}

export function saveScan(kind: string, path: string, scan: StoredScan): void {
    pending.set(`${kind}\u0000${path}`, { kind, path, scan, state: SafeJSON.stringify(scan.state, { strict: true }) });

    if (!flushQueued) {
        flushQueued = true;
        queueMicrotask(flushScans);
    }
}
