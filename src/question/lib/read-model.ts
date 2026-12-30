import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createTranscriptAnchor, transcriptAnchorSchema } from "@genesiscz/utils/agent/source-anchor";
import { applyPragmas } from "@genesiscz/utils/database/pragmas";
import { databaseStamp, withDatabaseReadSnapshot } from "@genesiscz/utils/database/read-snapshot";
import { SafeJSON } from "@genesiscz/utils/json";
import { parseJsonlChunk, readJsonlRows } from "@genesiscz/utils/jsonl";
import { logger } from "@genesiscz/utils/logger";
import { logDir } from "./log-store";
import type { QaAgent, QaEntry } from "./types";

const log = logger.child({ component: "question:read-model" });

function entryAnchor(raw: Partial<QaEntry>) {
    const parsed = transcriptAnchorSchema.safeParse(raw.transcriptAnchor);
    if (parsed.success) {
        return parsed.data;
    }
    return createTranscriptAnchor({
        context: { agent: raw.agent ?? "unknown", sessionId: raw.sessionId ?? null },
        receivedAt: typeof raw.ts === "number" && Number.isFinite(raw.ts) && raw.ts >= 0 ? raw.ts : 0,
    });
}

function ensureColumn(db: Database, table: string, column: string, ddl: string): void {
    const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];

    if (!cols.some((c) => c.name === column)) {
        db.exec(ddl);
    }
}

function normalizeEntry(raw: QaEntry): QaEntry {
    return {
        ...raw,
        commitMessage: raw.commitMessage ?? null,
        agent: raw.agent ?? "unknown",
        transcriptAnchor: entryAnchor(raw),
    };
}

export function openReadModel(dbPath: string): Database {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    // The widget, the hub server and the CLI each catch up this file; without a wait, a second writer fails at once.
    applyPragmas(db);
    initializeReadModel(db);
    return db;
}

function initializeReadModel(db: Database): void {
    db.exec(`CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY, ts INTEGER, session_id TEXT, session_title TEXT,
        project TEXT, repo_root TEXT, cwd TEXT, branch TEXT, commit_sha TEXT,
        commit_message TEXT, agent TEXT,
        is_worktree INTEGER, worktree_path TEXT, ai_agent TEXT, agent_label TEXT,
        tag TEXT, question TEXT, answer_md TEXT, refs_json TEXT, source TEXT,
        turn_uuid TEXT, superseded_by TEXT, read_at INTEGER,
        dedupe_key TEXT
    );`);
    db.exec("CREATE TABLE IF NOT EXISTS ingest_offsets (file TEXT PRIMARY KEY, byte_offset INTEGER);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_entries_project_ts ON entries(project, ts);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_entries_active_ts ON entries(ts DESC) WHERE superseded_by IS NULL;");
    ensureColumn(db, "entries", "commit_message", "ALTER TABLE entries ADD COLUMN commit_message TEXT");
    ensureColumn(db, "entries", "agent", "ALTER TABLE entries ADD COLUMN agent TEXT");
    ensureColumn(db, "entries", "attachments_json", "ALTER TABLE entries ADD COLUMN attachments_json TEXT");
    ensureColumn(db, "entries", "transcript_anchor_json", "ALTER TABLE entries ADD COLUMN transcript_anchor_json TEXT");
    db.exec(
        "CREATE INDEX IF NOT EXISTS idx_entries_missing_anchor ON entries(id) WHERE transcript_anchor_json IS NULL"
    );
    db.exec("CREATE INDEX IF NOT EXISTS idx_entries_missing_images ON entries(id) WHERE attachments_json IS NULL");
}

export function readQuestionSnapshot<T>({
    dbPath,
    logBase,
    read,
}: {
    dbPath: string;
    logBase?: string;
    read: (db: Database) => T;
}): T {
    return withDatabaseReadSnapshot({
        path: dbPath,
        initialize: initializeReadModel,
        read: (db) => {
            catchUp(db, logBase);
            return read(db);
        },
    });
}

export function queryEntriesSnapshot({ dbPath, opts = {} }: { dbPath: string; opts?: QueryOpts }): QaRow[] {
    return withDatabaseReadSnapshot({
        path: dbPath,
        initialize: initializeReadModel,
        read: (db) => queryEntries(db, opts),
    });
}

/** One entry by id, after a catch-up on a read copy, so an entry still only in today's log file is found. */
export function getEntryByIdSnapshot({
    dbPath,
    id,
    logBase,
}: {
    dbPath: string;
    id: string;
    logBase?: string;
}): QaRow | null {
    return withDatabaseReadSnapshot({
        path: dbPath,
        initialize: initializeReadModel,
        read: (db) => getEntryById(db, id, { logBase }),
    });
}

