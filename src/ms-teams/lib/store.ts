import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { callLogEventSubject } from "./call-log";
import { foldTeamsText } from "./decode";
import {
    isSystemMessageType,
    type ParsedConversation,
    type ParsedMessage,
    parseConversation,
    parseProfile,
    parseReplychain,
} from "./ingest-parse";
import type {
    ActivityRow,
    CallLogEvent,
    CallRange,
    CallRow,
    ConversationRow,
    ConversationType,
    ListConversationsOptions,
    ListMessagesOptions,
    MessageRow,
    PeopleRow,
    Person,
    TeamsDump,
} from "./types";

const log = logger.scoped("ms-teams").log;

interface AttendanceCandidateRow {
    id: string;
    title: string;
    participantCount: number;
    lastCallMs: number | null;
}

export class TeamsCache {
    private db: Database;

    constructor(dbPath: string, opts?: { readonly?: boolean }) {
        if (dbPath !== ":memory:") {
            mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
        }

        if (opts?.readonly) {
            this.db = new Database(dbPath, { readonly: true });
            return;
        }

        this.db = new Database(dbPath);
        this.db.run("PRAGMA journal_mode = WAL");
        this.db.run("PRAGMA foreign_keys = ON");
        this.migrate();

        if (dbPath !== ":memory:") {
            chmodSync(dbPath, 0o600);
        }
    }

    close(): void {
        this.db.close();
    }

