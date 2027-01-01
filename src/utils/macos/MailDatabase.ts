import type { Database } from "bun:sqlite";
import { buildOrderedLikePattern, escapeLike } from "@genesiscz/utils/database";
import { attachReadonly, detachQuietly } from "@genesiscz/utils/database/attach";
import { logger } from "@genesiscz/utils/logger";
import { ENVELOPE_INDEX_PATH } from "@genesiscz/utils/macos/mail/constants";
import type { MailDB } from "@genesiscz/utils/macos/mail/db-types";
import { type IncomingAsk, type IncomingPage, readIncomingMails } from "@genesiscz/utils/macos/mail/incoming";
import {
    type MailReply,
    mailReply,
    readSentMails,
    type SentAsk,
    type SentPage,
} from "@genesiscz/utils/macos/mail/sent";
import type {
    AccountInfo,
    MailAttachment,
    MailMessageRow,
    MailRecipient,
    ReceiverInfo,
    SearchOptions,
} from "@genesiscz/utils/macos/mail/types";
import {
    type MailAnswer,
    mailAnswer,
    readWaitingMails,
    sentFrom,
    type WaitingAsk,
    type WaitingPage,
} from "@genesiscz/utils/macos/mail/waiting";
import { type Expression, type SqlBool, sql } from "kysely";
import { MacDatabase } from "./MacDatabase";
import { type MailFilterOptions, resolveMailboxRowids, SQL_BIND_BATCH } from "./mail-sql";

/**
 * Return chunk IDs from `<tableName>_content` whose `source_id` (Mail.app
 * ROWID) is now stale relative to the live envelope DB:
 *   - the message no longer exists in the envelope (hard-deleted), OR
 *   - the message is soft-deleted (`deleted = 1`), OR
 *   - the message's `date_sent` differs from what we stored at index time
 *     (rare — server-side date correction via IMAP/Exchange resync).
 *
 * Read-only — does NOT mutate the index. Callers should hand the returned
 * IDs to `store.removeChunks()` so vectors and content rows are removed in
 * the same transaction. The previous helper deleted directly from `_content`
 * and leaked vectors in `_vec` / `_embeddings`.
 *
 * Note on ROWID stability: Mail.app's `messages` table is `INTEGER PRIMARY
 * KEY AUTOINCREMENT`, so deleted ROWIDs are NEVER reused — recovered chunks
 * never need re-indexing after a prune (issue #162).
 *
 * @param indexDb     The indexer's read-write DB (e.g. ~/.genesis-tools/indexer/macos-mail/index.db)
 * @param envelopeDb  Mail.app's Envelope Index (readonly, opened by caller)
 * @param tableName   Sanitized index name, e.g. "macos_mail"
 * @returns           Chunk IDs (PK in `<tableName>_content`) to delete.
 */
export function selectStaleMailChunkIds(indexDb: Database, envelopeDb: Database, tableName: string): string[] {
    const contentTable = `${tableName}_content`;
    const envFilename = (envelopeDb as unknown as { filename?: string }).filename;
    const usingMemory = !envFilename || envFilename === ":memory:";

    const buildSql = (envSource: string): string => `
        SELECT CAST(c.id AS TEXT) AS id FROM ${contentTable} c
        LEFT JOIN ${envSource} m ON m.ROWID = CAST(c.source_id AS INTEGER)
        WHERE m.ROWID IS NULL
           OR m.deleted = 1
           OR m.date_sent != CAST(json_extract(c.metadata_json, '$.dateSent') AS INTEGER)
    `;

    if (usingMemory) {
        indexDb.exec("CREATE TEMP TABLE _env_msg (ROWID INTEGER PRIMARY KEY, date_sent INTEGER, deleted INTEGER)");

        try {
            const rows = envelopeDb.query("SELECT ROWID, date_sent, deleted FROM messages").all() as Array<{
                ROWID: number;
                date_sent: number;
                deleted: number;
            }>;
            const ins = indexDb.prepare("INSERT INTO _env_msg VALUES (?, ?, ?)");

            for (const r of rows) {
                ins.run(r.ROWID, r.date_sent, r.deleted ?? 0);
            }

            const result = indexDb.query(buildSql("_env_msg")).all() as Array<{ id: string }>;
            return result.map((r) => r.id);
        } finally {
            indexDb.exec("DROP TABLE _env_msg");
        }
    }

    attachReadonly(indexDb, "mailapp", envFilename);

    try {
        const result = indexDb.query(buildSql("mailapp.messages")).all() as Array<{ id: string }>;

        if (result.length > 0) {
            logger.debug(`[mail/prune] selected ${result.length} stale chunks in ${contentTable}`);
        }

        return result.map((r) => r.id);
    } finally {
        detachQuietly(indexDb, "mailapp");
    }
}