function dedupeKey(en: QaEntry): string {
    return `${en.sessionId}|${Math.round(en.ts / 2000)}|${en.question}`;
}

/**
 * The log files as the last catch-up into each database saw them (name, inode, size and mtime of each). A widget
 * snapshot runs a catch-up for every question read, 16 or more on the same in-memory copy, and each ran an offset query
 * per log file (130 files) and the backfill scan though nothing had changed: about 18 ms of a 61 ms snapshot
 * (2026-11-05). Only bytes written to the files are ingested, so files that read the same have nothing new. A row an
 * older reader stored without the newer fields can still land after the last pass (it read the offset before that
 * pass wrote it), so the skip also needs `needsBackfill` to find none.
 */
const caughtUp = new WeakMap<Database, string>();

/** Whether a row lacks the fields a newer writer adds: a probe of the two partial indexes, about 1 µs. */
function needsBackfill(db: Database): boolean {
    try {
        const row = db
            .query<{ missing: number }, []>(
                "SELECT EXISTS (SELECT 1 FROM entries WHERE attachments_json IS NULL) OR EXISTS (SELECT 1 FROM entries WHERE transcript_anchor_json IS NULL) AS missing"
            )
            .get();
        return Boolean(row?.missing);
    } catch (error) {
        log.debug({ error }, "Backfill probe failed; the catch-up runs in full");
        return true;
    }
}

/** Lazily ingest any JSONL bytes newer than the stored offset. No daemon. */
/** The day files of the answer log, and one stamp that moves when any of them does; null without a log. */
function logFiles(logBase?: string): { dir: string; files: { file: string; size: number }[]; stamp: string } | null {
    const dir = logDir(logBase);
    if (!existsSync(dir)) {
        return null;
    }

    const files = readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .map((name) => {
            const file = join(dir, name);
            const stat = statSync(file);
            return { file, size: stat.size, stamp: `${name}:${stat.ino}:${stat.size}:${stat.mtimeMs}` };
        });
    return { dir, files, stamp: files.map((entry) => entry.stamp).join("|") };
}

/** Moves when an answer, a question form or a read mark changed: in the store, or in a log the store has not read yet. */
export function questionStamp({ dbPath, logBase }: { dbPath: string; logBase?: string }): string {
    return `${databaseStamp(dbPath)}|${logFiles(logBase)?.stamp ?? "no log"}`;
}

function catchUp(db: Database, logBase?: string): void {
    const logged = logFiles(logBase);
    if (!logged) {
        return;
    }

    const { dir, files, stamp } = logged;
    if (caughtUp.get(db) === stamp && !needsBackfill(db)) {
        return;
    }

    const insert = db.query(`INSERT OR REPLACE INTO entries
        (id,ts,session_id,session_title,project,repo_root,cwd,branch,commit_sha,commit_message,agent,is_worktree,worktree_path,ai_agent,agent_label,tag,question,answer_md,refs_json,source,turn_uuid,superseded_by,read_at,dedupe_key,attachments_json,transcript_anchor_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)`);
    const getOff = db.query("SELECT byte_offset FROM ingest_offsets WHERE file = ?");
    const setOff = db.query("INSERT OR REPLACE INTO ingest_offsets (file, byte_offset) VALUES (?, ?)");
    const supersede = db.query(
        "UPDATE entries SET superseded_by = ? WHERE dedupe_key = ? AND id != ? AND superseded_by IS NULL"
    );

    for (const { file, size } of files) {
        const prev = (getOff.get(file) as { byte_offset: number } | null)?.byte_offset ?? 0;
        if (size <= prev) {
            continue;
        }

        const buf = readFileSync(file).subarray(prev);
        let entries: QaEntry[];
        let remainder: Buffer;
        try {
            const parsed = parseJsonlChunk<QaEntry>(buf);
            entries = parsed.values;
            remainder = parsed.remainder;
        } catch (err) {
            log.warn({ err, file }, "skipping unparseable JSONL tail");
            continue;
        }

        // Only complete lines were consumed; a partially-written trailing line
        // stays in `remainder` and must be re-read next pass — so advance the
        // offset by the consumed-bytes only, never the full file size (t16).
        const consumed = buf.length - remainder.length;
        const tx = db.transaction((rows: QaEntry[]) => {
            for (const raw of rows) {
                const en = normalizeEntry(raw);
                const key = dedupeKey(en);
                insert.run(
                    en.id,
                    en.ts,
                    en.sessionId,
                    en.sessionTitle,
                    en.project,
                    en.repoRoot,
                    en.cwd,
                    en.branch,
                    en.commitSha,
                    en.commitMessage,
                    en.agent,
                    en.isWorktree ? 1 : 0,
                    en.worktreePath,
                    en.aiAgent,
                    en.agentLabel,
                    en.tag,
                    en.question,
                    en.answerMd,
                    SafeJSON.stringify(en.refs),
                    en.source,
                    en.turnUuid,
                    key,
                    SafeJSON.stringify(en.attachments ?? []),
                    SafeJSON.stringify(en.transcriptAnchor)
                );
                supersede.run(en.id, key, en.id); // older same-key rows point at the newest
            }
            // Offset write is inside the tx so a crash can't desync it from the
            // inserts — atomic ingest checkpoint (t2).
            setOff.run(file, prev + consumed);
        });
        tx(entries);
    }

    backfillAttachments(db, dir);
    caughtUp.set(db, stamp);
}