    private migrate(): void {
        this.db.run(`CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            title TEXT NOT NULL,
            topic TEXT,
            members_json TEXT NOT NULL,
            last_message_time INTEGER,
            last_preview TEXT,
            member_count INTEGER NOT NULL DEFAULT 0
        )`);
        this.db.run(messagesTableSql("messages"));
        this.db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
            text, content=messages, content_rowid=rowid, tokenize='unicode61'
        )`);
        this.addClientMessageIdColumn();
        this.migrateMessagesToRetainedSchema();
        this.createMessageIndexAndTriggers();
        this.db.run(`CREATE TABLE IF NOT EXISTS people (
            mri TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            email TEXT,
            upn TEXT
        )`);
        this.db.run(`CREATE TABLE IF NOT EXISTS calls (
            id TEXT PRIMARY KEY,
            start_time TEXT,
            end_time TEXT,
            call_type TEXT,
            call_state TEXT,
            call_direction TEXT,
            thread_id TEXT,
            summary TEXT NOT NULL DEFAULT ''
        )`);
        this.db.run(`CREATE TABLE IF NOT EXISTS activity (
            id TEXT PRIMARY KEY,
            activity_type TEXT NOT NULL,
            activity_subtype TEXT,
            source_thread_id TEXT,
            source_message_id TEXT,
            timestamp INTEGER
        )`);
        this.db.run(`CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )`);
        this.db.run(`CREATE TABLE IF NOT EXISTS call_log_events (
            call_id TEXT NOT NULL,
            at INTEGER NOT NULL,
            kind TEXT NOT NULL,
            subject TEXT NOT NULL,
            PRIMARY KEY (call_id, at, kind, subject)
        )`);
    }

    /** Older stores have no client_message_id; the next sync fills it for every message still in the Teams cache. */
    private addClientMessageIdColumn(): void {
        const columns = this.db.query(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>;

        if (!columns.some((c) => c.name === "client_message_id")) {
            this.db.run(`ALTER TABLE messages ADD COLUMN client_message_id TEXT`);
        }
    }

    /**
     * Stores from before message retention keyed messages by id alone and had no
     * deleted_at / last_seen_at. Copy them into the new table keeping each rowid,
     * so the external-content FTS index stays valid.
     */
    private migrateMessagesToRetainedSchema(): void {
        const columns = this.db.query(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>;

        if (columns.some((c) => c.name === "last_seen_at")) {
            return;
        }

        const seenAt = Date.parse(this.getMeta("ingested_at") ?? "") || 0;
        const copied = MESSAGE_CONTENT_COLUMNS.join(", ");
        const tx = this.db.transaction(() => {
            this.db.run(messagesTableSql("messages_retained"));
            this.db.run(
                `INSERT OR IGNORE INTO messages_retained (rowid, id, conversation_id, ${copied}, deleted_at, last_seen_at)
                 SELECT rowid, id, conversation_id, ${copied}, NULL, ? FROM messages`,
                [seenAt]
            );
            this.db.run(`DROP TABLE messages`);
            this.db.run(`ALTER TABLE messages_retained RENAME TO messages`);
            this.createMessageIndexAndTriggers();
            this.db.run(`INSERT INTO messages_fts(messages_fts) VALUES('rebuild')`);
        });
        tx();
        log.debug("[ms-teams] migrated messages to the retained-history schema");
    }

    private createMessageIndexAndTriggers(): void {
        this.db.run(
            `CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversation_id, original_arrival_time)`
        );
        this.db.run(`CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
        END`);
        this.db.run(`CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', old.rowid, old.text);
        END`);
        this.db.run(`CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', old.rowid, old.text);
            INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
        END`);
    }

    /**
     * Upserts the snapshot. The Teams client cache drops old messages over time, so a
     * message missing from this snapshot is kept; a newer version replaces an older one.
     */
    ingestDump(
        dump: TeamsDump,
        opts?: { force?: boolean }
    ): { conversations: number; messages: number; people: number } {
        if (!opts?.force && dump.conversations.length === 0 && dump.replychains.length === 0) {
            throw new Error("Teams dump is empty; the snapshot probably failed. Pass --force to accept it.");
        }

        const people = new Map<string, Person>();
        let meMri: string | null = this.getMeta("me_mri");

        for (const raw of dump.profiles) {
            const person = parseProfile(raw);

            if (person) {
                people.set(person.mri, person);
            }
        }

        const conversations = new Map<string, ParsedConversation>();

        for (const raw of dump.conversations) {
            const parsed = parseConversation(raw);

            if (parsed) {
                conversations.set(parsed.id, parsed);

                for (const member of parsed.members) {
                    if (!people.has(member.mri)) {
                        people.set(member.mri, member);
                    }
                }
            }
        }

        const messages = new Map<string, ParsedMessage>();

        for (const raw of dump.replychains) {
            for (const parsed of parseReplychain(raw, meMri)) {
                const key = `${parsed.conversationId}\u0000${parsed.id}`;
                const prev = messages.get(key);

                if (!prev || parsed.version >= prev.version) {
                    messages.set(key, parsed);
                }

                if (parsed.isFromMe && parsed.fromMri) {
                    meMri = parsed.fromMri;
                }

                if (parsed.fromMri && parsed.fromName && !people.has(parsed.fromMri)) {
                    people.set(parsed.fromMri, {
                        mri: parsed.fromMri,
                        displayName: parsed.fromName,
                        email: null,
                    });
                }
            }
        }

        if (meMri) {
            for (const msg of messages.values()) {
                if (!msg.isFromMe && msg.fromMri === meMri) {
                    msg.isFromMe = true;
                }
            }
        }

        const seenAt = Math.max(Date.now(), Number(this.getMeta("last_seen_at") ?? 0) + 1);
        const tx = this.db.transaction(() => {
            const insertConv = this.db.prepare(
                `INSERT INTO conversations (id, type, title, topic, members_json, last_message_time, last_preview, member_count)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    type = excluded.type,
                    title = excluded.title,
                    topic = excluded.topic,
                    members_json = excluded.members_json,
                    last_message_time = MAX(COALESCE(excluded.last_message_time, 0), COALESCE(conversations.last_message_time, 0)),
                    last_preview = COALESCE(excluded.last_preview, conversations.last_preview),
                    member_count = excluded.member_count`
            );
            const insertMsg = this.db.prepare(upsertMessageSql());
            const insertPerson = this.db.prepare(
                `INSERT OR REPLACE INTO people (mri, display_name, email, upn) VALUES (?, ?, ?, ?)`
            );

            for (const conv of conversations.values()) {
                insertConv.run(
                    conv.id,
                    conv.type,
                    conv.title,
                    conv.topic,
                    SafeJSON.stringify(conv.members),
                    conv.lastMessageTime,
                    conv.lastPreview,
                    conv.members.length
                );
            }

            for (const msg of messages.values()) {
                insertMsg.run(
                    msg.id,
                    msg.conversationId,
                    msg.sequenceId,
                    msg.clientMessageId,
                    msg.version,
                    msg.originalArrivalTime,
                    msg.fromMri,
                    msg.fromName,
                    msg.isFromMe ? 1 : 0,
                    msg.messageType,
                    msg.text,
                    msg.html,
                    msg.replyToId,
                    SafeJSON.stringify(msg.reactions),
                    SafeJSON.stringify(msg.mentions),
                    SafeJSON.stringify(msg.links),
                    SafeJSON.stringify(msg.attachments),
                    msg.deletedAt,
                    seenAt
                );
            }

            for (const person of people.values()) {
                insertPerson.run(person.mri, person.displayName, person.email, person.email);
            }

            this.ingestCalls(dump.calls);
            this.ingestActivity(dump.activity);
        });

        tx();

        if (meMri) {
            this.setMeta("me_mri", meMri);
        }

        this.setMeta("ingested_at", new Date(seenAt).toISOString());
        this.setMeta("last_seen_at", String(seenAt));
        log.debug(
            { conversations: conversations.size, messages: messages.size, people: people.size },
            "[ms-teams] ingest complete"
        );

        return { conversations: conversations.size, messages: messages.size, people: people.size };
    }

    private ingestCalls(rows: unknown[]): void {
        const insert = this.db.prepare(
            `INSERT OR REPLACE INTO calls (id, start_time, end_time, call_type, call_state, call_direction, thread_id, summary)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );

        for (const raw of rows) {
            if (!raw || typeof raw !== "object") {
                continue;
            }

            const rec = raw as Record<string, unknown>;
            const id = String(rec.id ?? "");

            if (!id) {
                continue;
            }

            insert.run(
                id,
                rec.startTime ? String(rec.startTime) : null,
                rec.endTime ? String(rec.endTime) : null,
                rec.callType ? String(rec.callType) : null,
                rec.callState ? String(rec.callState) : null,
                rec.callDirection ? String(rec.callDirection) : null,
                rec.groupChatThreadId ? String(rec.groupChatThreadId) : null,
                SafeJSON.stringify(rec)
            );
        }
    }

    private ingestActivity(rows: unknown[]): void {
        const insert = this.db.prepare(
            `INSERT OR REPLACE INTO activity (id, activity_type, activity_subtype, source_thread_id, source_message_id, timestamp)
             VALUES (?, ?, ?, ?, ?, ?)`
        );

        for (const raw of rows) {
            if (!raw || typeof raw !== "object") {
                continue;
            }

            const rec = raw as Record<string, unknown>;
            const id = String(rec.activityId ?? rec.id ?? "");

            if (!id) {
                continue;
            }

            const ts = typeof rec.timestamp === "number" ? rec.timestamp : Number(rec.timestamp) || null;
            insert.run(
                id,
                String(rec.activityType ?? ""),
                rec.activitySubtype ? String(rec.activitySubtype) : null,
                rec.sourceThreadId ? String(rec.sourceThreadId) : null,
                rec.sourceMessageId ? String(rec.sourceMessageId) : null,
                ts
            );
        }
    }

    setMeta(key: string, value: string): void {
        this.db.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, [key, value]);
    }

    getMeta(key: string): string | null {
        const row = this.db.query(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | null;
        return row?.value ?? null;
    }

    /** Keep web-client call-log facts past the log's rotation. Returns how many were new. */
    ingestCallLogEvents(events: CallLogEvent[]): number {
        const insert = this.db.prepare(
            `INSERT OR IGNORE INTO call_log_events (call_id, at, kind, subject) VALUES (?, ?, ?, ?)`
        );
        let added = 0;
        const tx = this.db.transaction(() => {
            for (const event of events) {
                added += insert.run(event.callId, event.at, event.kind, callLogEventSubject(event)).changes;
            }
        });
        tx();

        return added;
    }

    listCallLogEvents(callIds: string[]): CallLogEvent[] {
        if (callIds.length === 0) {
            return [];
        }

        const rows = this.db
            .query(
                `SELECT call_id, at, kind, subject FROM call_log_events
                 WHERE call_id IN (${callIds.map(() => "?").join(", ")}) ORDER BY at`
            )
            .all(...callIds) as Array<{ call_id: string; at: number; kind: string; subject: string }>;

        return rows.flatMap((row) => {
            const event = callLogEventFromRow(row);
            return event ? [event] : [];
        });
    }

    callIdsForThread(threadId: string, range?: CallRange): string[] {
        const rows = this.db
            .query(
                `SELECT DISTINCT call_id FROM call_log_events
                 WHERE kind = 'thread-link' AND subject = ? AND at BETWEEN ? AND ?`
            )
            .all(threadId, range?.fromMs ?? 0, range?.toMs ?? Number.MAX_SAFE_INTEGER) as Array<{ call_id: string }>;

        return rows.map((row) => row.call_id);
    }

    /** Cached call history, call messages and web-log thread links can each survive without the other two. */
    attendanceCandidates(threadIds: string[]): AttendanceCandidateRow[] {
        if (!threadIds.length) {
            return [];
        }

        return this.db
            .query<AttendanceCandidateRow, [string]>(`
            WITH matched(id) AS (SELECT value FROM json_each(?)),
            call_times(id, at) AS (
                SELECT thread_id,
                       MAX(ROUND((COALESCE(julianday(end_time), julianday(start_time)) - 2440587.5) * 86400000))
                FROM calls WHERE thread_id IN matched GROUP BY thread_id
                UNION ALL
                SELECT conversation_id, MAX(original_arrival_time)
                FROM messages WHERE conversation_id IN matched AND message_type = 'Event/Call' GROUP BY conversation_id
                UNION ALL
                SELECT subject, MAX(at)
                FROM call_log_events WHERE kind = 'thread-link' AND subject IN matched GROUP BY subject
            )
            SELECT c.id, c.title, c.member_count AS participantCount, MAX(call_times.at) AS lastCallMs
            FROM conversations c LEFT JOIN call_times ON call_times.id = c.id
            WHERE c.id IN matched
            GROUP BY c.id HAVING c.type = 'meeting' OR MAX(call_times.at) IS NOT NULL
            ORDER BY lastCallMs DESC, c.id LIMIT 8
        `)
            .all(SafeJSON.stringify(threadIds));
    }

    /** The meeting chats with a trace of a call (a call message or a web-log thread link) between two times. */
    meetingChatsWithCall(range: CallRange): string[] {
        return this.db
            .query<{ id: string }, [number, number, number, number]>(`
            SELECT id FROM conversations WHERE type = 'meeting' AND id IN (
                SELECT conversation_id FROM messages
                WHERE message_type = 'Event/Call' AND original_arrival_time BETWEEN ? AND ?
                UNION
                SELECT subject FROM call_log_events WHERE kind = 'thread-link' AND at BETWEEN ? AND ?
            ) ORDER BY id
        `)
            .all(range.fromMs, range.toMs, range.fromMs, range.toMs)
            .map((row) => row.id);
    }

    counts(): { conversations: number; messages: number; people: number; calls: number; activity: number } {
        const one = (table: string) => {
            const row = this.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
            return row.n;
        };

        return {
            conversations: one("conversations"),
            messages: one("messages"),
            people: one("people"),
            calls: one("calls"),
            activity: one("activity"),
        };
    }

    listConversations(opts: ListConversationsOptions = {}): ConversationRow[] {
        const rows = this.db.query(`SELECT * FROM conversations ORDER BY last_message_time DESC`).all() as Array<{
            id: string;
            type: ConversationType;
            title: string;
            topic: string | null;
            members_json: string;
            last_message_time: number | null;
            last_preview: string | null;
            member_count: number;
        }>;
        const foldedWith = opts.withName ? foldTeamsText(opts.withName) : "";
        const foldedTopic = opts.topic ? foldTeamsText(opts.topic) : "";
        const fromMs = opts.from?.getTime();
        const toMs = opts.to?.getTime();
        const out: ConversationRow[] = [];

        for (const row of rows) {
            if (opts.type && opts.type !== "group" && row.type !== opts.type) {
                continue;
            }

            if (opts.type === "group" && (row.type === "meeting" || isOneToOneId(row.id, row.title))) {
                continue;
            }

            if (fromMs !== undefined && (row.last_message_time ?? 0) < fromMs) {
                continue;
            }

            if (toMs !== undefined && (row.last_message_time ?? 0) > toMs) {
                continue;
            }

            const hay = `${foldTeamsText(row.title)} ${foldTeamsText(row.topic)} ${foldTeamsText(row.members_json)}`;

            if (foldedWith && !hay.includes(foldedWith)) {
                continue;
            }

            if (foldedTopic && !hay.includes(foldedTopic)) {
                continue;
            }

            out.push(mapConversationRow(row));

            if (opts.limit && out.length >= opts.limit) {
                break;
            }
        }

        return out;
    }

    getConversation(id: string): ConversationRow | null {
        const row = this.db.query(`SELECT * FROM conversations WHERE id = ?`).get(id) as {
            id: string;
            type: ConversationType;
            title: string;
            topic: string | null;
            members_json: string;
            last_message_time: number | null;
            last_preview: string | null;
            member_count: number;
        } | null;

        return row ? mapConversationRow(row) : null;
    }

    listMessages(conversationId: string, opts: ListMessagesOptions = {}): MessageRow[] {
        const fromMs = opts.from?.getTime() ?? 0;
        const toMs = opts.to?.getTime() ?? Number.MAX_SAFE_INTEGER;
        const messageType = opts.messageType ?? null;
        const rows = this.db
            .query(
                `SELECT * FROM messages WHERE conversation_id = ? AND original_arrival_time >= ? AND original_arrival_time <= ?
                 AND (? IS NULL OR message_type = ?)
                 ORDER BY original_arrival_time ASC, sequence_id ASC`
            )
            .all(conversationId, fromMs, toMs, messageType, messageType) as Array<Record<string, unknown>>;
        const mapped = rows.map(mapMessageRow);

        if (opts.includeSystem === false) {
            return mapped.filter((m) => !isSystemMessageType(m.messageType));
        }

        return mapped;
    }

    /**
     * What people wrote in these chats, in the order in which this Mac received it: the row number of the copy, which an
     * edit or a new sync never changes. A message that arrives late has an old time and a new row.
     */
    messagesAfter(ask: {
        conversationIds: readonly string[];
        row: number;
        from: Date;
        limit: number;
    }): { row: number; message: MessageRow }[] {
        const rows = this.db
            .query(
                `SELECT rowid AS copy_row, * FROM messages
                 WHERE rowid > ?1 AND conversation_id IN (SELECT value FROM json_each(?2)) AND original_arrival_time >= ?3
                   AND ${WRITTEN_BY_PEOPLE}
                 ORDER BY rowid LIMIT ?4`
            )
            .all(
                ask.row,
                SafeJSON.stringify(ask.conversationIds, { strict: true }),
                ask.from.getTime(),
                ask.limit
            ) as Array<Record<string, unknown>>;
        return rows.map((row) => ({ row: Number(row.copy_row), message: mapMessageRow(row) }));
    }

    /**
     * The messages up to a row that an edit changed after a version, in the order of the edits. Teams gives an edited
     * message a higher version, and it keeps its row here.
     */
    messagesEditedAfter(ask: {
        conversationIds: readonly string[];
        row: number;
        version: number;
        from: Date;
        limit: number;
    }): { row: number; message: MessageRow }[] {
        const rows = this.db
            .query(
                `SELECT rowid AS copy_row, * FROM messages
                 WHERE rowid <= ?1 AND version > ?2 AND conversation_id IN (SELECT value FROM json_each(?3))
                   AND original_arrival_time >= ?4 AND ${WRITTEN_BY_PEOPLE}
                 ORDER BY version, rowid LIMIT ?5`
            )
            .all(
                ask.row,
                ask.version,
                SafeJSON.stringify(ask.conversationIds, { strict: true }),
                ask.from.getTime(),
                ask.limit
            ) as Array<Record<string, unknown>>;
        return rows.map((row) => ({ row: Number(row.copy_row), message: mapMessageRow(row) }));
    }

    /** The highest version in the copy; 0 for an empty one. */
    lastVersion(): number {
        const row = this.db.query("SELECT max(version) AS version FROM messages").get() as { version: number | null };
        return row.version ?? 0;
    }

    /** Which message stands at a row; null for none. A copy that was made anew gives the row to another one. */
    messageAt(row: number): string | null {
        const found = this.db
            .query("SELECT conversation_id || '/' || id AS message FROM messages WHERE rowid = ?")
            .get(row) as { message: string } | null;
        return found?.message ?? null;
    }

    /** The messages of people next to one message of a chat, in the order in which they were written. */
    messagesBeside(ask: { conversationId: string; id: string; side: "before" | "after"; limit: number }): MessageRow[] {
        const [sign, order] = ask.side === "before" ? ["<", "DESC"] : [">", "ASC"];
        const rows = this.db
            .query(
                `SELECT * FROM messages
                 WHERE conversation_id = ?1 AND (original_arrival_time, rowid) ${sign}
                       (SELECT original_arrival_time, rowid FROM messages WHERE conversation_id = ?1 AND id = ?2)
                   AND ${WRITTEN_BY_PEOPLE}
                 ORDER BY original_arrival_time ${order}, rowid ${order} LIMIT ?3`
            )
            .all(ask.conversationId, ask.id, ask.limit) as Array<Record<string, unknown>>;
        const mapped = rows.map(mapMessageRow);
        return ask.side === "before" ? mapped.reverse() : mapped;
    }

    /** The newest row number of the copy; 0 for an empty one. */
    lastRow(): number {
        const row = this.db.query("SELECT max(rowid) AS row FROM messages").get() as { row: number | null } | null;
        return row?.row ?? 0;
    }

    searchMessages(
        text: string,
        opts: {
            withName?: string;
            conversationId?: string;
            from?: Date;
            to?: Date;
            limit?: number;
            /** The text is the beginning of a word. */
            prefix?: boolean;
            /** A second test of a match. It runs before `limit`, so a dropped match takes no place. */
            accepts?: (row: MessageRow) => boolean;
        }
    ): MessageRow[] {
        const requested = opts.limit ?? 50;
        const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 500) : 50;
        const foldedWith = opts.withName ? foldTeamsText(opts.withName) : "";
        // Every bound that SQL can hold stands before LIMIT, else matches outside it use the limit up.
        const where = ["messages_fts MATCH ?"];
        const params: (string | number)[] = [`${escapeFts(text)}${opts.prefix ? "*" : ""}`];

        if (opts.conversationId) {
            where.push("m.conversation_id = ?");
            params.push(opts.conversationId);
        }

        if (opts.from) {
            where.push("m.original_arrival_time >= ?");
            params.push(opts.from.getTime());
        }

        if (opts.to) {
            where.push("m.original_arrival_time <= ?");
            params.push(opts.to.getTime());
        }

        // The two tests that run here read on, row by row, until enough rows passed them.
        const testedHere = foldedWith !== "" || opts.accepts !== undefined;
        const statement = this.db.query<Record<string, unknown>, (string | number)[]>(
            `SELECT m.* FROM messages_fts f
             JOIN messages m ON m.rowid = f.rowid
             WHERE ${where.join(" AND ")}
             ORDER BY m.original_arrival_time DESC${testedHere ? "" : " LIMIT ?"}`
        );
        const out: MessageRow[] = [];

        for (const raw of statement.iterate(...params, ...(testedHere ? [] : [limit]))) {
            const row = mapMessageRow(raw);

            if (foldedWith) {
                const conv = this.getConversation(row.conversationId);
                const hay = `${foldTeamsText(row.fromName)} ${foldTeamsText(conv?.title)} ${foldTeamsText(conv?.membersJson)}`;

                if (!hay.includes(foldedWith)) {
                    continue;
                }
            }

            if (opts.accepts && !opts.accepts(row)) {
                continue;
            }

            out.push(row);

            if (out.length >= limit) {
                break;
            }
        }

        return out;
    }

    listPeople(query?: string): PeopleRow[] {
        const rows = this.db
            .query(`SELECT mri, display_name, email, upn FROM people ORDER BY display_name`)
            .all() as Array<{
            mri: string;
            display_name: string;
            email: string | null;
            upn: string | null;
        }>;
        const folded = query ? foldTeamsText(query) : "";
        const out: PeopleRow[] = [];

        for (const row of rows) {
            if (folded) {
                const hay = `${foldTeamsText(row.display_name)} ${foldTeamsText(row.email)} ${foldTeamsText(row.upn)}`;

                if (!hay.includes(folded)) {
                    continue;
                }
            }

            out.push({
                mri: row.mri,
                displayName: row.display_name,
                email: row.email,
                upn: row.upn,
            });
        }

        return out;
    }

    listCalls(): CallRow[] {
        const rows = this.db.query(`SELECT * FROM calls ORDER BY start_time DESC`).all() as Array<
            Record<string, unknown>
        >;
        return rows.map((row) => ({
            id: String(row.id),
            startTime: row.start_time ? String(row.start_time) : null,
            endTime: row.end_time ? String(row.end_time) : null,
            callType: row.call_type ? String(row.call_type) : null,
            callState: row.call_state ? String(row.call_state) : null,
            callDirection: row.call_direction ? String(row.call_direction) : null,
            threadId: row.thread_id ? String(row.thread_id) : null,
            summary: String(row.summary ?? ""),
        }));
    }

    listActivity(): ActivityRow[] {
        const rows = this.db.query(`SELECT * FROM activity ORDER BY timestamp DESC`).all() as Array<
            Record<string, unknown>
        >;
        return rows.map((row) => ({
            id: String(row.id),
            activityType: String(row.activity_type ?? ""),
            activitySubtype: row.activity_subtype ? String(row.activity_subtype) : null,
            sourceThreadId: row.source_thread_id ? String(row.source_thread_id) : null,
            sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
            timestamp: typeof row.timestamp === "number" ? row.timestamp : null,
        }));
    }

    listFiles(
        conversationId?: string
    ): Array<{ conversationId: string; messageId: string; name: string; url: string | null }> {
        const sql = conversationId
            ? `SELECT id, conversation_id, attachments_json FROM messages WHERE conversation_id = ? AND attachments_json != '[]'`
            : `SELECT id, conversation_id, attachments_json FROM messages WHERE attachments_json != '[]'`;
        const rows = conversationId
            ? (this.db.query(sql).all(conversationId) as Array<Record<string, unknown>>)
            : (this.db.query(sql).all() as Array<Record<string, unknown>>);
        const out: Array<{ conversationId: string; messageId: string; name: string; url: string | null }> = [];

        for (const row of rows) {
            let attachments: Array<{ name?: string; url?: string | null }> = [];

            try {
                attachments = SafeJSON.parse(String(row.attachments_json ?? "[]"));
            } catch (err) {
                log.debug({ err }, "[ms-teams] attachments_json parse failed");
                continue;
            }

            if (!Array.isArray(attachments)) {
                continue;
            }

            for (const attachment of attachments) {
                out.push({
                    conversationId: String(row.conversation_id),
                    messageId: String(row.id),
                    name: String(attachment.name ?? "attachment"),
                    url: attachment.url ?? null,
                });
            }
        }

        return out;
    }
}

