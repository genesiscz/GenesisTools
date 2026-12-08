import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { SearchEngine } from "@genesiscz/utils/search";
import { vectorSearch } from "@genesiscz/utils/search/drivers/sqlite-fts5/vector";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import type { PeerType } from "./peers";
import type { SerializedMessage } from "./TelegramMessage";
import type {
    AttachmentRow,
    ChatRow,
    ChatStats,
    ChatType,
    DateRange,
    InsertSegmentInput,
    MessageRevisionRow,
    MessageRow,
    MessageRowV2,
    QueryOptions,
    SearchOptions,
    SearchResult,
    SenderMessageRef,
    SuggestionEditInput,
    SuggestionEditRow,
    SyncSegmentRow,
    SyncStateRow,
    UpsertAttachmentInput,
    UpsertMessageInput,
} from "./types";

const DB_PATH = genesisToolsDir("telegram", "history.db");

/** PRAGMA user_version of a database that migrate() brought up to date. */
const SCHEMA_VERSION = 5;

/** The tables whose chat_id names a chat; V5 rewrites each from the bare id to the marked id. */
const CHAT_KEYED_TABLES = [
    "messages",
    "chats",
    "sync_state",
    "attachments",
    "sync_segments",
    "message_revisions",
    "suggestion_edits",
] as const;

/** What history.db holds about one bare chat id before V5, for markedChatIdFromLocalData. */
export interface LocalChatEvidence {
    bareId: string;
    /** chats.chat_type, when the chat has a chats row. */
    chatType: string | undefined;
    /** The peers.peer_type values of rows with this peer_id. */
    peerTypes: ReadonlySet<string>;
    /** The marked ids that a message of this chat names as its sender (a channel post or an anonymous admin). */
    selfSenders: ReadonlySet<string>;
}

/**
 * The marked id of an old bare chat id, from local data only. A user keeps its id and a channel is -100<id>. A group is
 * a basic group (-<id>) or a supergroup (-100<id>): the peers table or a message that names exactly one of the two
 * decides; with no such row, or rows for both, it is the supergroup (guessed: true), since basic groups are rare now. A
 * chat without a chats row moves only when its peers rows name no user; otherwise it keeps its id.
 */
export function markedChatIdFromLocalData(evidence: LocalChatEvidence): { chatId: string; guessed: boolean } {
    const { bareId, chatType, peerTypes, selfSenders } = evidence;
    const basic = `-${bareId}`;
    const supergroup = `-100${bareId}`;
    const namesBasic = peerTypes.has("chat") || selfSenders.has(basic);
    const namesChannel = peerTypes.has("channel") || selfSenders.has(supergroup);

    if (chatType === "user" || (chatType === undefined && (peerTypes.has("user") || (!namesBasic && !namesChannel)))) {
        return { chatId: bareId, guessed: false };
    }

    if (chatType === "channel") {
        return { chatId: supergroup, guessed: false };
    }

    if (namesBasic !== namesChannel) {
        return { chatId: namesBasic ? basic : supergroup, guessed: false };
    }

    return { chatId: supergroup, guessed: true };
}

/** The V5 record of bare chat ids it could not type; created on use, so a V5 database from before it gets it too. */
function ensureUnresolvedChatsTable(db: Database): void {
    db.run(`CREATE TABLE IF NOT EXISTS unresolved_chats (
        chat_id TEXT PRIMARY KEY,
        recorded_at_unix INTEGER NOT NULL
    )`);
}

/** MessageRow with index signature so it satisfies Record<string, unknown> for SearchEngine */
type IndexableMessageRow = MessageRow & Record<string, unknown>;

/** One user, group or channel: the name an export shows and the access hash a numeric --chat id needs. */
export interface PeerRow {
    /** The marked id (peerKeyOf): user id, -chat id or -100channel id; the messages.sender_id form. The primary key. */
    peer_key: string;
    /** The entity id as a decimal string (the chats.chat_id form). Two peers of different types can share it. */
    peer_id: string;
    /** The MTProto type, which decides the input peer; kind is the display category (a supergroup is a group). */
    peer_type: PeerType;
    kind: "user" | "group" | "channel";
    display_name: string;
    username: string | null;
    /** The bigint as a decimal string; null when unknown or not needed (a basic group). */
    access_hash: string | null;
    updated_at_unix: number;
}

export type PeerInput = Omit<PeerRow, "updated_at_unix">;

export class TelegramHistoryStore {
    private db: Database | null = null;
    /** The group chat ids resolveContactChatId found in local rows, by "<chatType>:<bare id>". */
    private contactChatIds = new Map<string, string>();
    private searchEngine: SearchEngine<IndexableMessageRow> | null = null;

    open(dbPath: string = DB_PATH): void {
        if (this.db) {
            return;
        }

        const dir = dirname(dbPath);

        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }

        this.db = new Database(dbPath);
        this.db.run("PRAGMA journal_mode = WAL");
        this.db.run("PRAGMA foreign_keys = ON");

