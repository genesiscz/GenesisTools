/**
 * The mails that the owner sent, read from Mail's own index: what he wrote that can be a promise of his, or a question
 * whose answer he waits for. Fixed rules leave out what is neither, and each rule is counted. Subjects and addresses
 * only: the text of a mail is not opened here.
 */
import type { Database } from "bun:sqlite";
import { mailGist } from "./incoming";
import { type Clause, mailboxesOf, mailboxOf, marks, realMail, wroteTo } from "./waiting";

export interface Recipient {
    name: string | null;
    address: string;
}

export interface SentMail {
    rowid: number;
    /** The Message-ID. */
    messageId: string;
    subject: string;
    /** The subject says that he passed the mail on. */
    forward: boolean;
    /** His own name as the mail carries it. */
    sender: { name: string | null; address: string };
    /** Everybody but him, To before Cc. Never empty. */
    to: Recipient[];
    /** The account of the mailbox that holds it, as Mail names it (an id, not an address). */
    account: string;
    /** Unix seconds. */
    sentAt: number;
    /** The Message-IDs of all his mails of this thread up to this one, the oldest first. */
    thread: string[];
    /** The first of his mails since somebody else last wrote in the thread, so more mails of his are one wait. */
    waitId: string;
    /** How often he wrote to the first of `to`. */
    written: number;
}

export type SentSkip = "sent-to-self" | "sent-automatic" | "sent-to-many" | "sent-answered";

export interface SentAsk {
    /** Every address of the owner, lower case. */
    own: readonly string[];
    /** The accounts that he named, by the id that Mail gives them. */
    accounts: ReadonlySet<string>;
    /** Read mails that Mail stored after this row. null: from the first one. */
    after: number | null;
    /** Not past this row. */
    until?: number;
    /** Not sent before this. */
    since: Date;
    limit: number;
}

export interface SentPage {
    mails: SentMail[];
    skipped: Partial<Record<SentSkip, number>>;
    /** The last row that was looked at; null when there was none. */
    end: number | null;
    more: boolean;
}

/** More people than this got an announcement, not a question to one of them. */
const MANY = 10;
const ROWS = 500;
/** What a mail program writes by itself, in the languages that a server answers in. */
const AUTOMATIC =
    /^\s*(?:(?:re|aw|odp):\s*)?(?:automatic reply|auto-?reply|out of office|automatická odpověď|mimo kancelář|abwesenheitsnotiz|automatische antwort)|^\s*(?:accepted|declined|tentative|přijato|odmítnuto):/i;
const FORWARD = /^\s*(?:fwd?|wg|přeposláno|přeposlat):/i;
/** Where a mail program puts the mail that is passed on. */
const PASSED_ON =
    /^(?:\s*>?\s*Begin forwarded message:|-{3,} ?(?:Forwarded message|Original Message|Přeposlaná zpráva|Původní zpráva).*|(?:Od|From): .{3,150}|_{10,})\s*$/m;

/** The words that he put above a mail that he passed on; "" when he wrote none. */
export function forwardWords(body: string): string {
    const passed = PASSED_ON.exec(body);
    return mailGist(passed === null ? body : body.slice(0, passed.index));
}

const isAutomatic = (prefix: string | null, subject: string | null) =>
    AUTOMATIC.test(`${prefix ?? ""}${subject ?? ""}`);

interface Row {
    rowid: number;
    global: number;
    conversation: number;
    prefix: string | null;
    subject: string | null;
    name: string | null;
    address: string;
    url: string;
    sentAt: number;
    header: string | null;
    mailing: number;
}

interface ThreadMail {
    address: string;
    prefix: string | null;
    subject: string | null;
    sentAt: number;
    header: string | null;
    mailing: number;
}

const LISTED = "COALESCE(m.list_id_hash, 0) <> 0 OR COALESCE(m.unsubscribe_type, 0) <> 0";

function threadOf(db: Database, real: Clause, conversation: number): ThreadMail[] {
    return db
        .query<ThreadMail, number[]>(
            `SELECT LOWER(a.address) AS address, m.subject_prefix AS prefix, s.subject AS subject,
                    m.date_sent AS sentAt, g.message_id_header AS header, ${LISTED} AS mailing
             FROM messages m JOIN addresses a ON a.ROWID = m.sender
             LEFT JOIN subjects s ON s.ROWID = m.subject
             LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id
             WHERE m.conversation_id = ? AND m.deleted = 0 AND ${real.sql}
             ORDER BY m.date_sent, m.ROWID`
        )
        .all(conversation, ...real.params);
}

/** Who the mail is for, To before Cc before a blind copy. */
function recipientsOf(db: Database, rowid: number): Recipient[] {
    return db
        .query<{ address: string; name: string | null }, [number]>(
            `SELECT LOWER(t.address) AS address, t.comment AS name FROM recipients r
             JOIN addresses t ON t.ROWID = r.address WHERE r.message = ?
             GROUP BY LOWER(t.address) ORDER BY MIN(r.type), MIN(r.ROWID)`
        )
        .all(rowid)
        .map(({ address, name }) => ({ address, name: name?.trim() || null }));
}