/** Words that a person typed: no call, no member change, no picture without a word, nothing deleted. */
const WRITTEN_BY_PEOPLE =
    "message_type IN ('RichText/Html', 'Text') AND deleted_at IS NULL AND trim(coalesce(text, '')) <> ''";

const MESSAGE_CONTENT_COLUMNS = [
    "sequence_id",
    "client_message_id",
    "version",
    "original_arrival_time",
    "from_mri",
    "from_name",
    "is_from_me",
    "message_type",
    "text",
    "html",
    "reply_to_id",
    "reactions_json",
    "mentions_json",
    "links_json",
    "attachments_json",
] as const;

function messagesTableSql(table: string): string {
    return `CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        sequence_id INTEGER,
        client_message_id TEXT,
        version INTEGER,
        original_arrival_time INTEGER NOT NULL,
        from_mri TEXT,
        from_name TEXT,
        is_from_me INTEGER NOT NULL DEFAULT 0,
        message_type TEXT NOT NULL,
        text TEXT,
        html TEXT,
        reply_to_id TEXT,
        reactions_json TEXT NOT NULL DEFAULT '[]',
        mentions_json TEXT NOT NULL DEFAULT '[]',
        links_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        deleted_at INTEGER,
        last_seen_at INTEGER,
        PRIMARY KEY (conversation_id, id)
    )`;
}

