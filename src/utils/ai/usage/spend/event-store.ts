import { Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Migration, runMigrations } from "@genesiscz/utils/database/migrations";
import { applyPragmas } from "@genesiscz/utils/database/pragmas";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { Storage } from "@genesiscz/utils/storage/storage";
import type { AgentId } from "./drivers";
import { priceUsage } from "./priced-usage";
import { spendEventUsage } from "./reports/cost";
import type { SpendEvent } from "./reports/types";
import type { ReadSpan } from "./resume";
import type { PricingTable } from "./types";

/**
 * Every usage event of the agents' own transcripts, kept in `~/.genesis-tools/ai-spend/cache/spend-events.db`: one store
 * for `monitor`, `series`, `pivot`, `waste`, `plans` and the attribution doors, so an event is read from its transcript
 * once, whoever asks first.
 *
 * It replaced two JSON files that were written whole: the monitor's (41 MB, at each run that found one new line, about 330
 * times a day) and the series' (94 MB, which the doors that only read never brought up to date, so each `pivot` parsed
 * days of transcripts again: 25 s of CPU, 2026-12-30).
 *
 * An event keeps its token counts beside its cost. A new price in the catalog, or a user's own price, is one pass over
 * the rows (`setPrices`), not a read of every transcript.
 */

/** Rolling window of the store: older events go once a day. */
export const SPEND_RETENTION_DAYS = 90;
export const DAY_MS = 86_400_000;

/** Bump it when `parseNativeChunk` reads another set of events from the same bytes: every transcript is then read again. */
const PARSER_VERSION = "1";
/** Bump it when the same price table gives another cost (`priceUsage`, a driver's ladder). */
const PRICE_RULES_VERSION = "1";