/**
 * Build raw SQL filter fragments for date range / mailbox / receiver / account.
 * Returned as boolean Expressions to be combined with `eb.and(...)`.
 */
function buildMailFilterExpressions(opts: MailFilterOptions): Expression<SqlBool>[] {
    const filters: Expression<SqlBool>[] = [];

    if (opts.from) {
        const seconds = Math.floor(opts.from.getTime() / 1000);
        filters.push(sql<SqlBool>`m.date_sent >= ${seconds}`);
    }

    if (opts.to) {
        const seconds = Math.floor(opts.to.getTime() / 1000);
        filters.push(sql<SqlBool>`m.date_sent <= ${seconds}`);
    }

    if (opts.mailboxRowids !== undefined) {
        if (opts.mailboxRowids.length === 0) {
            filters.push(sql<SqlBool>`1 = 0`);
        } else {
            filters.push(sql<SqlBool>`m.mailbox IN (${sql.join(opts.mailboxRowids)})`);
        }
    } else {
        if (opts.mailbox) {
            const pattern = `%${escapeLike(opts.mailbox)}%`;
            filters.push(sql<SqlBool>`mb.url LIKE ${pattern} ESCAPE '\\'`);
        }

        if (opts.account) {
            const pattern = `%${escapeLike(opts.account)}%`;
            filters.push(sql<SqlBool>`mb.url LIKE ${pattern} ESCAPE '\\'`);
        }
    }

    if (opts.receiver) {
        const pattern = `%${escapeLike(opts.receiver)}%`;
        filters.push(sql<SqlBool>`m.ROWID IN (
            SELECT r.message FROM recipients r
            JOIN addresses a ON r.address = a.ROWID
            WHERE a.address LIKE ${pattern} ESCAPE '\\'
        )`);
    }

    if (opts.sender) {
        const pattern = `%${escapeLike(opts.sender)}%`;
        filters.push(sql<SqlBool>`(a.address LIKE ${pattern} ESCAPE '\\' OR a.comment LIKE ${pattern} ESCAPE '\\')`);
    }

    if (opts.unread) {
        filters.push(sql<SqlBool>`m.read = 0`);
    } else if (opts.read) {
        filters.push(sql<SqlBool>`m.read != 0`);
    }

    if (opts.flagged) {
        filters.push(sql<SqlBool>`m.flagged != 0`);
    }

    if (opts.hasAttachment) {
        filters.push(sql<SqlBool>`EXISTS (SELECT 1 FROM attachments att_f WHERE att_f.message = m.ROWID)`);
    }

    if (opts.minRowid !== undefined) {
        filters.push(sql<SqlBool>`m.ROWID > ${opts.minRowid}`);
    }

    return filters;
}

const MESSAGE_SELECT_COLUMNS = [
    sql<number>`m.ROWID`.as("rowid"),
    "s.subject",
    sql<string | null>`a.address`.as("senderAddress"),
    sql<string | null>`a.comment`.as("senderName"),
    sql<number>`m.date_sent`.as("dateSent"),
    sql<number>`m.date_received`.as("dateReceived"),
    sql<string>`mb.url`.as("mailboxUrl"),
    "m.read",
    "m.flagged",
    "m.deleted",
    "m.size",
] as const;

export class MailDatabase extends MacDatabase {
    protected readonly dbPath = ENVELOPE_INDEX_PATH;
    protected readonly dbLabel = "Mail database";
    protected readonly fullDiskAccess = {
        reason: "search your mail",
        feature: "mail",
    } as const;
    protected readonly notFoundMessage = "Make sure Mail.app is configured and has downloaded messages.";