/**
 * A newer version replaces the stored one, except that a deletion keeps the last
 * content we saw and only records deleted_at. last_seen_at always moves forward.
 */
function upsertMessageSql(): string {
    const newer = "excluded.version >= COALESCE(messages.version, 0)";
    const contentUpdates = MESSAGE_CONTENT_COLUMNS.filter((c) => c !== "version" && c !== "is_from_me").map(
        (c) => `${c} = CASE WHEN ${newer} AND excluded.deleted_at IS NULL THEN excluded.${c} ELSE messages.${c} END`
    );

    return `INSERT INTO messages (id, conversation_id, ${MESSAGE_CONTENT_COLUMNS.join(", ")}, deleted_at, last_seen_at)
        VALUES (${Array(MESSAGE_CONTENT_COLUMNS.length + 4)
            .fill("?")
            .join(", ")})
        ON CONFLICT(conversation_id, id) DO UPDATE SET
            ${contentUpdates.join(",\n            ")},
            is_from_me = MAX(excluded.is_from_me, messages.is_from_me),
            deleted_at = CASE WHEN ${newer} THEN excluded.deleted_at ELSE messages.deleted_at END,
            version = MAX(excluded.version, COALESCE(messages.version, 0)),
            last_seen_at = excluded.last_seen_at`;
}

