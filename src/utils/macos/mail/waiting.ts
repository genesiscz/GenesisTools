/**
 * Mails of people that wait for the owner's answer, read from Mail's own index by fixed rules: a mail that names him in
 * To, that no list and no machine sent, in a thread where he wrote nothing after it. Subjects and addresses only; the
 * text of a mail is never opened.
 */
import type { Database } from "bun:sqlite";

export interface WaitingMail {
    rowid: number;
    /** The Message-ID of the first mail since his last answer in this thread, so more mails of one thread are one wait. */
    waitId: string;
    subject: string;
    sender: { name: string | null; address: string };
    /** The mailbox's account, as Mail names it (an id, not an address). */
    account: string;
    /** Unix seconds. */
    sentAt: number;
    /** He wrote in this thread, or to this person, before. */
    known: boolean;
}

export interface WaitingAsk {
    /** Every address of the owner, lower case. */
    own: readonly string[];
    /** Read mails that Mail stored after this row. null: from the first one. */
    after: number | null;
    /** Not older than this. */
    from: Date;
    /** A mail waits only when Mail went on to receive mail for this long after it. */
    waitSeconds: number;
    limit: number;
}

export interface WaitingPage {
    mails: WaitingMail[];
    /** The last row that was looked at; null when there was none. */
    end: number | null;
    more: boolean;
}

interface Row {
    rowid: number;
    conversation: number;
    subject: string | null;
    name: string | null;
    address: string;
    url: string;
    sentAt: number;
    header: string | null;
}

/** `messages.flags`: bits 1, 2 and 16 are the columns read, deleted and flagged; these two have no column. */
const ANSWERED = 4;
const DRAFT = 64;
/** A server names its mailboxes in the language of the account; these are English and Czech. */
const UNSENT = /(?:^|\/)(?:drafts|outbox|koncepty|pošta k odeslání)/i;
/** Junk, and what he threw away: it waits for nobody. */
const THROWN_AWAY = /(?:^|\/)(?:junk|spam|bulk|trash|deleted|nevyžádan|odstraněn|koš)/i;

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");
const PEOPLE_ONLY = `COALESCE(m.list_id_hash, 0) = 0 AND COALESCE(m.unsubscribe_type, 0) = 0
    AND COALESCE(m.automated_conversation, 0) = 0`;

/** The account id and the decoded name of a mailbox. A name that does not decode is taken as it stands. */
function mailboxOf(url: string): { account: string; name: string } {
    const [, account = "", path = ""] = /^\w+:\/\/([^/]*)\/(.*)$/.exec(url) ?? [];

    try {
        return { account, name: decodeURIComponent(path) };
    } catch {
        return { account, name: path };
    }
}

/**
 * The newest mail that Mail received is the clock, not the time of this Mac: while Mail is closed, an answer from the
 * phone is not here yet, so nothing may count as unanswered.
 */
function readTo(db: Database, { after, from, waitSeconds }: WaitingAsk): number | null {
    const fromSeconds = Math.floor(from.getTime() / 1000);
    const clock = db.query<{ at: number | null }, []>("SELECT MAX(date_received) AS at FROM messages").get()?.at ?? 0;
    const young = db
        .query<{ row: number | null }, [number, number]>(
            "SELECT MIN(ROWID) AS row FROM messages WHERE ROWID > ? AND date_received > ?"
        )
        .get(after ?? 0, clock - waitSeconds);
    const end = db
        .query<{ row: number | null }, [number, number, number]>(
            "SELECT MAX(ROWID) AS row FROM messages WHERE ROWID > ? AND ROWID < ? AND date_received >= ?"
        )
        .get(after ?? 0, young?.row ?? Number.MAX_SAFE_INTEGER, fromSeconds);
    return end?.row ?? null;
}