    private k() {
        return this.getKysely<MailDB>();
    }

    /**
     * Return chunk IDs whose backing envelope row has changed since indexing
     * (hard-deleted, soft-deleted, or date_sent mismatch). Wraps the
     * exported `selectStaleMailChunkIds` helper. See its docstring for the
     * rationale on why ROWIDs aren't ever recycled.
     */
    async selectStaleChunkIds(indexDb: Database, tableName: string): Promise<string[]> {
        return selectStaleMailChunkIds(indexDb, this.getDb(), tableName);
    }

    /** New mails that could need the owner (mail/incoming.ts). */
    incomingMails(ask: IncomingAsk): IncomingPage {
        return readIncomingMails(this.getDb(), ask);
    }

    /** Mails that he sent and that can be a promise or a question of his (mail/sent.ts). */
    sentMails(ask: SentAsk): SentPage {
        return readSentMails(this.getDb(), ask);
    }

    /** Whether somebody that the mail was for wrote in its thread after it. */
    replyTo(own: readonly string[], messageId: string): MailReply {
        return mailReply(this.getDb(), own, messageId);
    }

    /** The addresses he sends as, by his sent mailboxes (mail/waiting.ts). */
    sentFrom(): string[] {
        return sentFrom(this.getDb());
    }

    /** Mails of people that wait for the owner's answer (mail/waiting.ts). */
    waitingMails(ask: WaitingAsk): WaitingPage {
        return readWaitingMails(this.getDb(), ask);
    }

    /** Whether the owner answered the mail with this Message-ID. */
    answerTo(own: readonly string[], messageId: string): MailAnswer {
        return mailAnswer(this.getDb(), own, messageId);
    }

    /**
     * Compute MIN/MAX `date_sent` (unix seconds) over chunks of an external
     * indexer table by reading their `metadata_json` bag. Used by the indexer
     * to record date-range coverage for stderr "out-of-coverage" warnings.
     * Returns `{minTs: null, maxTs: null}` if the table is empty.
     */
    static getMailChunkDateRange(indexDb: Database, tableName: string): { minTs: number | null; maxTs: number | null } {
        const contentTable = `${tableName}_content`;
        const row = indexDb
            .query(
                `SELECT
                    MIN(CAST(json_extract(metadata_json, '$.dateSent') AS INTEGER)) AS minTs,
                    MAX(CAST(json_extract(metadata_json, '$.dateSent') AS INTEGER)) AS maxTs
                 FROM ${contentTable}
                 WHERE metadata_json IS NOT NULL`
            )
            .get() as { minTs: number | null; maxTs: number | null } | null;

        return row ?? { minTs: null, maxTs: null };
    }

    /**
     * Resolve `mailbox` / `account` substring filters to a concrete rowid set
     * via JS URL-decoding (handles non-ASCII names like "Doručená pošta").
     * Returns the same opts shape with `mailboxRowids` populated when
     * applicable. Idempotent: re-resolving an already-resolved opts is a
     * no-op.
     */
    async resolveMailboxFilter<T extends MailFilterOptions>(opts: T): Promise<T> {
        if (opts.mailboxRowids !== undefined) {
            return opts;
        }

        // Mailbox URLs carry the account UUID, never its address, so an email
        // needle has to go through the accounts table first.
        const account = opts.account?.includes("@") ? await this.accountUuidForEmail(opts.account) : opts.account;
        const rowids = resolveMailboxRowids(this.getDb(), opts.mailbox, account);
        return rowids === undefined ? opts : { ...opts, mailboxRowids: rowids };
    }

    /** Falls back to the needle itself when no account carries that address, so the filter still matches nothing. */
    private async accountUuidForEmail(email: string): Promise<string> {
        const wanted = email.trim().toLowerCase();
        const accounts = await this.listAccounts();
        return accounts.find((a) => a.email.toLowerCase() === wanted)?.uuid ?? wanted;
    }