/** Old resident readers can advance the shared offset without indexing fields added by a newer writer. */
function backfillAttachments(db: Database, dir: string): void {
    const missing = db
        .query("SELECT id FROM entries WHERE attachments_json IS NULL OR transcript_anchor_json IS NULL")
        .all() as { id: string }[];
    if (missing.length === 0) {
        return;
    }

    const pending = new Set(missing.map((row) => row.id));
    const update = db.query(
        "UPDATE entries SET attachments_json = COALESCE(attachments_json, ?), transcript_anchor_json = COALESCE(transcript_anchor_json, ?) WHERE id = ?"
    );

    for (const name of readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .sort()) {
        const parsed = readJsonlRows<unknown>(join(dir, name));
        let skipped = parsed.skipped;
        const hydrate = db.transaction(() => {
            for (const entry of parsed.rows) {
                if (!entry || typeof entry !== "object" || !("id" in entry) || typeof entry.id !== "string") {
                    skipped++;
                    continue;
                }

                if (pending.delete(entry.id)) {
                    const attachments =
                        "attachments" in entry && Array.isArray(entry.attachments) ? entry.attachments : [];
                    update.run(
                        SafeJSON.stringify(attachments),
                        SafeJSON.stringify(entryAnchor(entry as Partial<QaEntry>)),
                        entry.id
                    );
                }
            }
        });
        hydrate();

        if (skipped > 0) {
            log.warn({ file: name, skipped }, "skipped corrupt rows during attachment backfill");
        }

        if (pending.size === 0) {
            break;
        }
    }

    // Entries whose source log was retired have no attachment metadata to recover.
    const finish = db.transaction(() => {
        const retained = db.query("SELECT * FROM entries WHERE id = ?");
        for (const id of pending) {
            const row = retained.get(id) as Record<string, unknown> | null;
            if (row) {
                update.run("[]", SafeJSON.stringify(rowToQaRow(row).transcriptAnchor), id);
            }
        }
    });
    finish();
    log.info({ count: missing.length, unavailable: pending.size }, "backfilled answer attachment metadata");
}

export interface QueryOpts {
    logBase?: string;
    project?: string;
    sessionId?: string;
    tag?: string;
    unread?: boolean;
    limit?: number;
    /** Also return the newest unread entry when it is older than the window: a notification names that one. */
    includeNewestUnread?: boolean;
}
export interface QaRow extends QaEntry {
    supersededBy: string | null;
    readAt: number | null;
}

function rowToQaRow(r: Record<string, unknown>): QaRow {
    let transcriptAnchor: QaEntry["transcriptAnchor"];
    if (r.transcript_anchor_json) {
        try {
            const parsed = transcriptAnchorSchema.safeParse(SafeJSON.parse(String(r.transcript_anchor_json)));
            if (parsed.success) {
                transcriptAnchor = parsed.data;
            } else {
                log.warn({ id: r.id, error: parsed.error }, "ignored invalid stored answer provenance");
            }
        } catch (error) {
            log.warn({ id: r.id, error }, "could not decode stored answer provenance");
        }
    }

    return {
        id: r.id as string,
        ts: r.ts as number,
        sessionId: r.session_id as string,
        sessionTitle: r.session_title as string | null,
        project: r.project as string,
        repoRoot: r.repo_root as string,
        cwd: r.cwd as string,
        branch: r.branch as string | null,
        commitSha: r.commit_sha as string | null,
        commitMessage: (r.commit_message as string | null) ?? null,
        agent: ((r.agent as QaAgent | null) ?? "unknown") as QaAgent,
        isWorktree: !!r.is_worktree,
        worktreePath: r.worktree_path as string | null,
        aiAgent: r.ai_agent as string | null,
        agentLabel: r.agent_label as string | null,
        tag: r.tag as QaEntry["tag"],
        question: r.question as string,
        answerMd: r.answer_md as string,
        refs: SafeJSON.parse(r.refs_json as string) as QaEntry["refs"],
        attachments: r.attachments_json ? SafeJSON.parse(String(r.attachments_json)) : [],
        source: r.source as QaEntry["source"],
        turnUuid: r.turn_uuid as string | null,
        transcriptAnchor:
            transcriptAnchor ??
            entryAnchor({ agent: r.agent as QaAgent, sessionId: r.session_id as string, ts: r.ts as number }),
        supersededBy: r.superseded_by as string | null,
        readAt: r.read_at as number | null,
    };
}

