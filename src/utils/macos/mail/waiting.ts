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
    /** The ids this wait could be filed under before a mail with an earlier date arrived (`waitIds`). */
    formerly: string[];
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
    /** The accounts whose mails may be read, by the id that Mail gives them. null: every account, for a look. */
    accounts: ReadonlySet<string> | null;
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
/** A mailbox of sent mails, by a whole part of its name: English, Czech, Slovak and German. */
const SENT = /(?:^|\/)(?:sent(?: items| messages| mail)?|(?:odeslan|odoslan|gesendet)[^/]*)(?=\/|$)/i;
/** Junk, and what he threw away: it waits for nobody. */
const THROWN_AWAY = /(?:^|\/)(?:junk|spam|bulk|trash|deleted|nevyžádan|odstraněn|koš)/i;

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");
const PEOPLE_ONLY = `COALESCE(m.list_id_hash, 0) = 0 AND COALESCE(m.unsubscribe_type, 0) = 0
    AND COALESCE(m.automated_conversation, 0) = 0`;

/**
 * The account id and the decoded name of a mailbox, with composed letters: a URL can hold "á" as two code points, which
 * no pattern above would match. A name that does not decode is taken as it stands.
 */
function mailboxOf(url: string): { account: string; name: string } {
    const [, account = "", path = ""] = /^\w+:\/\/([^/]*)\/(.*)$/.exec(url) ?? [];

    try {
        return { account, name: decodeURIComponent(path).normalize("NFC") };
    } catch {
        return { account, name: path };
    }
}

/** The mailboxes that hold what was never sent, what was sent, and what he threw away. */
export function mailboxesOf(db: Database): { unsent: number[]; sent: number[]; thrownAway: number[] } {
    const rows = db.query<{ id: number; url: string }, []>("SELECT ROWID AS id, url FROM mailboxes").all();
    const named = (pattern: RegExp) => rows.filter(({ url }) => pattern.test(mailboxOf(url).name)).map(({ id }) => id);
    return { unsent: named(UNSENT), sent: named(SENT), thrownAway: named(THROWN_AWAY) };
}

interface Clause {
    sql: string;
    params: number[];
}

/**
 * A mail that was really sent: no draft, and not in a mailbox of unsent mails. Every query here that looks at
 * `messages` (as `m`) takes it, so a saved draft is never an answer, a correspondence or a sign of life of Mail.
 */
function realMail(unsent: readonly number[]): Clause {
    return { sql: `(m.flags & ${DRAFT}) = 0 AND m.mailbox NOT IN (${marks(unsent)})`, params: [...unsent] };
}

/** `real`, and only in the mailboxes of these accounts. null: every account. */
export function ofAccounts(db: Database, real: Clause, accounts: ReadonlySet<string> | null): Clause {
    if (accounts === null) {
        return real;
    }

    const ids = db
        .query<{ id: number; url: string }, []>("SELECT ROWID AS id, url FROM mailboxes")
        .all()
        .filter(({ url }) => accounts.has(mailboxOf(url).account))
        .map(({ id }) => id);
    return { sql: `${real.sql} AND m.mailbox IN (${marks(ids)})`, params: [...real.params, ...ids] };
}

/**
 * Every address that a sent mail of his mailboxes carries as its sender, lower case. An account can send as another
 * address than the one it is listed under (a shared mailbox), and such a mail is his too.
 */
export function sentFrom(db: Database): string[] {
    const { unsent, sent } = mailboxesOf(db);
    const real = realMail(unsent);
    return db
        .query<{ address: string }, number[]>(
            `SELECT DISTINCT LOWER(a.address) AS address FROM messages m JOIN addresses a ON a.ROWID = m.sender
             WHERE m.mailbox IN (${marks(sent)}) AND m.deleted = 0 AND ${real.sql}`
        )
        .all(...sent, ...real.params)
        .map(({ address }) => address);
}

interface Answers {
    /** When he last wrote in the thread (Unix seconds); null when he never did. */
    wrote: number | null;
    /**
     * Up to when the thread is answered: his last mail, or the newest mail that a mail program of his marked as
     * answered (the answer may be elsewhere, so the marker stands for it); null when nothing says so.
     */
    upTo: number | null;
}

/**
 * The one rule for "he answered", for every mail of a thread. It looks at every account on purpose and takes only times:
 * an answer that he sent from another account ends the wait too.
 */