        this.migrate();
        this.initSearchEngine();
        logger.debug("TelegramHistoryStore opened");
    }

    close(): void {
        if (this.db) {
            this.searchEngine = null;
            this.db.close();
            this.db = null;
            logger.debug("TelegramHistoryStore closed");
        }
    }

    private getDb(): Database {
        if (!this.db) {
            throw new Error("TelegramHistoryStore not opened. Call open() first.");
        }

        return this.db;
    }

    private getSearchEngine(): SearchEngine<IndexableMessageRow> {
        if (!this.searchEngine) {
            throw new Error("Search engine not initialized. Call open() first.");
        }

        return this.searchEngine;
    }

    private initSearchEngine(): void {
        const db = this.getDb();

        this.searchEngine = SearchEngine.fromDatabase<IndexableMessageRow>(db, {
            tableName: "messages",
            schema: {
                textFields: ["text"],
                idField: "rowid" as keyof MessageRow & string,
            },
            skipSchemaInit: true,
            tableOverrides: {
                contentTable: "messages",
                ftsTable: "messages_fts",
                embeddingsTable: "embeddings",
                embeddingsDocIdColumn: "message_rowid",
            },
        });
    }

    private buildSearchFilters(
        chatId: string,
        options: SearchOptions
    ): { sql: string; params: Array<string | number> } {
        const conditions: string[] = ["c.chat_id = ?"];
        const params: Array<string | number> = [chatId];

        if (options.since) {
            conditions.push("c.date_unix >= ?");
            params.push(Math.floor(options.since.getTime() / 1000));
        }

        if (options.until) {
            conditions.push("c.date_unix <= ?");
            params.push(Math.floor(options.until.getTime() / 1000));
        }

        return { sql: conditions.join(" AND "), params };
    }

    private migrate(): void {
        const db = this.getDb();
        const readVersion = (): number =>
            (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

        if (readVersion() >= SCHEMA_VERSION) {
            return;
        }

        // IMMEDIATE takes the write lock first, and the version is read again under it: two processes that both read an
        // old version would otherwise both migrate, and the second would drop the peers the first had filled.
        db.transaction(() => {
            const currentVersion = readVersion();

            if (currentVersion < SCHEMA_VERSION) {
                this.migrateFrom(db, currentVersion);
                db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
            }
        }).immediate();
    }

    private migrateFrom(db: Database, currentVersion: number): void {
        if (currentVersion < 1) {
            db.run(`CREATE TABLE IF NOT EXISTS messages (
                id INTEGER NOT NULL,
                chat_id TEXT NOT NULL,
                sender_id TEXT,
                text TEXT,
                media_desc TEXT,
                is_outgoing INTEGER NOT NULL,
                date_unix INTEGER NOT NULL,
                date_iso TEXT NOT NULL,
                PRIMARY KEY (chat_id, id)
            )`);
            db.run(`CREATE INDEX IF NOT EXISTS idx_messages_chat_date ON messages(chat_id, date_unix)`);
            db.run(`CREATE TABLE IF NOT EXISTS sync_state (
                chat_id TEXT PRIMARY KEY,
                last_synced_id INTEGER NOT NULL,
                last_synced_at TEXT NOT NULL
            )`);
            db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                text, content=messages, content_rowid=rowid, tokenize='unicode61'
            )`);

            try {
                db.run(`CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
                    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
                END`);
            } catch {
                // trigger already exists
            }

            try {
                db.run(`CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
                    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', old.rowid, old.text);
                END`);
            } catch {
                // trigger already exists
            }

            try {
                db.run(`CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
                    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', old.rowid, old.text);
                    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
                END`);
            } catch {
                // trigger already exists
            }

            db.run(`CREATE TABLE IF NOT EXISTS embeddings (
                message_rowid INTEGER PRIMARY KEY,
                embedding BLOB NOT NULL
            )`);
        }

        if (currentVersion < 2) {
            const existingCols = new Set(
                (db.query("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name)
            );

            if (!existingCols.has("edited_date_unix")) {
                db.run("ALTER TABLE messages ADD COLUMN edited_date_unix INTEGER");
            }

            if (!existingCols.has("is_deleted")) {
                db.run("ALTER TABLE messages ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0");
            }

            if (!existingCols.has("deleted_at_iso")) {
                db.run("ALTER TABLE messages ADD COLUMN deleted_at_iso TEXT");
            }

            if (!existingCols.has("reply_to_msg_id")) {
                db.run("ALTER TABLE messages ADD COLUMN reply_to_msg_id INTEGER");
            }

            db.run(`CREATE TABLE IF NOT EXISTS chats (
                chat_id TEXT PRIMARY KEY,
                chat_type TEXT NOT NULL DEFAULT 'user',
                title TEXT NOT NULL,
                username TEXT,
                last_synced_at TEXT
            )`);

            db.run(`CREATE TABLE IF NOT EXISTS message_revisions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                message_id INTEGER NOT NULL,
                revision_type TEXT NOT NULL,
                old_text TEXT,
                new_text TEXT,
                revised_at_unix INTEGER NOT NULL,
                revised_at_iso TEXT NOT NULL
            )`);
            db.run(`CREATE INDEX IF NOT EXISTS idx_revisions_chat_msg ON message_revisions(chat_id, message_id)`);

            db.run(`CREATE TABLE IF NOT EXISTS attachments (
                chat_id TEXT NOT NULL,
                message_id INTEGER NOT NULL,
                attachment_index INTEGER NOT NULL,
                kind TEXT NOT NULL,
                mime_type TEXT,
                file_name TEXT,
                file_size INTEGER,
                telegram_file_id TEXT,
                is_downloaded INTEGER NOT NULL DEFAULT 0,
                local_path TEXT,
                sha256 TEXT,
                PRIMARY KEY (chat_id, message_id, attachment_index)
            )`);

            db.run(`CREATE TABLE IF NOT EXISTS sync_segments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                from_date_unix INTEGER NOT NULL,
                to_date_unix INTEGER NOT NULL,
                from_msg_id INTEGER NOT NULL,
                to_msg_id INTEGER NOT NULL,
                synced_at TEXT NOT NULL
            )`);
            db.run(`CREATE INDEX IF NOT EXISTS idx_sync_segments_chat ON sync_segments(chat_id, from_date_unix)`);

            db.run(`CREATE TABLE IF NOT EXISTS suggestion_edits (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                message_id INTEGER,
                suggested_text TEXT NOT NULL,
                edited_text TEXT NOT NULL,
                sent_text TEXT NOT NULL,
                provider TEXT,
                model TEXT,
                created_at TEXT NOT NULL
            )`);
            db.run(`CREATE INDEX IF NOT EXISTS idx_suggestion_edits_chat ON suggestion_edits(chat_id)`);
        }

        if (currentVersion < 4) {
            // V3 keyed peers by the bare id, which users, groups and channels share, so a V3 row cannot say which of
            // them a stored history belongs to: it may be a sender or a dialog of another type with the same id, and its
            // access hash may be another peer's (the V3 upsert kept a stored hash when the new row had none). The table
            // is a cache that the next dialog list and download fill again, so V4 drops it and V5 decides from chats
            // rows and messages alone, with the logged supergroup guess of decision 60 where they do not decide.
            db.run("DROP TABLE IF EXISTS peers");
            db.run(`CREATE TABLE peers (
                    peer_key TEXT PRIMARY KEY,
                    peer_id TEXT NOT NULL,
                    peer_type TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    display_name TEXT NOT NULL,
                    username TEXT,
                    access_hash TEXT,
                    updated_at_unix INTEGER NOT NULL
                )`);
            db.run("CREATE INDEX idx_peers_peer_id ON peers(peer_id)");
            // export --all finds the chats with messages in a date range from this index alone.
            db.run("CREATE INDEX IF NOT EXISTS idx_messages_date_chat ON messages(date_unix, chat_id)");
        }

        if (currentVersion < 5) {
            this.rekeyChatsByMarkedId(db);
        }
    }

    /**
     * V5: every chat-keyed table moves from the bare chat id to the marked id (markedChatIdFromLocalData), so a user, a
     * basic group and a channel that share a bare id are three chats. It reads local rows only, never Telegram, and logs
     * each group it had to guess.
     */
    private rekeyChatsByMarkedId(db: Database): void {
        const chatTypes = new Map(
            (
                db.query("SELECT chat_id, chat_type FROM chats").all() as Array<{ chat_id: string; chat_type: string }>
            ).map((row) => [row.chat_id, row.chat_type])
        );
        const peerTypes = new Map<string, Set<string>>();

        for (const row of db.query("SELECT peer_id, peer_type FROM peers").all() as Array<{
            peer_id: string;
            peer_type: string;
        }>) {
            peerTypes.set(row.peer_id, (peerTypes.get(row.peer_id) ?? new Set()).add(row.peer_type));
        }

        const selfSenders = new Map<string, Set<string>>();

        for (const row of db
            .query("SELECT DISTINCT chat_id, sender_id FROM messages WHERE sender_id LIKE '-%'")
            .all() as Array<{ chat_id: string; sender_id: string }>) {
            if (row.sender_id === `-${row.chat_id}` || row.sender_id === `-100${row.chat_id}`) {
                selfSenders.set(row.chat_id, (selfSenders.get(row.chat_id) ?? new Set()).add(row.sender_id));
            }
        }

        const bareIds = new Set<string>();

        for (const table of CHAT_KEYED_TABLES) {
            for (const row of db.query(`SELECT DISTINCT chat_id FROM ${table}`).all() as Array<{ chat_id: string }>) {
                if (/^\d+$/.test(row.chat_id)) {
                    bareIds.add(row.chat_id);
                }
            }
        }

        const updates = CHAT_KEYED_TABLES.map((table) =>
            db.prepare(`UPDATE ${table} SET chat_id = ? WHERE chat_id = ?`)
        );
        const guessed: string[] = [];
        const unresolved: string[] = [];
        let moved = 0;
        ensureUnresolvedChatsTable(db);
        const recordUnresolved = db.prepare(
            "INSERT OR IGNORE INTO unresolved_chats (chat_id, recorded_at_unix) VALUES (?, ?)"
        );

        for (const bareId of bareIds) {
            const chatType = chatTypes.get(bareId);
            const types = peerTypes.get(bareId) ?? new Set<string>();
            const target = markedChatIdFromLocalData({
                bareId,
                chatType,
                peerTypes: types,
                selfSenders: selfSenders.get(bareId) ?? new Set(),
            });

            if (target.chatId === bareId) {
                if (chatType === undefined && !types.has("user")) {
                    // No chats row and nothing that names a type: a user's chat or a group's or channel's history that a
                    // watch stored without metadata. The rows stay; the next dialog list read settles the id
                    // (reconcileUnresolvedChats).
                    recordUnresolved.run(bareId, Math.floor(Date.now() / 1000));
                    unresolved.push(bareId);
                }

                continue;
            }

            for (const update of updates) {
                update.run(target.chatId, bareId);
            }

            moved++;

            if (target.guessed) {
                guessed.push(`${bareId} -> ${target.chatId}`);
            }
        }

        logger.debug(`telegram: history.db V5 moved ${moved} chat(s) to their marked id`);

        if (guessed.length > 0) {
            logger.warn(
                `telegram: history.db V5 stored ${guessed.length} group(s) as supergroups because no local row named their type; a basic group among them needs its rows moved to -<id>: ${guessed.join(", ")}`
            );
        }

        if (unresolved.length > 0) {
            logger.warn(
                `telegram: history.db V5 kept ${unresolved.length} chat(s) without a chats row or a type under their bare id and recorded them as unresolved; the next dialog list read moves a group or a channel among them to its marked id: ${unresolved.join(", ")}`
            );
        }
    }

    /** The bare chat ids the V5 migration could not type (no chats row, no evidence); their rows wait under the bare id. */
    listUnresolvedChats(): string[] {
        const db = this.getDb();
        ensureUnresolvedChatsTable(db);
        return (
            db.query("SELECT chat_id FROM unresolved_chats ORDER BY chat_id").all() as Array<{ chat_id: string }>
        ).map((row) => row.chat_id);
    }

    /**
     * Settles each unresolved bare id from the peers rows a dialog list stored. Only a user row: the rows are the user's,
     * and the record goes. Exactly one group or channel row and no user row: the rows move to its marked id; a message or
     * attachment that the marked id already holds stays there once (the same message), and the bare copy goes. Anything
     * else (no row, or rows of both kinds) stays recorded. Returns "<bare id> -> <marked id>" for each move.
     */
    reconcileUnresolvedChats(): string[] {
        const db = this.getDb();
        const moves: string[] = [];

        for (const chatId of this.listUnresolvedChats()) {
            const rows = this.getPeersById(chatId);
            const users = rows.filter((row) => row.kind === "user");
            const others = rows.filter((row) => row.kind !== "user");

            if (users.length > 0 && others.length === 0) {
                db.run("DELETE FROM unresolved_chats WHERE chat_id = ?", [chatId]);
                continue;
            }

            if (users.length > 0 || others.length !== 1) {
                continue;
            }

            const marked = others[0].peer_key;
            db.transaction(() => {
                for (const table of CHAT_KEYED_TABLES) {
                    db.run(`UPDATE OR IGNORE ${table} SET chat_id = ? WHERE chat_id = ?`, [marked, chatId]);
                    db.run(`DELETE FROM ${table} WHERE chat_id = ?`, [chatId]);
                }

                db.run("DELETE FROM unresolved_chats WHERE chat_id = ?", [chatId]);
            })();
            moves.push(`${chatId} -> ${marked}`);
        }

        if (moves.length > 0) {
            this.contactChatIds.clear();
            logger.warn(`telegram: moved ${moves.length} unresolved chat(s) to their marked id: ${moves.join(", ")}`);
        }

        return moves;
    }

    // ── Insert ────────────────────────────────────────────────────────

    insertMessages(chatId: string, messages: SerializedMessage[]): number {
        const db = this.getDb();
        let inserted = 0;

        const insertStmt = db.prepare(`
			INSERT OR IGNORE INTO messages (id, chat_id, sender_id, text, media_desc, is_outgoing, date_unix, date_iso)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`);

        const insertMany = db.transaction(() => {
            for (const msg of messages) {
                const result = insertStmt.run(
                    msg.id,
                    chatId,
                    msg.senderId ?? null,
                    msg.text || null,
                    msg.mediaDescription ?? null,
                    msg.isOutgoing ? 1 : 0,
                    msg.dateUnix,
                    msg.date
                );

                if (result.changes > 0) {
                    inserted++;
                }
            }
        });

        insertMany();
        return inserted;
    }

    // ── Embeddings ────────────────────────────────────────────────────

    getUnembeddedMessages(chatId: string, limit = 500): MessageRow[] {
        const db = this.getDb();

        return db
            .query(`
			SELECT m.*
			FROM messages m
			LEFT JOIN embeddings e ON e.message_rowid = m.rowid
			WHERE m.chat_id = ?
				AND m.text IS NOT NULL
				AND m.text != ''
				AND e.message_rowid IS NULL
			ORDER BY m.date_unix ASC
			LIMIT ?
		`)
            .all(chatId, limit) as MessageRow[];
    }

    insertEmbedding(chatId: string, messageId: number, embedding: Float32Array): void {
        const db = this.getDb();

        const row = db.query("SELECT rowid FROM messages WHERE chat_id = ? AND id = ?").get(chatId, messageId) as {
            rowid: number;
        } | null;

        if (!row) {
            return;
        }

        db.run("INSERT OR REPLACE INTO embeddings (message_rowid, embedding) VALUES (?, ?)", [
            row.rowid,
            Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength),
        ]);
    }

    getEmbeddedCount(chatId: string): number {
        const db = this.getDb();

        const row = db
            .query(`
			SELECT COUNT(*) AS cnt
			FROM embeddings e
			JOIN messages m ON m.rowid = e.message_rowid
			WHERE m.chat_id = ?
		`)
            .get(chatId) as { cnt: number };

        return row.cnt;
    }

    // ── Search ────────────────────────────────────────────────────────

    search(chatId: string, query: string, options: SearchOptions = {}): SearchResult[] {
        const engine = this.getSearchEngine();
        const limit = options.limit ?? 20;
        const filters = this.buildSearchFilters(chatId, options);

        const results = engine.bm25Search(query, limit, undefined, filters);

        return results.map((r) => ({
            message: r.doc,
            rank: -r.score,
        }));
    }

    semanticSearch(chatId: string, queryEmbedding: Float32Array, options: SearchOptions = {}): SearchResult[] {
        const db = this.getDb();
        const limit = options.limit ?? 20;

        let dateFilter = "";
        const params: (string | number)[] = [chatId];

        if (options.since) {
            dateFilter += " AND m.date_unix >= ?";
            params.push(Math.floor(options.since.getTime() / 1000));
        }

        if (options.until) {
            dateFilter += " AND m.date_unix <= ?";
            params.push(Math.floor(options.until.getTime() / 1000));
        }

        const hits = vectorSearch(db, "messages", queryEmbedding, limit * 5, {
            table: "embeddings",
            docIdColumn: "message_rowid",
        });

        const results: SearchResult[] = [];

        for (const hit of hits) {
            const row = db
                .query(`SELECT m.* FROM messages m WHERE m.rowid = ? AND m.chat_id = ?${dateFilter}`)
                .get(hit.docId, ...params) as MessageRow | null;

            if (row) {
                results.push({
                    message: row,
                    distance: hit.distance,
                });
            }

            if (results.length >= limit) {
                break;
            }
        }

        return results;
    }

    hybridSearch(
        chatId: string,
        query: string,
        queryEmbedding: Float32Array,
        options: SearchOptions = {}
    ): SearchResult[] {
        const ftsResults = this.search(chatId, query, { ...options, limit: 100 });
        const vecResults = this.semanticSearch(chatId, queryEmbedding, { ...options, limit: 100 });

        // Reciprocal Rank Fusion (k=60) — same algorithm as shared FTS5 engine
        const K = 60;
        const scores = new Map<number, { score: number; row: MessageRow }>();

        for (let i = 0; i < ftsResults.length; i++) {
            const r = ftsResults[i];
            const rrfScore = 1.0 / (K + i + 1);
            const existing = scores.get(r.message.id);

            if (existing) {
                existing.score += rrfScore;
            } else {
                scores.set(r.message.id, { score: rrfScore, row: r.message });
            }
        }

        for (let i = 0; i < vecResults.length; i++) {
            const r = vecResults[i];
            const rrfScore = 1.0 / (K + i + 1);
            const existing = scores.get(r.message.id);

            if (existing) {
                existing.score += rrfScore;
            } else {
                scores.set(r.message.id, { score: rrfScore, row: r.message });
            }
        }

        const limit = options.limit ?? 20;

        return [...scores.values()]
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map((entry) => ({
                message: entry.row,
                score: entry.score,
            }));
    }

    // ── Date Range Queries ────────────────────────────────────────────

    getByDateRange(chatId: string, since?: Date, until?: Date, limit?: number): MessageRow[] {
        const db = this.getDb();
        const params: (string | number)[] = [chatId];
        let dateFilter = "";

        if (since) {
            dateFilter += " AND date_unix >= ?";
            params.push(Math.floor(since.getTime() / 1000));
        }

        if (until) {
            dateFilter += " AND date_unix <= ?";
            params.push(Math.floor(until.getTime() / 1000));
        }

        const limitClause = limit ? " LIMIT ?" : "";

        if (limit) {
            params.push(limit);
        }

        return db
            .query(`
			SELECT * FROM messages
			WHERE chat_id = ? ${dateFilter}
			ORDER BY date_unix ASC
			${limitClause}
		`)
            .all(...params) as MessageRow[];
    }

    /** The chats with at least one message in the range, by chat id. Chats without a chats row are included. */
    listChatIdsWithMessages(since?: Date, until?: Date): string[] {
        const db = this.getDb();
        const rows = db
            .query(`SELECT DISTINCT chat_id FROM messages WHERE date_unix >= ? AND date_unix <= ? ORDER BY chat_id`)
            .all(
                since ? Math.floor(since.getTime() / 1000) : Number.MIN_SAFE_INTEGER,
                until ? Math.floor(until.getTime() / 1000) : Number.MAX_SAFE_INTEGER
            ) as Array<Pick<MessageRow, "chat_id">>;

        return rows.map((row) => row.chat_id);
    }

    /**
     * One page of a chat's messages in the range, oldest first (date, then id). after is the last row of the previous
     * page; the next page starts right after it, so pages neither skip nor repeat a row.
     */
    getMessagesPage(
        chatId: string,
        options: { since?: Date; until?: Date; after?: Pick<MessageRow, "date_unix" | "id">; limit: number }
    ): MessageRow[] {
        const db = this.getDb();
        const params: (string | number)[] = [
            chatId,
            options.since ? Math.floor(options.since.getTime() / 1000) : Number.MIN_SAFE_INTEGER,
            options.until ? Math.floor(options.until.getTime() / 1000) : Number.MAX_SAFE_INTEGER,
        ];
        let afterFilter = "";

        if (options.after) {
            afterFilter = " AND (date_unix > ? OR (date_unix = ? AND id > ?))";
            params.push(options.after.date_unix, options.after.date_unix, options.after.id);
        }

        params.push(options.limit);
        return db
            .query(
                `SELECT * FROM messages WHERE chat_id = ? AND date_unix >= ? AND date_unix <= ?${afterFilter}
                 ORDER BY date_unix ASC, id ASC LIMIT ?`
            )
            .all(...params) as MessageRow[];
    }

    // ── Sync State ────────────────────────────────────────────────────

    getLastSyncedId(chatId: string): number | null {
        const db = this.getDb();
        const row = db
            .query("SELECT last_synced_id FROM sync_state WHERE chat_id = ?")
            .get(chatId) as SyncStateRow | null;

        return row?.last_synced_id ?? null;
    }

    setLastSyncedId(chatId: string, messageId: number): void {
        const db = this.getDb();

        db.run(
            `
			INSERT INTO sync_state (chat_id, last_synced_id, last_synced_at)
			VALUES (?, ?, datetime('now'))
			ON CONFLICT(chat_id) DO UPDATE SET
				last_synced_id = excluded.last_synced_id,
				last_synced_at = excluded.last_synced_at
		`,
            [chatId, messageId]
        );
    }

    // ── Query Primitives (V2) ────────────────────────────────────────

    queryMessages(chatId: string, options: QueryOptions): MessageRowV2[] {
        const db = this.getDb();
        const conditions: string[] = ["chat_id = ?"];
        const params: (string | number)[] = [chatId];

        if (!options.includeDeleted) {
            conditions.push("is_deleted = 0");
        }

        if (options.sender === "me") {
            conditions.push("is_outgoing = 1");
        } else if (options.sender === "them") {
            conditions.push("is_outgoing = 0");
        }

        if (options.since) {
            conditions.push("date_unix >= ?");
            params.push(Math.floor(options.since.getTime() / 1000));
        }

        if (options.until) {
            conditions.push("date_unix <= ?");
            params.push(Math.floor(options.until.getTime() / 1000));
        }

        if (options.textPattern) {
            conditions.push("text LIKE ?");
            params.push(`%${options.textPattern}%`);
        }

        const order = options.limit ? "DESC" : "ASC";
        let sql = `SELECT * FROM messages WHERE ${conditions.join(" AND ")} ORDER BY date_unix ${order}`;

        if (options.limit) {
            sql += " LIMIT ?";
            params.push(options.limit);
        }

        const rows = db.query(sql).all(...params) as MessageRowV2[];

        // DESC + LIMIT gives us the *last* N rows; reverse back to chronological for display
        if (options.limit) {
            rows.reverse();
        }

        return rows;
    }

    countMessages(chatId: string, options: QueryOptions): number {
        const db = this.getDb();
        const conditions: string[] = ["chat_id = ?"];
        const params: (string | number)[] = [chatId];

        if (!options.includeDeleted) {
            conditions.push("is_deleted = 0");
        }

        if (options.sender === "me") {
            conditions.push("is_outgoing = 1");
        } else if (options.sender === "them") {
            conditions.push("is_outgoing = 0");
        }

        if (options.since) {
            conditions.push("date_unix >= ?");
            params.push(Math.floor(options.since.getTime() / 1000));
        }

        if (options.until) {
            conditions.push("date_unix <= ?");
            params.push(Math.floor(options.until.getTime() / 1000));
        }

        if (options.textPattern) {
            conditions.push("text LIKE ?");
            params.push(`%${options.textPattern}%`);
        }

        const row = db
            .query(`SELECT COUNT(*) AS count FROM messages WHERE ${conditions.join(" AND ")}`)
            .get(...params) as {
            count: number;
        };
        return row.count;
    }

    findMessageById(messageId: number, chatId?: string): { chat_id: string } | null {
        const db = this.getDb();

        if (chatId) {
            return (
                (db
                    .query("SELECT chat_id FROM messages WHERE chat_id = ? AND id = ? LIMIT 1")
                    .get(chatId, messageId) as {
                    chat_id: string;
                }) ?? null
            );
        }

        const rows = db
            .query("SELECT chat_id FROM messages WHERE id = ? GROUP BY chat_id LIMIT 2")
            .all(messageId) as Array<{
            chat_id: string;
        }>;
        return rows.length === 1 ? rows[0] : null;
    }

    markMessageDeleted(chatId: string, messageId: number): void {
        const db = this.getDb();
        const now = new Date();

        const current = db.query("SELECT text FROM messages WHERE chat_id = ? AND id = ?").get(chatId, messageId) as {
            text: string | null;
        } | null;

        const updateResult = db.run(
            "UPDATE messages SET is_deleted = 1, deleted_at_iso = ? WHERE chat_id = ? AND id = ?",
            [now.toISOString(), chatId, messageId]
        );

        if (updateResult.changes === 0) {
            return;
        }

        db.run(
            `INSERT INTO message_revisions (chat_id, message_id, revision_type, old_text, new_text, revised_at_unix, revised_at_iso)
             VALUES (?, ?, 'delete', ?, NULL, ?, ?)`,
            [chatId, messageId, current?.text ?? null, Math.floor(now.getTime() / 1000), now.toISOString()]
        );
    }

    // ── Upsert With Revision Tracking ────────────────────────────────

    upsertMessageWithRevision(chatId: string, msg: UpsertMessageInput): void {
        const db = this.getDb();
        const now = new Date();

        const existing = db.query("SELECT text FROM messages WHERE chat_id = ? AND id = ?").get(chatId, msg.id) as {
            text: string | null;
        } | null;

        if (existing) {
            if (existing.text !== msg.text) {
                db.run(
                    `INSERT INTO message_revisions (chat_id, message_id, revision_type, old_text, new_text, revised_at_unix, revised_at_iso)
                     VALUES (?, ?, 'edit', ?, ?, ?, ?)`,
                    [
                        chatId,
                        msg.id,
                        existing.text,
                        msg.text,
                        msg.editedDateUnix ?? Math.floor(now.getTime() / 1000),
                        now.toISOString(),
                    ]
                );
            }

            db.run(
                `UPDATE messages SET text = ?, media_desc = ?, edited_date_unix = ?, reply_to_msg_id = ? WHERE chat_id = ? AND id = ?`,
                [
                    msg.text,
                    msg.mediaDescription ?? null,
                    msg.editedDateUnix ?? null,
                    msg.replyToMsgId ?? null,
                    chatId,
                    msg.id,
                ]
            );
        } else {
            db.run(
                `INSERT INTO messages (id, chat_id, sender_id, text, media_desc, is_outgoing, date_unix, date_iso, reply_to_msg_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    msg.id,
                    chatId,
                    msg.senderId ?? null,
                    msg.text,
                    msg.mediaDescription ?? null,
                    msg.isOutgoing ? 1 : 0,
                    msg.dateUnix,
                    msg.date,
                    msg.replyToMsgId ?? null,
                ]
            );

            db.run(
                `INSERT INTO message_revisions (chat_id, message_id, revision_type, old_text, new_text, revised_at_unix, revised_at_iso)
                 VALUES (?, ?, 'create', NULL, ?, ?, ?)`,
                [chatId, msg.id, msg.text, msg.dateUnix, msg.date]
            );
        }
    }

    getRevisions(chatId: string, messageId: number): MessageRevisionRow[] {
        const db = this.getDb();
        return db
            .query("SELECT * FROM message_revisions WHERE chat_id = ? AND message_id = ? ORDER BY revised_at_unix ASC")
            .all(chatId, messageId) as MessageRevisionRow[];
    }

    // ── Attachments ──────────────────────────────────────────────────

    upsertAttachment(input: UpsertAttachmentInput): void {
        const db = this.getDb();
        db.run(
            `INSERT OR REPLACE INTO attachments (chat_id, message_id, attachment_index, kind, mime_type, file_name, file_size, telegram_file_id, is_downloaded, local_path, sha256)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?,
                     COALESCE((SELECT is_downloaded FROM attachments WHERE chat_id = ? AND message_id = ? AND attachment_index = ?), 0),
                     (SELECT local_path FROM attachments WHERE chat_id = ? AND message_id = ? AND attachment_index = ?),
                     (SELECT sha256 FROM attachments WHERE chat_id = ? AND message_id = ? AND attachment_index = ?))`,
            [
                input.chat_id,
                input.message_id,
                input.attachment_index,
                input.kind,
                input.mime_type,
                input.file_name,
                input.file_size,
                input.telegram_file_id,
                input.chat_id,
                input.message_id,
                input.attachment_index,
                input.chat_id,
                input.message_id,
                input.attachment_index,
                input.chat_id,
                input.message_id,
                input.attachment_index,
            ]
        );
    }

    getAttachments(chatId: string, messageId: number): AttachmentRow[] {
        const db = this.getDb();
        return db
            .query("SELECT * FROM attachments WHERE chat_id = ? AND message_id = ? ORDER BY attachment_index ASC")
            .all(chatId, messageId) as AttachmentRow[];
    }

    /**
     * The attachments of a chat in (message_id, attachment_index) order. kinds filters in SQL; after and limit page
     * through them by keyset, so a caller never has to hold every row of a large chat.
     */
    listAttachments(
        chatId: string,
        options?: {
            since?: Date;
            until?: Date;
            kind?: string;
            kinds?: string[];
            after?: { messageId: number; attachmentIndex: number };
            limit?: number;
        }
    ): AttachmentRow[] {
        const db = this.getDb();
        const conditions = ["a.chat_id = ?"];
        const params: (string | number)[] = [chatId];

        if (options?.kind) {
            conditions.push("a.kind = ?");
            params.push(options.kind);
        }

        if (options?.kinds) {
            conditions.push(`a.kind IN (${options.kinds.map(() => "?").join(", ") || "NULL"})`);
            params.push(...options.kinds);
        }

        if (options?.after) {
            conditions.push("(a.message_id > ? OR (a.message_id = ? AND a.attachment_index > ?))");
            params.push(options.after.messageId, options.after.messageId, options.after.attachmentIndex);
        }

        let sql = "SELECT a.* FROM attachments a";

        if (options?.since || options?.until) {
            sql += " JOIN messages m ON a.chat_id = m.chat_id AND a.message_id = m.id";

            if (options.since) {
                conditions.push("m.date_unix >= ?");
                params.push(Math.floor(options.since.getTime() / 1000));
            }

            if (options.until) {
                conditions.push("m.date_unix <= ?");
                params.push(Math.floor(options.until.getTime() / 1000));
            }
        }

        sql += ` WHERE ${conditions.join(" AND ")} ORDER BY a.message_id ASC, a.attachment_index ASC`;

        if (options?.limit !== undefined) {
            sql += " LIMIT ?";
            params.push(options.limit);
        }

        return db.query(sql).all(...params) as AttachmentRow[];
    }

    markAttachmentDownloaded(
        chatId: string,
        messageId: number,
        attachmentIndex: number,
        localPath: string,
        sha256: string
    ): void {
        const db = this.getDb();
        db.run(
            "UPDATE attachments SET is_downloaded = 1, local_path = ?, sha256 = ? WHERE chat_id = ? AND message_id = ? AND attachment_index = ?",
            [localPath, sha256, chatId, messageId, attachmentIndex]
        );
    }

    // ── Sync Segments ────────────────────────────────────────────────

    insertSyncSegment(chatId: string, input: InsertSegmentInput): void {
        const db = this.getDb();
        db.run(
            `INSERT INTO sync_segments (chat_id, from_date_unix, to_date_unix, from_msg_id, to_msg_id, synced_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [chatId, input.fromDateUnix, input.toDateUnix, input.fromMsgId, input.toMsgId, new Date().toISOString()]
        );
    }

    getSyncSegments(chatId: string, fromDateUnix?: number, toDateUnix?: number): SyncSegmentRow[] {
        const db = this.getDb();
        let sql = "SELECT * FROM sync_segments WHERE chat_id = ?";
        const params: Array<string | number> = [chatId];

        if (fromDateUnix !== undefined) {
            sql += " AND to_date_unix > ?";
            params.push(fromDateUnix);
        }

        if (toDateUnix !== undefined) {
            sql += " AND from_date_unix < ?";
            params.push(toDateUnix);
        }

        sql += " ORDER BY from_date_unix ASC";

        return db.query(sql).all(...params) as SyncSegmentRow[];
    }

    getMissingSegments(chatId: string, fromDateUnix: number, toDateUnix: number): DateRange[] {
        const segments = this.getSyncSegments(chatId, fromDateUnix, toDateUnix);
        const gaps: DateRange[] = [];
        const sorted = [...segments].sort((a, b) => a.from_date_unix - b.from_date_unix);

        const merged: Array<{ from: number; to: number }> = [];

        for (const s of sorted) {
            if (merged.length === 0 || s.from_date_unix > merged[merged.length - 1].to) {
                merged.push({ from: s.from_date_unix, to: s.to_date_unix });
            } else {
                merged[merged.length - 1].to = Math.max(merged[merged.length - 1].to, s.to_date_unix);
            }
        }

        if (merged.length === 0) {
            return [{ fromDateUnix, toDateUnix }];
        }

        if (merged[0].from > fromDateUnix) {
            gaps.push({ fromDateUnix, toDateUnix: merged[0].from });
        }

        for (let i = 0; i < merged.length - 1; i++) {
            const currentEnd = merged[i].to;
            const nextStart = merged[i + 1].from;

            if (nextStart > currentEnd) {
                gaps.push({ fromDateUnix: currentEnd, toDateUnix: nextStart });
            }
        }

        const lastEnd = merged[merged.length - 1].to;

        if (lastEnd < toDateUnix) {
            gaps.push({ fromDateUnix: lastEnd, toDateUnix });
        }

        return gaps;
    }

    // ── Chat Metadata ────────────────────────────────────────────────

    upsertChat(input: { chat_id: string; chat_type: string; title: string; username: string | null }): void {
        const db = this.getDb();
        // A chats row can settle a group's form; the next resolveContactChatId reads the rows again.
        this.contactChatIds.clear();
        db.run(
            `INSERT INTO chats (chat_id, chat_type, title, username) VALUES (?, ?, ?, ?)
             ON CONFLICT(chat_id) DO UPDATE SET chat_type = excluded.chat_type, title = excluded.title, username = excluded.username`,
            [input.chat_id, input.chat_type, input.title, input.username]
        );
    }

    /**
     * The chat id that history.db stores for a watched contact, and whether local rows name it. The config keeps the
     * bare id, which is the chat id of a user. A channel is -100<id>. A group is the marked form that a chats row, a
     * stored message or a peers row names (-<id> for a basic group, -100<id> for a supergroup); with none, the
     * supergroup form is a guess (known: false), which a dialog list read can settle. A group or a channel never gets a
     * bare id: after V5 a bare id is a user's.
     */
    resolveContactChatId(contact: { userId: string; chatType?: ChatType }): { chatId: string; known: boolean } {
        const { userId } = contact;
        const chatType = contact.chatType ?? "user";

        if (chatType === "user" || !/^\d+$/.test(userId)) {
            return { chatId: userId, known: true };
        }

        const supergroup = `-100${userId}`;

        if (chatType === "channel") {
            return { chatId: supergroup, known: true };
        }

        const cacheKey = `${chatType}:${userId}`;
        const cached = this.contactChatIds.get(cacheKey);

        if (cached) {
            return { chatId: cached, known: true };
        }

        const db = this.getDb();
        // A row names a group when its chats row or peers row says group; a broadcast channel under -100<id> does not.
        // Messages with neither row are evidence too (they were stored for this group by a watch before V5 typed it).
        const namesGroup = (chatId: string): boolean => {
            const chat = this.getChat(chatId);
            const peer = this.getPeerByKey(chatId);

            if (chat || peer) {
                return chat?.chat_type === "group" || peer?.kind === "group";
            }

            return db.query("SELECT 1 FROM messages WHERE chat_id = ? LIMIT 1").get(chatId) !== null;
        };
        const basic = `-${userId}`;
        const namesBasic = namesGroup(basic);
        const namesSupergroup = namesGroup(supergroup);

        if (namesBasic === namesSupergroup) {
            // Neither (or, oddly, both): the supergroup form, not cached, so a later dialog list read can settle it.
            return { chatId: supergroup, known: false };
        }

        const chatId = namesBasic ? basic : supergroup;
        this.contactChatIds.set(cacheKey, chatId);
        return { chatId, known: true };
    }

    /** resolveContactChatId's chat id. */
    chatIdOfContact(contact: { userId: string; chatType?: ChatType }): string {
        return this.resolveContactChatId(contact).chatId;
    }

    /** Runs fn in one transaction: everything it writes lands together or not at all. */
    transaction<T>(fn: () => T): T {
        return this.getDb().transaction(fn)();
    }

    getChat(chatId: string): ChatRow | null {
        const db = this.getDb();
        return (db.query("SELECT * FROM chats WHERE chat_id = ?").get(chatId) as ChatRow) ?? null;
    }

    listChats(type?: string): ChatRow[] {
        const db = this.getDb();

        if (type) {
            return db.query("SELECT * FROM chats WHERE chat_type = ? ORDER BY title").all(type) as ChatRow[];
        }

        return db.query("SELECT * FROM chats ORDER BY chat_type, title").all() as ChatRow[];
    }

    // ── Peers ─────────────────────────────────────────────────────────

    /** Inserts or updates each peer. A stored access hash is never replaced with null, a stored name never with "". */
    upsertPeers(peers: PeerInput[]): void {
        if (peers.length === 0) {
            return;
        }

        const db = this.getDb();
        // A peers row can settle a group's form; the next resolveContactChatId reads the rows again.
        this.contactChatIds.clear();
        const now = Math.floor(Date.now() / 1000);
        const upsert = db.prepare(
            `INSERT INTO peers (peer_key, peer_id, peer_type, kind, display_name, username, access_hash, updated_at_unix)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(peer_key) DO UPDATE SET
                kind = excluded.kind,
                display_name = CASE WHEN excluded.display_name = '' THEN peers.display_name ELSE excluded.display_name END,
                username = COALESCE(excluded.username, peers.username),
                access_hash = COALESCE(excluded.access_hash, peers.access_hash),
                updated_at_unix = excluded.updated_at_unix`
        );

        db.transaction(() => {
            for (const peer of peers) {
                upsert.run(
                    peer.peer_key,
                    peer.peer_id,
                    peer.peer_type,
                    peer.kind,
                    peer.display_name,
                    peer.username,
                    peer.access_hash,
                    now
                );
            }
        })();
    }

    /** The peer of a marked id (peerKeyOf). */
    getPeerByKey(peerKey: string): PeerRow | null {
        const db = this.getDb();
        return (db.query("SELECT * FROM peers WHERE peer_key = ?").get(peerKey) as PeerRow | null) ?? null;
    }

    /** Every peer with this bare id: one per type that has it (a user, a basic group and a channel can share it). */
    getPeersById(peerId: string): PeerRow[] {
        const db = this.getDb();
        return db.query("SELECT * FROM peers WHERE peer_id = ? ORDER BY peer_key").all(peerId) as PeerRow[];
    }

    /** peer_key (the messages.sender_id form) to display_name, for the keys that have a peers row with a name. */
    getPeerNames(peerKeys: string[]): Map<string, string> {
        const db = this.getDb();
        const unique = [...new Set(peerKeys)];
        const names = new Map<string, string>();

        for (let start = 0; start < unique.length; start += 500) {
            const chunk = unique.slice(start, start + 500);
            const placeholders = chunk.map(() => "?").join(", ");
            const rows = db
                .query(`SELECT * FROM peers WHERE peer_key IN (${placeholders}) AND display_name <> ''`)
                .all(...chunk) as PeerRow[];

            for (const row of rows) {
                names.set(row.peer_key, row.display_name);
            }
        }

        return names;
    }

    /**
     * One newest message per sender of the chat without a name: no peers row, or a row whose name is empty (an
     * entity with no name and no username). Deleted messages are left out.
     */
    getUnknownSenders(chatId: string): SenderMessageRef[] {
        const db = this.getDb();
        return db
            .query(
                `SELECT m.sender_id AS senderId, MAX(m.id) AS messageId FROM messages m
                 WHERE m.chat_id = ? AND m.sender_id IS NOT NULL AND m.is_deleted = 0
                   AND NOT EXISTS (SELECT 1 FROM peers p WHERE p.peer_key = m.sender_id AND p.display_name <> '')
                 GROUP BY m.sender_id ORDER BY messageId DESC`
            )
            .all(chatId) as SenderMessageRef[];
    }

    /**
     * For each sender, its newest stored message below the given one (deleted messages left out); a sender with none is
     * dropped. One grouped query per 250 senders.
     */
    getOlderSenderMessages(chatId: string, senders: SenderMessageRef[]): SenderMessageRef[] {
        const db = this.getDb();
        const older: SenderMessageRef[] = [];

        for (let start = 0; start < senders.length; start += 250) {
            const chunk = senders.slice(start, start + 250);
            const values = chunk.map(() => "(?, ?)").join(", ");
            const rows = db
                .query(
                    `WITH asked(sender_id, below) AS (VALUES ${values})
                     SELECT m.sender_id AS senderId, MAX(m.id) AS messageId
                     FROM messages m JOIN asked a ON m.sender_id = a.sender_id AND m.id < a.below
                     WHERE m.chat_id = ? AND m.is_deleted = 0
                     GROUP BY m.sender_id`
                )
                .all(...chunk.flatMap((sender) => [sender.senderId, sender.messageId]), chatId) as SenderMessageRef[];
            older.push(...rows);
        }

        return older;
    }

    // ── Suggestion Edits ─────────────────────────────────────────────

    insertSuggestionEdit(input: SuggestionEditInput): void {
        const db = this.getDb();
        db.run(
            `INSERT INTO suggestion_edits (chat_id, message_id, suggested_text, edited_text, sent_text, provider, model, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                input.chatId,
                input.messageId,
                input.suggestedText,
                input.editedText,
                input.sentText,
                input.provider,
                input.model,
                new Date().toISOString(),
            ]
        );
    }

    getRecentSuggestionEdits(chatId: string, limit = 10): SuggestionEditRow[] {
        const db = this.getDb();
        return db
            .query(
                `SELECT suggested_text, edited_text, sent_text, created_at
                 FROM suggestion_edits WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?`
            )
            .all(chatId, limit) as SuggestionEditRow[];
    }

    // ── Stats ─────────────────────────────────────────────────────────

    getStats(chatId?: string): ChatStats[] {
        const db = this.getDb();

        if (chatId) {
            const row = db
                .query(`
				SELECT
					chat_id,
					COUNT(*) AS total_messages,
					SUM(CASE WHEN is_outgoing = 1 THEN 1 ELSE 0 END) AS outgoing_messages,
					SUM(CASE WHEN is_outgoing = 0 THEN 1 ELSE 0 END) AS incoming_messages,
					MIN(date_iso) AS first_message_date,
					MAX(date_iso) AS last_message_date
				FROM messages
				WHERE chat_id = ?
				GROUP BY chat_id
			`)
                .get(chatId) as {
                chat_id: string;
                total_messages: number;
                outgoing_messages: number;
                incoming_messages: number;
                first_message_date: string | null;
                last_message_date: string | null;
            } | null;

            if (!row) {
                return [];
            }

            const embeddedCount = this.getEmbeddedCount(chatId);

            return [
                {
                    chatId: row.chat_id,
                    totalMessages: row.total_messages,
                    outgoingMessages: row.outgoing_messages,
                    incomingMessages: row.incoming_messages,
                    firstMessageDate: row.first_message_date,
                    lastMessageDate: row.last_message_date,
                    embeddedMessages: embeddedCount,
                },
            ];
        }

        const rows = db
            .query(`
			SELECT
				chat_id,
				COUNT(*) AS total_messages,
				SUM(CASE WHEN is_outgoing = 1 THEN 1 ELSE 0 END) AS outgoing_messages,
				SUM(CASE WHEN is_outgoing = 0 THEN 1 ELSE 0 END) AS incoming_messages,
				MIN(date_iso) AS first_message_date,
				MAX(date_iso) AS last_message_date
			FROM messages
			GROUP BY chat_id
			ORDER BY total_messages DESC
		`)
            .all() as Array<{
            chat_id: string;
            total_messages: number;
            outgoing_messages: number;
            incoming_messages: number;
            first_message_date: string | null;
            last_message_date: string | null;
        }>;

        return rows.map((row) => ({
            chatId: row.chat_id,
            totalMessages: row.total_messages,
            outgoingMessages: row.outgoing_messages,
            incomingMessages: row.incoming_messages,
            firstMessageDate: row.first_message_date,
            lastMessageDate: row.last_message_date,
            embeddedMessages: this.getEmbeddedCount(row.chat_id),
        }));
    }

    getTotalMessageCount(): number {
        const db = this.getDb();
        const row = db.query("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt: number };
        return row.cnt;
    }
}