    async searchMessages(opts: SearchOptions): Promise<MailMessageRow[]> {
        const tokens = opts.query.split(/\s+/).filter((t) => t.length > 0);

        if (tokens.length === 0) {
            return [];
        }

        const ordered = buildOrderedLikePattern(tokens);
        const escapedTokens = tokens.map((t) => `%${escapeLike(t)}%`);
        const filterExpressions = buildMailFilterExpressions(await this.resolveMailboxFilter(opts));

        logger.debug(`Running search query (wildcard) with ${tokens.length} token(s): ${tokens.join(", ")}`);

        const rows = await this.k()
            .selectFrom("messages as m")
            .innerJoin("subjects as s", "s.ROWID", "m.subject")
            .leftJoin("addresses as a", "a.ROWID", "m.sender")
            .innerJoin("mailboxes as mb", "mb.ROWID", "m.mailbox")
            .leftJoin("attachments as att", "att.message", "m.ROWID")
            .select(MESSAGE_SELECT_COLUMNS as never)
            .distinct()
            .where("m.deleted", "=", 0)
            .where((eb) =>
                eb.or([
                    sql<SqlBool>`s.subject LIKE ${ordered} ESCAPE '\\'`,
                    sql<SqlBool>`a.address LIKE ${ordered} ESCAPE '\\'`,
                    sql<SqlBool>`a.comment LIKE ${ordered} ESCAPE '\\'`,
                    sql<SqlBool>`att.name LIKE ${ordered} ESCAPE '\\'`,
                    eb.and(
                        escapedTokens.map(
                            (pattern) => sql<SqlBool>`(
                                s.subject LIKE ${pattern} ESCAPE '\\'
                                OR a.address LIKE ${pattern} ESCAPE '\\'
                                OR a.comment LIKE ${pattern} ESCAPE '\\'
                                OR att.name LIKE ${pattern} ESCAPE '\\'
                            )`
                        )
                    ),
                ])
            )
            .where((eb) => eb.and(filterExpressions))
            .orderBy("m.date_sent", "desc")
            .execute();

        return rows as unknown as MailMessageRow[];
    }

    async getMessagesByRowids(rowids: number[], opts?: MailFilterOptions): Promise<MailMessageRow[]> {
        if (rowids.length === 0) {
            return [];
        }

        const results: MailMessageRow[] = [];
        const filterExpressions = opts ? buildMailFilterExpressions(await this.resolveMailboxFilter(opts)) : [];

        for (let offset = 0; offset < rowids.length; offset += SQL_BIND_BATCH) {
            const batch = rowids.slice(offset, offset + SQL_BIND_BATCH);

            const rows = await this.k()
                .selectFrom("messages as m")
                .innerJoin("subjects as s", "s.ROWID", "m.subject")
                .leftJoin("addresses as a", "a.ROWID", "m.sender")
                .innerJoin("mailboxes as mb", "mb.ROWID", "m.mailbox")
                .select(MESSAGE_SELECT_COLUMNS as never)
                .distinct()
                .where("m.deleted", "=", 0)
                .where("m.ROWID", "in", batch)
                .where((eb) => eb.and(filterExpressions))
                .orderBy("m.date_sent", "desc")
                .execute();

            results.push(...(rows as unknown as MailMessageRow[]));
        }

        return results;
    }

    async listMessages(
        mailbox: string,
        limit: number,
        opts: MailFilterOptions & { offset?: number } = {}
    ): Promise<MailMessageRow[]> {
        const resolved = await this.resolveMailboxFilter({ ...opts, mailbox: opts.mailbox ?? mailbox });

        if (resolved.mailboxRowids !== undefined && resolved.mailboxRowids.length === 0) {
            return [];
        }

        const filterExpressions = buildMailFilterExpressions(resolved);
        const rows = await this.k()
            .selectFrom("messages as m")
            .innerJoin("subjects as s", "s.ROWID", "m.subject")
            .leftJoin("addresses as a", "a.ROWID", "m.sender")
            .innerJoin("mailboxes as mb", "mb.ROWID", "m.mailbox")
            .select(MESSAGE_SELECT_COLUMNS as never)
            .distinct()
            .where("m.deleted", "=", 0)
            .where((eb) => (filterExpressions.length > 0 ? eb.and(filterExpressions) : eb.and([sql<SqlBool>`1 = 1`])))
            .orderBy("m.date_sent", "desc")
            .offset(opts.offset ?? 0)
            .limit(limit)
            .execute();

        return rows as unknown as MailMessageRow[];
    }