function answersIn(db: Database, own: readonly string[], real: Clause, conversation: number): Answers {
    const his = `LOWER(a.address) IN (${marks(own)})`;
    const row = db
        .query<Answers, (string | number)[]>(
            `SELECT MAX(CASE WHEN ${his} THEN m.date_sent END) AS wrote,
                    MAX(CASE WHEN ${his} OR (m.flags & ${ANSWERED}) != 0 THEN m.date_sent END) AS upTo
             FROM messages m JOIN addresses a ON a.ROWID = m.sender
             WHERE m.conversation_id = ? AND m.deleted = 0 AND ${real.sql}`
        )
        .get(...own, ...own, conversation, ...real.params);
    return row ?? { wrote: null, upTo: null };
}

/**
 * The newest mail that Mail received is the clock, not the time of this Mac: while Mail is closed, an answer from the
 * phone is not here yet, so nothing may count as unanswered.
 */
function readTo(db: Database, real: Clause, { after, from, waitSeconds }: WaitingAsk): number | null {
    const fromSeconds = Math.floor(from.getTime() / 1000);
    const clock =
        db
            .query<{ at: number | null }, number[]>(
                `SELECT m.date_received AS at FROM messages m WHERE ${real.sql} ORDER BY m.date_received DESC LIMIT 1`
            )
            .get(...real.params)?.at ?? 0;
    const young = db
        .query<{ row: number | null }, number[]>(
            `SELECT MIN(m.ROWID) AS row FROM messages m WHERE m.ROWID > ? AND m.date_received > ? AND ${real.sql}`
        )
        .get(after ?? 0, clock - waitSeconds, ...real.params);
    const end = db
        .query<{ row: number | null }, number[]>(
            `SELECT MAX(m.ROWID) AS row FROM messages m
             WHERE m.ROWID > ? AND m.ROWID < ? AND m.date_received >= ? AND ${real.sql}`
        )
        .get(after ?? 0, young?.row ?? Number.MAX_SAFE_INTEGER, fromSeconds, ...real.params);
    return end?.row ?? null;
}

/**
 * One batch of at most `limit` candidates after the cursor. `end` is the last row that was looked at, so a page of
 * answered threads can hold fewer mails than `limit`, also none, and still say that there is more.
 */
export function readWaitingMails(db: Database, ask: WaitingAsk): WaitingPage {
    const boxes = mailboxesOf(db);
    const real = realMail(boxes.unsent);
    const end = ask.own.length === 0 ? null : readTo(db, real, ask);

    if (end === null) {
        return { mails: [], end: null, more: false };
    }

    const own = [...ask.own];
    const theirs = ofAccounts(db, real, ask.accounts);
    const batch = db
        .query<Row, (string | number)[]>(
            `SELECT m.ROWID AS rowid, m.conversation_id AS conversation, s.subject AS subject, a.comment AS name,
                    a.address AS address, mb.url AS url, m.date_sent AS sentAt, g.message_id_header AS header
             FROM messages m
             JOIN addresses a ON a.ROWID = m.sender
             JOIN mailboxes mb ON mb.ROWID = m.mailbox
             LEFT JOIN subjects s ON s.ROWID = m.subject
             LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id
             WHERE m.ROWID > ? AND m.ROWID <= ? AND m.date_received >= ? AND m.deleted = 0 AND ${PEOPLE_ONLY}
               AND (m.flags & ${ANSWERED}) = 0 AND ${theirs.sql}
               AND m.mailbox NOT IN (${marks(boxes.thrownAway)}) AND LOWER(a.address) NOT IN (${marks(own)})
               AND EXISTS (SELECT 1 FROM recipients r JOIN addresses t ON t.ROWID = r.address
                           WHERE r.message = m.ROWID AND r.type = 0 AND LOWER(t.address) IN (${marks(own)}))
             ORDER BY m.ROWID LIMIT ?`
        )
        .all(
            ask.after ?? 0,
            end,
            Math.floor(ask.from.getTime() / 1000),
            ...theirs.params,
            ...boxes.thrownAway,
            ...own,
            ...own,
            ask.limit + 1
        );
    const looked = batch.slice(0, ask.limit);
    const more = batch.length > looked.length;
    const mails: WaitingMail[] = [];

    for (const row of looked) {
        const { wrote, upTo } = answersIn(db, own, real, row.conversation);

        if (upTo !== null && upTo >= row.sentAt) {
            continue;
        }

        const wait = waitIds(db, own, theirs, row.conversation, upTo);
        const waitId = wait?.waitId ?? row.header;

        // More mails of one thread are one wait. Across pages, the key of the item holds that.
        if (waitId !== null && !mails.some((mail) => mail.waitId === waitId)) {
            const sender = { name: row.name?.trim() || null, address: row.address };
            const known = wrote !== null || upTo !== null || wroteTo(db, own, theirs, row.address);
            const { rowid, sentAt } = row;
            const { account } = mailboxOf(row.url);
            const formerly = wait?.formerly ?? [];
            mails.push({ rowid, waitId, formerly, subject: row.subject?.trim() ?? "", sender, account, sentAt, known });
        }
    }

    return { mails, end: more ? (looked.at(-1)?.rowid ?? end) : end, more };
}