const MIGRATIONS: Migration[] = [
    {
        id: "2026-12-spend-events",
        description: "transcripts, their usage events, and what the store knows of itself",
        apply(db) {
            db.run(`CREATE TABLE transcripts (
                file INTEGER PRIMARY KEY,
                path TEXT NOT NULL UNIQUE,
                agent TEXT NOT NULL,
                size INTEGER NOT NULL DEFAULT 0,
                mtime_ms REAL NOT NULL DEFAULT 0,
                read_to INTEGER NOT NULL DEFAULT 0,
                mark TEXT,
                state TEXT,
                reader TEXT NOT NULL
            )`);
            db.run("CREATE TABLE models (model INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
            // `id` is a 64-bit hash of agent and event id: a text id would be half of the file.
            db.run(`CREATE TABLE events (
                file INTEGER NOT NULL,
                id INTEGER NOT NULL,
                t INTEGER NOT NULL,
                model INTEGER NOT NULL,
                input INTEGER NOT NULL,
                output INTEGER NOT NULL,
                cache_write INTEGER NOT NULL,
                cache_write_1h INTEGER,
                cache_read INTEGER NOT NULL,
                tier TEXT,
                sums_requests INTEGER NOT NULL,
                recorded REAL,
                sidechain INTEGER NOT NULL,
                tokens INTEGER NOT NULL,
                cost REAL,
                copied INTEGER NOT NULL,
                PRIMARY KEY (file, id)
            ) WITHOUT ROWID`);
            db.run("CREATE INDEX events_by_id ON events (id)");
            // All that a window's totals need, so they read no table row.
            db.run("CREATE INDEX events_in_window ON events (copied, t, file, tokens, cost, sidechain)");
            db.run("CREATE TABLE facts (name TEXT PRIMARY KEY, value TEXT NOT NULL)");
        },
    },
];

/** A transcript as the store knows it. */
export interface StoredTranscript extends ReadSpan {
    file: number;
    path: string;
    /** The parser's state at `offset` (Codex's sticky model and cumulative totals). */
    state?: unknown;
    /** Who reads it from the start: a read that another process started over is dropped (`append`). */
    reader: string;
}

export interface StoredEvent {
    /** Names the event across transcripts: the same for every copy of it. */
    id: string;
    t: number;
    model: string;
    tokens: number;
    /** Null when no rate is known. */
    cost: number | null;
    sidechain: boolean;
}

/** A half-open span of time, epoch ms. */
export interface TimeWindow {
    from: number;
    to: number;
}

export interface WindowSum {
    cost: number;
    tokens: number;
}

interface TranscriptRow {
    file: number;
    path: string;
    size: number;
    mtime_ms: number;
    read_to: number;
    mark: string | null;
    state: string | null;
    reader: string;
}

interface PricedRow {
    file: number;
    id: string;
    t: number;
    name: string;
    agent: AgentId;
    input: number;
    output: number;
    cache_write: number;
    cache_write_1h: number | null;
    cache_read: number;
    tier: string | null;
    sums_requests: number;
    recorded: number | null;
    cost: number | null;
}

interface CopyRow {
    id: string;
    file: number;
    t: number;
    tokens: number;
    cost: number | null;
    sidechain: number;
}

const TRANSCRIPT_COLUMNS = "file, path, size, mtime_ms, read_to, mark, state, reader";

/** The longest a group of writes stays open, and so the longest another process waits for one. */
const BATCH_MS = 1000;

const DAMAGED = new Set(["SQLITE_CORRUPT", "SQLITE_NOTADB"]);

export function spendStorePath(storage: Storage): string {
    return join(storage.getCacheDir(), "spend-events.db");
}

function idOf(agent: string, id: string): bigint {
    return BigInt.asIntN(64, Bun.hash.xxHash3(`${agent}:${id}`));
}

function transcriptOf(row: TranscriptRow): StoredTranscript {
    return {
        file: row.file,
        path: row.path,
        size: row.size,
        mtimeMs: row.mtime_ms,
        offset: row.read_to,
        reader: row.reader,
        ...(row.mark === null ? {} : { mark: row.mark }),
        ...(row.state === null ? {} : { state: SafeJSON.parse(row.state, { strict: true }) }),
    };
}

function stateText(state: unknown): string | null {
    return state === undefined ? null : SafeJSON.stringify(state, { strict: true });
}

/** Another process began to read the same transcript from its start; its events are the ones that stay. */
export class TranscriptTakenError extends Error {
    constructor(path: string) {
        super(`Another process reads ${path} from its start`);
        this.name = "TranscriptTakenError";
    }
}

/** The store's own trouble (a full disk, no right to write, a lock that never ends), not the caller's. */
function isStoreFailure(error: unknown): boolean {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    return error instanceof SQLiteError || ["ENOSPC", "EACCES", "EPERM", "EROFS", "ENOTDIR"].includes(code);
}

/**
 * Runs `use` on the store. The store only spares a read of the transcripts, so a disk that takes no more bytes must not
 * cost the caller its answer: the same work is then done on a copy in memory, and the next run does it again. A door
 * that may not write (`readOnly`) always works on the copy.
 */
export function withSpendStore<T>(
    options: { storage: Storage; readOnly?: boolean },
    use: (store: SpendEventStore) => T
): T {
    const attempts: Array<() => SpendEventStore> = [
        ...(options.readOnly ? [] : [() => SpendEventStore.open(options.storage)]),
        () => SpendEventStore.openCopy(options.storage),
        () => SpendEventStore.openEmpty(),
    ];
    for (const [i, open] of attempts.entries()) {
        let store: SpendEventStore | undefined;
        try {
            store = open();
            const answer = use(store);
            store.commit();
            return answer;
        } catch (error) {
            if (i === attempts.length - 1 || !isStoreFailure(error)) {
                throw error;
            }

            logger.warn({ error }, "ai-spend: the event store was not usable; this run works in memory");
        } finally {
            store?.close();
        }
    }

    throw new Error("ai-spend: no event store");
}

export class SpendEventStore {
    private prices: PricingTable = {};
    /** Names `prices`; null until a run gave its table. */
    private pricesDigest: string | null = null;
    private readonly models = new Map<string, number>();
    /** Since when a group of writes is open. */
    private openSince: number | null = null;
    private depth = 0;

    private constructor(private readonly db: Database) {
        // Totals sort more rows than SQLite keeps in memory by itself, and a sort file is a write for a question.
        db.run("PRAGMA temp_store = MEMORY");
        if (this.fact("parser") !== PARSER_VERSION) {
            this.write(() => {
                db.run("DELETE FROM events");
                db.run("DELETE FROM transcripts");
                // With them goes where the walks stand: a walk that counts as done would hide the empty store.
                db.run("DELETE FROM facts");
                this.setFact("parser", PARSER_VERSION);
            });
            this.commit();
        }
    }

    /**
     * One change, whole or not at all, in a transaction that stays open for the next ones for up to a second. With a
     * transaction per transcript a first fill wrote 2.7 GB for a store of 33 MB, because each one touches pages all over
     * the index of ids. A run that is killed loses at most that second.
     */
    private write<T>(change: () => T): T {
        if (this.openSince === null) {
            this.db.run("BEGIN IMMEDIATE");
            this.openSince = Date.now();
        }

        this.depth += 1;
        try {
            return this.db.transaction(change)();
        } finally {
            this.depth -= 1;
            this.commitWhenDue();
        }
    }

    /** Ends a group of writes that has been open for its second; a caller says so between two transcripts. */
    commitWhenDue(): void {
        if (this.depth === 0 && this.openSince !== null && Date.now() - this.openSince >= BATCH_MS) {
            this.commit();
        }
    }

    commit(): void {
        if (this.openSince !== null) {
            this.openSince = null;
            this.db.run("COMMIT");
        }
    }

    static open(storage: Storage): SpendEventStore {
        const path = spendStorePath(storage);
        mkdirSync(dirname(path), { recursive: true });
        try {
            return SpendEventStore.openFile(path);
        } catch (error) {
            if (!(error instanceof SQLiteError) || !DAMAGED.has(error.code ?? "")) {
                throw error;
            }

            logger.warn({ error, path }, "ai-spend: the event store is damaged; it is set aside and filled again");
            for (const suffix of ["", "-wal", "-shm"]) {
                if (existsSync(`${path}${suffix}`)) {
                    renameSync(`${path}${suffix}`, `${path}.damaged${suffix}`);
                }
            }

            return SpendEventStore.openFile(path);
        }
    }

    private static openFile(path: string): SpendEventStore {
        const db = new Database(path, { create: true });
        try {
            applyPragmas(db, { synchronous: "NORMAL" });
            return SpendEventStore.over(db);
        } catch (error) {
            db.close();
            throw error;
        }
    }

    private static over(db: Database): SpendEventStore {
        runMigrations(db, MIGRATIONS, { tableName: "spend_events" });
        return new SpendEventStore(db);
    }

    /**
     * The store as it stands, in memory: for a door that may read durable state and write nothing, and for a run on a disk
     * that takes no more bytes. What it reads from transcripts is gone with it.
     */
    static openCopy(storage: Storage): SpendEventStore {
        const path = spendStorePath(storage);
        if (existsSync(path)) {
            let bytes: Uint8Array;
            const stored = new Database(path, { readonly: true });
            try {
                bytes = stored.serialize();
            } finally {
                stored.close();
            }

            // Bytes 18 and 19 of the header say "write-ahead log", which a database in memory cannot have.
            bytes[18] = 1;
            bytes[19] = 1;
            return SpendEventStore.over(Database.deserialize(bytes));
        }

        return SpendEventStore.openEmpty();
    }

    static openEmpty(): SpendEventStore {
        return SpendEventStore.over(new Database(":memory:"));
    }

    close(): void {
        try {
            this.commit();
        } catch (error) {
            logger.debug({ error }, "ai-spend: the last events of a run were not stored");
        } finally {
            this.db.close();
        }
    }

    private fact(name: string): string | null {
        return (
            this.db.query<{ value: string }, [string]>("SELECT value FROM facts WHERE name = ?").get(name)?.value ??
            null
        );
    }

    private setFact(name: string, value: string): void {
        this.db
            .query(
                "INSERT INTO facts (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = ?2 WHERE value <> ?2"
            )
            .run(name, value);
    }

    /** What a caller keeps beside the events, such as where the monitor's walk of the folders stands. */
    readFact<T>(name: string): T | null {
        const value = this.fact(name);
        return value === null ? null : SafeJSON.parse(value, { strict: true });
    }

    writeFact(name: string, value: unknown): void {
        this.setFact(name, SafeJSON.stringify(value, { strict: true }));
    }

    private costOf(event: Parameters<typeof spendEventUsage>[0]): number | null {
        return priceUsage(spendEventUsage(event), { table: this.prices }).costUSD;
    }

    /** Takes the price table of this run. Costs that were counted with another one are counted again. */
    setPrices(prices: PricingTable): void {
        this.prices = prices;
        this.pricesDigest = createHash("sha256")
            .update(`${PRICE_RULES_VERSION}\n${SafeJSON.stringify(prices, { strict: true })}`)
            .digest("hex");
        this.reprice();
    }

    /** Makes the stored costs those of this run's table, and records which table that is. */
    private reprice(): void {
        const digest = this.pricesDigest;
        if (digest === null || this.fact("prices") === digest) {
            return;
        }

        const changed = this.write(() => {
            const rows = this.db
                .query<PricedRow, []>(
                    `SELECT e.file, CAST(e.id AS TEXT) AS id, e.t, m.name, f.agent, e.input, e.output, e.cache_write,
                           e.cache_write_1h, e.cache_read, e.tier, e.sums_requests, e.recorded, e.cost
                         FROM events e JOIN models m USING (model) JOIN transcripts f USING (file)`
                )
                .all();
            const update = this.db.query("UPDATE events SET cost = ?1 WHERE file = ?2 AND id = CAST(?3 AS INTEGER)");
            let count = 0;
            for (const row of rows) {
                const cost = this.costOf({
                    source: row.agent,
                    model: row.name,
                    timestamp: new Date(row.t).toISOString(),
                    inputTokens: row.input,
                    outputTokens: row.output,
                    cacheCreationTokens: row.cache_write,
                    cacheCreation1hTokens: row.cache_write_1h ?? undefined,
                    cacheReadTokens: row.cache_read,
                    aggregate: row.sums_requests === 1,
                    recordedCostUsd: row.recorded ?? undefined,
                    serviceTier: row.tier ?? undefined,
                });
                if (cost !== row.cost) {
                    update.run(cost, row.file, row.id);
                    count += 1;
                }
            }

            this.setFact("prices", digest);
            return count;
        });
        logger.debug({ changed }, "ai-spend: events priced with a new table");
    }

    /** The transcripts of an agent that were written at or after `sinceMtimeMs`, in the order they were first seen. */
    transcripts(agent: AgentId, sinceMtimeMs: number): StoredTranscript[] {
        return this.db
            .query<TranscriptRow, [string, number]>(
                `SELECT ${TRANSCRIPT_COLUMNS} FROM transcripts WHERE agent = ? AND mtime_ms >= ? ORDER BY file`
            )
            .all(agent, sinceMtimeMs)
            .map(transcriptOf);
    }

    transcript(path: string): StoredTranscript | null {
        const row = this.db
            .query<TranscriptRow, [string]>(`SELECT ${TRANSCRIPT_COLUMNS} FROM transcripts WHERE path = ?`)
            .get(path);
        return row ? transcriptOf(row) : null;
    }

    /** Starts a transcript from its first byte: what an earlier read found in it is gone. */
    begin(path: string, agent: AgentId): StoredTranscript {
        const reader = crypto.randomUUID();
        return this.write(() => {
            const row = this.db
                .query<{ file: number }, [string, string, string]>(
                    `INSERT INTO transcripts (path, agent, reader) VALUES (?1, ?2, ?3)
                         ON CONFLICT (path) DO UPDATE SET agent = ?2, reader = ?3, size = 0, mtime_ms = 0, read_to = 0,
                           mark = NULL, state = NULL RETURNING file`
                )
                .get(path, agent, reader);
            if (!row) {
                throw new Error(`No row for ${path}`);
            }

            this.db.query("DELETE FROM events WHERE file = ?").run(row.file);
            return { file: row.file, path, reader, size: 0, mtimeMs: 0, offset: 0 };
        });
    }

    private modelOf(name: string): number {
        const known = this.models.get(name);
        if (known !== undefined) {
            return known;
        }

        this.db.query("INSERT OR IGNORE INTO models (name) VALUES (?)").run(name);
        const row = this.db.query<{ model: number }, [string]>("SELECT model FROM models WHERE name = ?").get(name);
        if (!row) {
            throw new Error(`No row for the model ${name}`);
        }

        this.models.set(name, row.model);
        return row.model;
    }

    /**
     * Adds the events of the bytes up to `readTo`, in one transaction with that offset and the `mark` of what was parsed:
     * a run that is killed goes on from there. The first copy of an event in a transcript stays, except that a sidechain
     * copy gives way to the turn itself, and a copy that names the model gives it to one without.
     */
    append(
        into: StoredTranscript,
        events: readonly SpendEvent[],
        end: { readTo: number; state: unknown; mark?: string }
    ): void {
        const add = this.db.query(
            `INSERT INTO events (file, id, t, model, input, output, cache_write, cache_write_1h, cache_read, tier,
               sums_requests, recorded, sidechain, tokens, cost, copied)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
             ON CONFLICT (file, id) DO UPDATE SET t = ?3, model = ?4, input = ?5, output = ?6, cache_write = ?7,
               cache_write_1h = ?8, cache_read = ?9, tier = ?10, sums_requests = ?11, recorded = ?12,
               sidechain = MIN(sidechain, ?13), tokens = ?14, cost = ?15
             WHERE (sidechain = 1 AND ?13 = 0)
               OR (model <> ?4 AND model = (SELECT model FROM models WHERE name = 'unknown'))`
        );
        // Two are enough: when an event stands in two other transcripts, both are marked already. The index alone answers.
        const elsewhere = this.db.query<{ file: number }, [bigint, number]>(
            "SELECT file FROM events WHERE id = ? AND file <> ? LIMIT 2"
        );
        const mark = this.db.query("UPDATE events SET copied = 1 WHERE file = ? AND id = ?");
        this.write(() => {
            // Another process can have priced the store with its table since `setPrices`. Under the write lock, so no
            // cost is ever stored beside a digest of another table.
            this.reprice();
            // Not the final size and time: until `finish`, the transcript reads as one that has grown since.
            const { changes } = this.db
                .query(
                    "UPDATE transcripts SET size = ?1, read_to = ?1, mark = ?2, state = ?3, mtime_ms = MAX(mtime_ms, ?4) WHERE file = ?5 AND reader = ?6"
                )
                .run(end.readTo, end.mark ?? null, stateText(end.state), Date.now(), into.file, into.reader);
            if (changes === 0) {
                throw new TranscriptTakenError(into.path);
            }

            for (const event of events) {
                const t = Date.parse(event.timestamp);
                if (Number.isNaN(t)) {
                    logger.debug({ agent: event.source, id: event.id }, "ai-spend: event has no usable timestamp");
                    continue;
                }

                const id = idOf(event.source, event.id);
                const copies = elsewhere.all(id, into.file);
                if (copies.length === 1) {
                    mark.run(copies[0].file, id);
                }

                add.run(
                    into.file,
                    id,
                    t,
                    this.modelOf(event.model),
                    event.inputTokens,
                    event.outputTokens,
                    event.cacheCreationTokens,
                    event.cacheCreation1hTokens ?? null,
                    event.cacheReadTokens,
                    event.serviceTier ?? null,
                    event.aggregate ? 1 : 0,
                    event.recordedCostUsd ?? null,
                    event.isSidechain ? 1 : 0,
                    event.inputTokens + event.outputTokens + event.cacheCreationTokens + event.cacheReadTokens,
                    this.costOf(event),
                    copies.length > 0 ? 1 : 0
                );
            }
        });
        into.offset = end.readTo;
        into.state = end.state;
    }

    /** Records the file a transcript was read as; also for one that only got a new time. */
    finish(read: StoredTranscript): void {
        this.write(() =>
            this.db
                .query("UPDATE transcripts SET size = ?1, mtime_ms = ?2, mark = ?3 WHERE file = ?4 AND reader = ?5")
                .run(read.size, read.mtimeMs, read.mark ?? null, read.file, read.reader)
        );
    }

    forget(files: readonly number[]): void {
        if (files.length === 0) {
            return;
        }

        this.write(() => {
            for (const file of files) {
                this.db.query("DELETE FROM events WHERE file = ?").run(file);
                this.db.query("DELETE FROM transcripts WHERE file = ?").run(file);
            }
        });
    }

    /** The events of one transcript since `from`. */
    events(file: number, from: number): StoredEvent[] {
        return this.db
            .query<Omit<StoredEvent, "sidechain"> & { sidechain: number }, [number, number]>(
                `SELECT CAST(id AS TEXT) AS id, t, m.name AS model, tokens, cost, sidechain
                 FROM events JOIN models m USING (model) WHERE file = ? AND t >= ?`
            )
            .all(file, from)
            .map((row) => ({ ...row, sidechain: row.sidechain === 1 }));
    }

    /**
     * What each of `files` spent in each window, every event once: a resumed or forked session holds copies of earlier
     * turns. The turn itself wins over its sidechain copy, then the transcript that was seen first.
     */
    sums(files: ReadonlySet<number>, windows: readonly TimeWindow[]): Map<number, WindowSum[]> {
        const sums = new Map<number, WindowSum[]>();
        const sumsOf = (file: number): WindowSum[] => {
            const known = sums.get(file) ?? windows.map(() => ({ cost: 0, tokens: 0 }));
            sums.set(file, known);
            return known;
        };
        const from = Math.min(...windows.map((window) => window.from));
        const to = Math.max(...windows.map((window) => window.to));
        const columns = windows.flatMap((_, i) => {
            const inside = `t >= ?${i * 2 + 3} AND t < ?${i * 2 + 4}`;
            return [`TOTAL(CASE WHEN ${inside} THEN cost END)`, `TOTAL(CASE WHEN ${inside} THEN tokens END)`];
        });
        // One snapshot for both: a copy that another process adds in between would count its event twice.
        const { rows, copies } = this.db.transaction(() => ({
            rows: this.db
                .query<Record<string, number>, number[]>(
                    `SELECT file, ${columns.map((column, i) => `${column} AS s${i}`).join(", ")}
                     FROM events INDEXED BY events_in_window WHERE copied = 0 AND t >= ?1 AND t < ?2 GROUP BY file`
                )
                .all(from, to, ...windows.flatMap((window) => [window.from, window.to])),
            copies: this.db
                .query<CopyRow, [number, number]>(
                    `SELECT CAST(id AS TEXT) AS id, file, t, tokens, cost, sidechain
                     FROM events INDEXED BY events_in_window WHERE copied = 1 AND t >= ? AND t < ?`
                )
                .all(from, to),
        }))();
        for (const row of rows) {
            if (files.has(row.file)) {
                sums.set(
                    row.file,
                    windows.map((_, i) => ({ cost: row[`s${i * 2}`], tokens: row[`s${i * 2 + 1}`] }))
                );
            }
        }

        const winners = new Map<string, CopyRow>();
        for (const copy of copies) {
            const best = winners.get(copy.id);
            const wins =
                !best ||
                copy.sidechain < best.sidechain ||
                (copy.sidechain === best.sidechain && copy.file < best.file);
            if (files.has(copy.file) && wins) {
                winners.set(copy.id, copy);
            }
        }

        for (const { file, t, cost, tokens } of winners.values()) {
            for (const [i, window] of windows.entries()) {
                if (t >= window.from && t < window.to) {
                    const sum = sumsOf(file)[i];
                    sum.cost += cost ?? 0;
                    sum.tokens += tokens;
                }
            }
        }

        return sums;
    }

    /** Once a day: events past the retention, and transcripts that are gone. */
    prune(now: Date): void {
        const last = this.readFact<number>("prunedAt") ?? 0;
        if (now.getTime() - last < DAY_MS) {
            return;
        }

        const paths = this.db.query<{ file: number; path: string }, []>("SELECT file, path FROM transcripts").all();
        this.forget(paths.filter(({ path }) => !existsSync(path)).map(({ file }) => file));
        this.write(() => {
            this.db.query("DELETE FROM events WHERE t < ?").run(now.getTime() - SPEND_RETENTION_DAYS * DAY_MS);
            this.writeFact("prunedAt", now.getTime());
        });
    }
}