function mapConversationRow(row: {
    id: string;
    type: ConversationType;
    title: string;
    topic: string | null;
    members_json: string;
    last_message_time: number | null;
    last_preview: string | null;
    member_count: number;
}): ConversationRow {
    return {
        id: row.id,
        type: row.type,
        title: row.title,
        topic: row.topic,
        membersJson: row.members_json,
        lastMessageTime: row.last_message_time,
        lastPreview: row.last_preview,
        memberCount: row.member_count,
    };
}

function mapMessageRow(row: Record<string, unknown>): MessageRow {
    return {
        id: String(row.id),
        conversationId: String(row.conversation_id),
        sequenceId: typeof row.sequence_id === "number" ? row.sequence_id : null,
        clientMessageId: row.client_message_id ? String(row.client_message_id) : null,
        version: typeof row.version === "number" ? row.version : null,
        originalArrivalTime: Number(row.original_arrival_time),
        fromMri: row.from_mri ? String(row.from_mri) : null,
        fromName: row.from_name ? String(row.from_name) : null,
        isFromMe: row.is_from_me === 1 || row.is_from_me === true,
        messageType: String(row.message_type ?? ""),
        text: String(row.text ?? ""),
        html: row.html ? String(row.html) : null,
        replyToId: row.reply_to_id ? String(row.reply_to_id) : null,
        reactionsJson: String(row.reactions_json ?? "[]"),
        mentionsJson: String(row.mentions_json ?? "[]"),
        linksJson: String(row.links_json ?? "[]"),
        attachmentsJson: String(row.attachments_json ?? "[]"),
        deletedAt: typeof row.deleted_at === "number" ? row.deleted_at : null,
        lastSeenAt: typeof row.last_seen_at === "number" ? row.last_seen_at : null,
    };
}

function callLogEventFromRow(row: { call_id: string; at: number; kind: string; subject: string }): CallLogEvent | null {
    const base = { callId: row.call_id, at: row.at };

    switch (row.kind) {
        case "participant-added":
        case "participant-removed":
            return { ...base, kind: row.kind, mri: row.subject };
        case "self-state":
            return { ...base, kind: "self-state", state: row.subject };
        case "thread-link":
            return { ...base, kind: "thread-link", threadId: row.subject };
        default:
            log.debug({ kind: row.kind }, "[ms-teams] skipped a call-log row of an unknown kind");
            return null;
    }
}

export function isOneToOneId(id: string, title: string): boolean {
    return id.includes("@unq.gbl.spaces") && !/\+\d+/.test(title);
}

function escapeFts(query: string): string {
    const cleaned = query.replace(/"/g, '""').trim();
    return `"${cleaned}"`;
}