    async getAttachments(messageRowids: number[]): Promise<Map<number, MailAttachment[]>> {
        if (messageRowids.length === 0) {
            return new Map();
        }

        const rows = await this.k()
            .selectFrom("attachments")
            .select(["message", "name", "attachment_id as attachmentId", "ROWID"])
            .where("message", "in", messageRowids)
            .orderBy("message")
            .orderBy("ROWID")
            .execute();

        const map = new Map<number, MailAttachment[]>();

        for (const row of rows) {
            const list = map.get(row.message) ?? [];
            list.push({ name: row.name ?? "", attachmentId: row.attachmentId ?? "" });
            map.set(row.message, list);
        }

        return map;
    }

    async getRecipients(messageRowids: number[]): Promise<Map<number, MailRecipient[]>> {
        if (messageRowids.length === 0) {
            return new Map();
        }

        const rows = await this.k()
            .selectFrom("recipients as r")
            .innerJoin("addresses as a", "a.ROWID", "r.address")
            .select([
                sql<number>`r.message`.as("message"),
                sql<string>`a.address`.as("address"),
                sql<string | null>`a.comment`.as("name"),
                sql<number>`r.type`.as("type"),
            ])
            .where("r.message", "in", messageRowids)
            .orderBy("r.message")
            .orderBy("r.type")
            .orderBy("r.position")
            .execute();

        const map = new Map<number, MailRecipient[]>();

        for (const row of rows) {
            const list = map.get(row.message) ?? [];
            list.push({
                address: row.address,
                name: row.name ?? "",
                type: row.type === 0 ? "to" : "cc",
            });
            map.set(row.message, list);
        }

        return map;
    }

    async listReceivers(): Promise<ReceiverInfo[]> {
        // The Envelope Index never garbage-collects recipients/addresses rows
        // after message deletion, so without the messages join this counts
        // ghosts (~93% of recipients rows can be orphans).
        const rows = await this.k()
            .selectFrom("recipients as r")
            .innerJoin("addresses as a", "a.ROWID", "r.address")
            .innerJoin("messages as m", "m.ROWID", "r.message")
            .select([
                sql<string>`a.address`.as("address"),
                sql<string | null>`a.comment`.as("name"),
                sql<number>`COUNT(DISTINCT r.message)`.as("messageCount"),
            ])
            .where("r.type", "=", 0)
            .groupBy("a.address")
            .groupBy("a.comment")
            .having(sql`COUNT(DISTINCT r.message)`, ">", 10)
            .orderBy("messageCount", "desc")
            .limit(50)
            .execute();

        return rows.map((r) => ({
            address: r.address,
            name: r.name ?? "",
            messageCount: r.messageCount,
        }));
    }

    async listMailboxes(): Promise<Array<{ url: string; totalCount: number; unreadCount: number }>> {
        const rows = await this.k()
            .selectFrom("mailboxes")
            .select(["url", sql<number>`total_count`.as("totalCount"), sql<number>`unread_count`.as("unreadCount")])
            .where("total_count", ">", 0)
            .orderBy("total_count", "desc")
            .execute();

        return rows;
    }

    async getMessageById(rowid: number): Promise<MailMessageRow | null> {
        const row = await this.k()
            .selectFrom("messages as m")
            .innerJoin("subjects as s", "s.ROWID", "m.subject")
            .leftJoin("addresses as a", "a.ROWID", "m.sender")
            .innerJoin("mailboxes as mb", "mb.ROWID", "m.mailbox")
            .select(MESSAGE_SELECT_COLUMNS as never)
            .distinct()
            .where("m.ROWID", "=", rowid)
            .executeTakeFirst();

        return (row as unknown as MailMessageRow | undefined) ?? null;
    }

    async getMessageCount(): Promise<number> {
        const row = await this.k()
            .selectFrom("messages")
            .select(sql<number>`COUNT(*)`.as("cnt"))
            .where("deleted", "=", 0)
            .executeTakeFirstOrThrow();

        return row.cnt;
    }