export function readWaitingMails(db: Database, ask: WaitingAsk): WaitingPage {
    const end = ask.own.length === 0 ? null : readTo(db, ask);

    if (end === null) {
        return { mails: [], end: null, more: false };
    }

    const own = [...ask.own];
    const rows = db
        .query<Row, (string | number)[]>(
            `SELECT m.ROWID AS rowid, m.conversation_id AS conversation, s.subject AS subject, a.comment AS name,
                    a.address AS address, mb.url AS url, m.date_sent AS sentAt, g.message_id_header AS header
             FROM messages m
             JOIN addresses a ON a.ROWID = m.sender
             JOIN mailboxes mb ON mb.ROWID = m.mailbox
             LEFT JOIN subjects s ON s.ROWID = m.subject
             LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id
             WHERE m.ROWID > ? AND m.ROWID <= ? AND m.date_received >= ? AND m.deleted = 0 AND ${PEOPLE_ONLY}
               AND (m.flags & ${ANSWERED | DRAFT}) = 0 AND LOWER(a.address) NOT IN (${marks(own)})
               AND EXISTS (SELECT 1 FROM recipients r JOIN addresses t ON t.ROWID = r.address
                           WHERE r.message = m.ROWID AND r.type = 0 AND LOWER(t.address) IN (${marks(own)}))
             ORDER BY m.ROWID`
        )
        .all(ask.after ?? 0, end, Math.floor(ask.from.getTime() / 1000), ...own, ...own);
    const mails: WaitingMail[] = [];

    for (const row of rows) {
        const { account, name } = mailboxOf(row.url);

        if (THROWN_AWAY.test(name) || UNSENT.test(name)) {
            continue;
        }

        const answered = lastOwnMail(db, own, row.conversation);

        if (answered !== null && answered >= row.sentAt) {
            continue;
        }

        if (mails.length === ask.limit) {
            return { mails, end: mails[mails.length - 1].rowid, more: true };
        }

        const waitId = firstSince(db, own, row.conversation, answered) ?? row.header;

        // More mails of one thread are one wait. Across pages, the key of the item holds that.
        if (waitId !== null && !mails.some((mail) => mail.waitId === waitId)) {
            const sender = { name: row.name?.trim() || null, address: row.address };
            const known = answered !== null || wroteTo(db, own, row.address);
            const { rowid, sentAt } = row;
            mails.push({ rowid, waitId, subject: row.subject?.trim() ?? "", sender, account, sentAt, known });
        }
    }

    return { mails, end, more: false };
}

/** When he last wrote in a thread (Unix seconds); null when he never did. A draft is no answer. */
function lastOwnMail(db: Database, own: readonly string[], conversation: number): number | null {
    const rows = db
        .query<{ at: number; url: string }, (string | number)[]>(
            `SELECT m.date_sent AS at, mb.url AS url FROM messages m
             JOIN addresses a ON a.ROWID = m.sender JOIN mailboxes mb ON mb.ROWID = m.mailbox
             WHERE m.conversation_id = ? AND m.deleted = 0 AND (m.flags & ${DRAFT}) = 0
               AND LOWER(a.address) IN (${marks(own)})
             ORDER BY m.date_sent DESC`
        )
        .all(conversation, ...own);
    return rows.find(({ url }) => !UNSENT.test(mailboxOf(url).name))?.at ?? null;
}

/** The Message-ID of the first mail of somebody else after his last one. */
function firstSince(db: Database, own: readonly string[], conversation: number, since: number | null): string | null {
    const row = db
        .query<{ header: string | null }, (string | number)[]>(
            `SELECT g.message_id_header AS header FROM messages m
             JOIN addresses a ON a.ROWID = m.sender
             JOIN message_global_data g ON g.ROWID = m.global_message_id
             WHERE m.conversation_id = ? AND m.deleted = 0 AND m.date_sent > ? AND g.message_id_header IS NOT NULL
               AND LOWER(a.address) NOT IN (${marks(own)})
             ORDER BY m.date_sent, m.ROWID LIMIT 1`
        )
        .get(conversation, since ?? 0, ...own);
    return row?.header ?? null;
}

/** Who he never wrote to is a stranger. */
function wroteTo(db: Database, own: readonly string[], address: string): boolean {
    const row = db
        .query<{ one: number }, string[]>(
            `SELECT 1 AS one FROM addresses t
             JOIN recipients r ON r.address = t.ROWID
             JOIN messages m ON m.ROWID = r.message
             JOIN addresses a ON a.ROWID = m.sender
             WHERE t.address = ? COLLATE NOCASE AND LOWER(a.address) IN (${marks(own)}) LIMIT 1`
        )
        .get(address, ...own);
    return row !== null;
}

/**
 * answered: he wrote in the thread after this mail, or a mail program of his marked it as answered (then without a time).
 * gone: Mail holds the mail no more, which proves nothing.
 */
export type MailAnswer = { state: "answered"; at: number | null } | { state: "waiting" | "gone" };

/** messageId: with or without its angle brackets. */
export function mailAnswer(db: Database, own: readonly string[], messageId: string): MailAnswer {
    const bare = messageId.replace(/^<|>$/g, "");
    const mail = db
        .query<{ conversation: number; sentAt: number; marked: number }, [string, string]>(
            `SELECT m.conversation_id AS conversation, m.date_sent AS sentAt, m.flags & ${ANSWERED} AS marked
             FROM message_global_data g
             JOIN messages m ON m.global_message_id = g.ROWID
             WHERE g.message_id_header IN (?, ?) AND m.deleted = 0 ORDER BY marked DESC LIMIT 1`
        )
        .get(bare, `<${bare}>`);

    if (mail === null) {
        return { state: "gone" };
    }

    const at = lastOwnMail(db, own, mail.conversation);

    if (at !== null && at >= mail.sentAt) {
        return { state: "answered", at };
    }

    return mail.marked > 0 ? { state: "answered", at: null } : { state: "waiting" };
}