/** More earlier ids than this are not carried; the ones that Mail stored first are kept. */
const FORMER_IDS = 20;

/**
 * waitId: the Message-ID of the first mail of somebody else after the thread was last answered. formerly: the ids of
 * such mails that Mail stored before that one. Each was the first until it arrived, so an item can be filed under it.
 * A deleted row counts there too, because a moved mail leaves one behind.
 */
function waitIds(
    db: Database,
    own: readonly string[],
    real: Clause,
    conversation: number,
    since: number | null
): { waitId: string; formerly: string[] } | null {
    const rows = db
        .query<{ rowid: number; header: string; deleted: number }, (string | number)[]>(
            `SELECT m.ROWID AS rowid, g.message_id_header AS header, m.deleted AS deleted FROM messages m
             JOIN addresses a ON a.ROWID = m.sender
             JOIN message_global_data g ON g.ROWID = m.global_message_id
             WHERE m.conversation_id = ? AND m.date_sent > ? AND g.message_id_header IS NOT NULL
               AND LOWER(a.address) NOT IN (${marks(own)}) AND ${real.sql}
             ORDER BY m.date_sent, m.ROWID`
        )
        .all(conversation, since ?? 0, ...own, ...real.params);
    const first = rows.find(({ deleted }) => deleted === 0);

    if (first === undefined) {
        return null;
    }

    const earlier = rows
        .filter(({ rowid, header }) => rowid < first.rowid && header !== first.header)
        .sort((a, b) => a.rowid - b.rowid);
    const formerly = [...new Set(earlier.map(({ header }) => header))].slice(0, FORMER_IDS);
    return { waitId: first.header, formerly };
}

/** Who he never sent a mail to is a stranger. */
function wroteTo(db: Database, own: readonly string[], real: Clause, address: string): boolean {
    const row = db
        .query<{ one: number }, (string | number)[]>(
            `SELECT 1 AS one FROM addresses t
             JOIN recipients r ON r.address = t.ROWID
             JOIN messages m ON m.ROWID = r.message
             JOIN addresses a ON a.ROWID = m.sender
             WHERE t.address = ? COLLATE NOCASE AND LOWER(a.address) IN (${marks(own)}) AND ${real.sql} LIMIT 1`
        )
        .get(address, ...own, ...real.params);
    return row !== null;
}

/**
 * answered: he wrote in the thread after this mail, or a mail program of his marked it or a later mail of the thread
 * as answered (then without a time).
 * gone: Mail holds the mail no more, which proves nothing.
 */
export type MailAnswer = { state: "answered"; at: number | null } | { state: "waiting" | "gone" };

/** messageId: with or without its angle brackets. */
export function mailAnswer(db: Database, own: readonly string[], messageId: string): MailAnswer {
    const bare = messageId.replace(/^<|>$/g, "");
    const mail = db
        .query<{ conversation: number; sentAt: number }, [string, string]>(
            `SELECT m.conversation_id AS conversation, m.date_sent AS sentAt
             FROM message_global_data g
             JOIN messages m ON m.global_message_id = g.ROWID
             WHERE g.message_id_header IN (?, ?) AND m.deleted = 0 LIMIT 1`
        )
        .get(bare, `<${bare}>`);

    if (mail === null) {
        return { state: "gone" };
    }

    const real = realMail(mailboxesOf(db).unsent);
    const { wrote, upTo } = answersIn(db, own, real, mail.conversation);

    if (wrote !== null && wrote >= mail.sentAt) {
        return { state: "answered", at: wrote };
    }

    return upTo !== null && upTo >= mail.sentAt ? { state: "answered", at: null } : { state: "waiting" };
}