/**
 * The newest `limit` entries of each session, from one read snapshot and one catch-up: the widget asks this for the
 * sessions it keeps warm, where a snapshot per session cost about 5 ms each (16 sessions, 90 of 183 ms, 2026-10-24).
 */
export function queryEntriesOfSessionsSnapshot({
    dbPath,
    sessionIds,
    limit,
}: {
    dbPath: string;
    sessionIds: string[];
    limit: number;
}): QaRow[] {
    if (sessionIds.length === 0) {
        return [];
    }

    return withDatabaseReadSnapshot({
        path: dbPath,
        initialize: initializeReadModel,
        read: (db) => {
            catchUp(db);
            return sessionIds.flatMap((sessionId) =>
                selectEntries(db, { sessionId, limit, includeNewestUnread: true })
            );
        },
    });
}

export function queryEntries(db: Database, opts: QueryOpts = {}): QaRow[] {
    catchUp(db, opts.logBase);
    return selectEntries(db, opts);
}

function selectEntries(db: Database, opts: QueryOpts): QaRow[] {
    const where: string[] = ["superseded_by IS NULL"];
    const params: (string | number)[] = [];
    if (opts.project) {
        where.push("project = ?");
        params.push(opts.project);
    }

    if (opts.sessionId) {
        where.push("session_id = ?");
        params.push(opts.sessionId);
    }

    if (opts.tag) {
        where.push("tag = ?");
        params.push(opts.tag);
    }

    if (opts.unread) {
        where.push("read_at IS NULL");
    }

    // Window = last N by time (DESC + LIMIT), then re-order ASC so digests read
    // oldest→newest (build-log / chat chronological). Callers that used to reverse
    // a DESC result no longer need to.
    const sql = `
        SELECT * FROM (
            SELECT * FROM entries WHERE ${where.join(" AND ")} ORDER BY ts DESC LIMIT ?
        ) ORDER BY ts ASC
    `;
    const filters = [...params];
    params.push(opts.limit ?? 50);
    const rows = (db.query(sql).all(...params) as Record<string, unknown>[]).map(rowToQaRow);
    if (!opts.includeNewestUnread || opts.unread) {
        return rows;
    }

    const newest = db
        .query(`SELECT * FROM entries WHERE ${[...where, "read_at IS NULL"].join(" AND ")} ORDER BY ts DESC LIMIT 1`)
        .get(...filters) as Record<string, unknown> | null;
    if (!newest || rows.some((row) => row.id === newest.id)) {
        return rows;
    }

    // Older than every row in the window, so it goes first to keep the oldest-to-newest order.
    return [rowToQaRow(newest), ...rows];
}

export function getStoredEntryById(db: Database, id: string): QaRow | null {
    const row = db.query("SELECT * FROM entries WHERE id = ? LIMIT 1").get(id) as Record<string, unknown> | null;
    return row ? rowToQaRow(row) : null;
}

export function getEntryById(db: Database, id: string, opts: Pick<QueryOpts, "logBase"> = {}): QaRow | null {
    catchUp(db, opts.logBase);
    return getStoredEntryById(db, id);
}

export function markEntriesUnread(db: Database, ids: string[], opts: Pick<QueryOpts, "logBase"> = {}): number {
    if (ids.length === 0) {
        return 0;
    }

    catchUp(db, opts.logBase);
    const placeholders = ids.map(() => "?").join(",");
    const result = db.run(
        `UPDATE entries SET read_at = NULL WHERE id IN (${placeholders}) AND read_at IS NOT NULL`,
        ids
    );

    return result.changes;
}

export function markEntriesRead(db: Database, ids: string[], opts: Pick<QueryOpts, "logBase"> = {}): number {
    if (ids.length === 0) {
        return 0;
    }

    catchUp(db, opts.logBase);
    const now = Date.now();
    const stmt = db.query("UPDATE entries SET read_at = ? WHERE id = ? AND read_at IS NULL");
    let updated = 0;

    const tx = db.transaction((rowIds: string[]) => {
        for (const id of rowIds) {
            updated += stmt.run(now, id).changes;
        }
    });
    tx(ids);

    return updated;
}

/** "Mark all read": every unread answer recorded at or before `at` (epoch ms). Later answers stay unread. */
export function markEntriesReadThrough(db: Database, at: number, opts: Pick<QueryOpts, "logBase"> = {}): number {
    catchUp(db, opts.logBase);
    return db.run("UPDATE entries SET read_at = ? WHERE read_at IS NULL AND ts <= ?", [Date.now(), at]).changes;
}