    async listAccounts(): Promise<AccountInfo[]> {
        const mailboxes = await this.k()
            .selectFrom("mailboxes")
            .select(["url", sql<number>`total_count`.as("totalCount")])
            .where("total_count", ">", 0)
            .execute();

        const accounts = new Map<string, { protocol: string; mailboxCount: number; messageCount: number }>();

        for (const mb of mailboxes) {
            const match = mb.url.match(/^(\w+):\/\/([^/]+)\//);

            if (!match) {
                continue;
            }

            const protocol = match[1];
            const uuid = match[2];
            const existing = accounts.get(uuid) ?? { protocol, mailboxCount: 0, messageCount: 0 };
            existing.mailboxCount++;
            existing.messageCount += mb.totalCount;
            accounts.set(uuid, existing);
        }

        const accountUuidExpr = sql<string>`SUBSTR(mb.url, INSTR(mb.url, '://') + 3,
            INSTR(SUBSTR(mb.url, INSTR(mb.url, '://') + 3), '/') - 1)`;

        const sentSenders = await this.k()
            .selectFrom("messages as m")
            .innerJoin("mailboxes as mb", "mb.ROWID", "m.mailbox")
            .leftJoin("addresses as a", "a.ROWID", "m.sender")
            .select([
                accountUuidExpr.as("accountUuid"),
                sql<string>`a.address`.as("address"),
                sql<number>`COUNT(*)`.as("cnt"),
            ])
            .where("m.deleted", "=", 0)
            .where((eb) =>
                eb.or([
                    sql<boolean>`mb.url LIKE '%/Sent%'`,
                    sql<boolean>`mb.url LIKE '%Sent%20Items%'`,
                    sql<boolean>`mb.url LIKE '%Sent%20Messages%'`,
                    sql<boolean>`mb.url LIKE '%Outbox%'`,
                    sql<boolean>`mb.url LIKE '%Drafts%'`,
                ])
            )
            .groupBy("accountUuid")
            .groupBy("a.address")
            .orderBy("accountUuid")
            .orderBy("cnt", "desc")
            .execute();

        const inboxRecipients = await this.k()
            .selectFrom("messages as m")
            .innerJoin("mailboxes as mb", "mb.ROWID", "m.mailbox")
            .innerJoin("recipients as r", "r.message", "m.ROWID")
            .innerJoin("addresses as a", "a.ROWID", "r.address")
            .select([
                accountUuidExpr.as("accountUuid"),
                sql<string>`a.address`.as("address"),
                sql<number>`COUNT(*)`.as("cnt"),
            ])
            .where("m.deleted", "=", 0)
            .where("r.type", "=", 0)
            .where(sql<boolean>`mb.url NOT LIKE '%/Sent%'`)
            .where(sql<boolean>`mb.url NOT LIKE '%Sent%20Items%'`)
            .where(sql<boolean>`mb.url NOT LIKE '%Sent%20Messages%'`)
            .where(sql<boolean>`mb.url NOT LIKE '%Outbox%'`)
            .where(sql<boolean>`mb.url NOT LIKE '%Drafts%'`)
            .groupBy("accountUuid")
            .groupBy("a.address")
            .orderBy("accountUuid")
            .orderBy("cnt", "desc")
            .execute();

        const emailByAccount = new Map<string, string>();

        for (const row of sentSenders) {
            if (!emailByAccount.has(row.accountUuid)) {
                emailByAccount.set(row.accountUuid, row.address);
            }
        }

        for (const row of inboxRecipients) {
            if (!emailByAccount.has(row.accountUuid)) {
                emailByAccount.set(row.accountUuid, row.address);
            }
        }

        const result: AccountInfo[] = [];

        for (const [uuid, info] of accounts) {
            result.push({
                uuid,
                protocol: info.protocol,
                email: emailByAccount.get(uuid) ?? "unknown",
                mailboxCount: info.mailboxCount,
                messageCount: info.messageCount,
            });
        }

        return result.sort((a, b) => b.messageCount - a.messageCount);
    }
}