export function readSentMails(db: Database, ask: SentAsk): SentPage {
    const { own, accounts, limit } = ask;
    const page: SentPage = { mails: [], skipped: {}, end: null, more: false };
    const boxes = mailboxesOf(db);
    const named = db
        .query<{ id: number; url: string }, []>("SELECT ROWID AS id, url FROM mailboxes")
        .all()
        .filter(({ id, url }) => boxes.sent.includes(id) && accounts.has(mailboxOf(url).account))
        .map(({ id }) => id);

    if (own.length === 0 || named.length === 0) {
        return page;
    }

    const real = realMail(boxes.unsent);
    const rows = db.query<Row, (string | number)[]>(
        `SELECT m.ROWID AS rowid, m.global_message_id AS global, m.conversation_id AS conversation,
                m.subject_prefix AS prefix, s.subject AS subject, a.comment AS name, LOWER(a.address) AS address,
                mb.url AS url, m.date_sent AS sentAt, g.message_id_header AS header, ${LISTED} AS mailing
         FROM messages m
         JOIN addresses a ON a.ROWID = m.sender
         JOIN mailboxes mb ON mb.ROWID = m.mailbox
         LEFT JOIN subjects s ON s.ROWID = m.subject
         LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id
         WHERE m.ROWID > ? AND m.ROWID <= ? AND m.date_sent >= ? AND m.deleted = 0
           AND m.mailbox IN (${marks(named)}) AND ${real.sql} AND LOWER(a.address) IN (${marks(own)})
         ORDER BY m.ROWID LIMIT ${ROWS}`
    );
    const since = Math.floor(ask.since.getTime() / 1000);
    const his = new Set(own);
    const seen = new Set<number>();
    const skip = (why: SentSkip) => {
        page.skipped[why] = (page.skipped[why] ?? 0) + 1;
    };

    for (let after = ask.after ?? 0; ; ) {
        const until = ask.until ?? Number.MAX_SAFE_INTEGER;
        const batch = rows.all(after, until, since, ...named, ...real.params, ...own);

        for (const row of batch) {
            if (page.mails.length === limit) {
                return { ...page, more: true };
            }

            page.end = row.rowid;
            after = row.rowid;

            // Two mailboxes can show one mail.
            if (row.header === null || seen.has(row.global)) {
                continue;
            }

            seen.add(row.global);
            const all = recipientsOf(db, row.rowid);
            const to = all.filter(({ address }) => !his.has(address));

            if (to.length === 0) {
                skip("sent-to-self");
                continue;
            }

            if (isAutomatic(row.prefix, row.subject)) {
                skip("sent-automatic");
                continue;
            }

            const thread = threadOf(db, real, row.conversation);

            if (row.mailing !== 0 || to.length > MANY || thread.some((mail) => mail.mailing !== 0)) {
                skip("sent-to-many");
                continue;
            }

            const others = thread.filter((mail) => !his.has(mail.address) && !isAutomatic(mail.prefix, mail.subject));

            if (others.some((mail) => mail.sentAt > row.sentAt)) {
                skip("sent-answered");
                continue;
            }

            const heard = Math.max(0, ...others.map((mail) => mail.sentAt));
            const mine = thread.filter((mail) => his.has(mail.address) && mail.sentAt <= row.sentAt);
            const ids = (mails: ThreadMail[]) => mails.flatMap(({ header }) => (header === null ? [] : [header]));
            const { account } = mailboxOf(row.url);
            page.mails.push({
                rowid: row.rowid,
                messageId: row.header,
                subject: row.subject?.trim() ?? "",
                forward: FORWARD.test(`${row.prefix ?? ""}${row.subject ?? ""}`),
                sender: { name: row.name?.trim() || null, address: row.address },
                to,
                account,
                sentAt: row.sentAt,
                thread: [...new Set(ids(mine))],
                waitId: ids(mine.filter((mail) => mail.sentAt >= heard))[0] ?? row.header,
                written: wroteTo(db, own, real, to[0].address),
            });
        }

        if (batch.length < ROWS) {
            return page;
        }
    }
}

/**
 * replied: somebody that the mail was for wrote in its thread after it. gone: Mail holds the mail no more, which proves
 * nothing.
 */
export type MailReply = { state: "replied"; at: number } | { state: "waiting" | "gone" };

/** messageId: with or without its angle brackets. */
export function mailReply(db: Database, own: readonly string[], messageId: string): MailReply {
    const bare = messageId.replace(/^<|>$/g, "");
    const mail = db
        .query<{ rowid: number; conversation: number; sentAt: number }, [string, string]>(
            `SELECT m.ROWID AS rowid, m.conversation_id AS conversation, m.date_sent AS sentAt
             FROM message_global_data g
             JOIN messages m ON m.global_message_id = g.ROWID
             WHERE g.message_id_header IN (?, ?) AND m.deleted = 0 LIMIT 1`
        )
        .get(bare, `<${bare}>`);

    if (mail === null) {
        return { state: "gone" };
    }

    const his = new Set(own);
    const asked = new Set(
        recipientsOf(db, mail.rowid)
            .map(({ address }) => address)
            .filter((address) => !his.has(address))
    );
    const reply = threadOf(db, realMail(mailboxesOf(db).unsent), mail.conversation).find(
        ({ address, sentAt, prefix, subject }) =>
            sentAt > mail.sentAt &&
            !his.has(address) &&
            (asked.size === 0 || asked.has(address)) &&
            !isAutomatic(prefix, subject)
    );
    return reply === undefined ? { state: "waiting" } : { state: "replied", at: reply.sentAt };
}
