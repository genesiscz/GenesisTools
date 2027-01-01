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
    /** Senders whose mails make no wait: addresses and domains, lower case. */
    never: readonly string[];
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

/** Mails that one query of a long walk takes. */
const BATCH = 500;

/** A sender that the owner left out, by its address or by its domain. Both sides are lower case. */
export function leftOut(address: string, never: readonly string[]): boolean {
    const [, domain = ""] = address.split("@");
    return never.some((one) => (one.includes("@") ? one === address : domain === one || domain.endsWith(`.${one}`)));
}

/** `messages.flags`: bits 1, 2 and 16 are the columns read, deleted and flagged; these two have no column. */
export const ANSWERED = 4;
export const DRAFT = 64;
/** A server names its mailboxes in the language of the account; these are English and Czech. */
export const UNSENT = /(?:^|\/)(?:drafts|outbox|koncepty|pošta k odeslání)/i;
/** A mailbox of sent mails, by a whole part of its name: English, Czech, Slovak and German. */
const SENT = /(?:^|\/)(?:sent(?: items| messages| mail)?|(?:odeslan|odoslan|gesendet)[^/]*)(?=\/|$)/i;
/** Junk, and what he threw away: it waits for nobody. */
export const THROWN_AWAY = /(?:^|\/)(?:junk|spam|bulk|trash|deleted|nevyžádan|odstraněn|koš)/i;

export const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");
const PEOPLE_ONLY = `COALESCE(m.list_id_hash, 0) = 0 AND COALESCE(m.unsubscribe_type, 0) = 0
    AND COALESCE(m.automated_conversation, 0) = 0`;

/**
 * The account id and the decoded name of a mailbox, with composed letters: a URL can hold "á" as two code points, which
 * no pattern above would match. A name that does not decode is taken as it stands.
 */
export function mailboxOf(url: string): { account: string; name: string } {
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

export interface Clause {
    sql: string;
    params: number[];
}

/**
 * A mail that was really sent: no draft, and not in a mailbox of unsent mails. Every query here that looks at
 * `messages` (as `m`) takes it, so a saved draft is never an answer, a correspondence or a sign of life of Mail.
 */
export function realMail(unsent: readonly number[]): Clause {
    return { sql: `(m.flags & ${DRAFT}) = 0 AND m.mailbox NOT IN (${marks(unsent)})`, params: [...unsent] };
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

/** The one rule for "he answered", for every mail of a thread. */
export function answersIn(db: Database, own: readonly string[], real: Clause, conversation: number): Answers {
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
    const statement = db.query<Row, (string | number)[]>(
        `SELECT m.ROWID AS rowid, m.conversation_id AS conversation, s.subject AS subject, a.comment AS name,
                    a.address AS address, mb.url AS url, m.date_sent AS sentAt, g.message_id_header AS header
             FROM messages m
             JOIN addresses a ON a.ROWID = m.sender
             JOIN mailboxes mb ON mb.ROWID = m.mailbox
             LEFT JOIN subjects s ON s.ROWID = m.subject
             LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id
             WHERE m.ROWID > ? AND m.ROWID <= ? AND m.date_received >= ? AND m.deleted = 0 AND ${PEOPLE_ONLY}
               AND (m.flags & ${ANSWERED}) = 0 AND ${real.sql}
               AND m.mailbox NOT IN (${marks(boxes.thrownAway)}) AND LOWER(a.address) NOT IN (${marks(own)})
               AND EXISTS (SELECT 1 FROM recipients r JOIN addresses t ON t.ROWID = r.address
                           WHERE r.message = m.ROWID AND r.type = 0 AND LOWER(t.address) IN (${marks(own)}))
             ORDER BY m.ROWID LIMIT ${BATCH}`
    );
    const candidates: Row[] = [];

    // A sender that is left out takes no place of the page, so the walk goes on until the page is full.
    for (let after = ask.after ?? 0; candidates.length <= ask.limit; ) {
        const batch = statement.all(
            after,
            end,
            Math.floor(ask.from.getTime() / 1000),
            ...real.params,
            ...boxes.thrownAway,
            ...own,
            ...own
        );
        candidates.push(...batch.filter(({ address }) => !leftOut(address.toLowerCase(), ask.never)));
        const last = batch.at(-1);

        if (batch.length < BATCH || last === undefined) {
            break;
        }

        after = last.rowid;
    }

    const looked = candidates.slice(0, ask.limit);
    const more = candidates.length > looked.length;
    const mails: WaitingMail[] = [];

    for (const row of looked) {
        const { wrote, upTo } = answersIn(db, own, real, row.conversation);

        if (upTo !== null && upTo >= row.sentAt) {
            continue;
        }

        const waitId = firstSince(db, own, real, row.conversation, upTo) ?? row.header;

        // More mails of one thread are one wait. Across pages, the key of the item holds that.
        if (waitId !== null && !mails.some((mail) => mail.waitId === waitId)) {
            const sender = { name: row.name?.trim() || null, address: row.address };
            const known = wrote !== null || upTo !== null || wroteTo(db, own, real, row.address) > 0;
            const { rowid, sentAt } = row;
            const { account } = mailboxOf(row.url);
            mails.push({ rowid, waitId, subject: row.subject?.trim() ?? "", sender, account, sentAt, known });
        }
    }

    return { mails, end: more ? (looked.at(-1)?.rowid ?? end) : end, more };
}

/** The Message-ID of the first mail of somebody else after the thread was last answered. */
export function firstSince(
    db: Database,
    own: readonly string[],
    real: Clause,
    conversation: number,
    since: number | null
): string | null {
    const row = db
        .query<{ header: string | null }, (string | number)[]>(
            `SELECT g.message_id_header AS header FROM messages m
             JOIN addresses a ON a.ROWID = m.sender
             JOIN message_global_data g ON g.ROWID = m.global_message_id
             WHERE m.conversation_id = ? AND m.deleted = 0 AND m.date_sent > ? AND g.message_id_header IS NOT NULL
               AND LOWER(a.address) NOT IN (${marks(own)}) AND ${real.sql}
             ORDER BY m.date_sent, m.ROWID LIMIT 1`
        )
        .get(conversation, since ?? 0, ...own, ...real.params);
    return row?.header ?? null;
}

/** How many mails he sent to this address. Who he never wrote to is a stranger. */
export function wroteTo(db: Database, own: readonly string[], real: Clause, address: string): number {
    const row = db
        .query<{ n: number }, (string | number)[]>(
            `SELECT COUNT(DISTINCT m.global_message_id) AS n FROM addresses t
             JOIN recipients r ON r.address = t.ROWID
             JOIN messages m ON m.ROWID = r.message
             JOIN addresses a ON a.ROWID = m.sender
             WHERE t.address = ? COLLATE NOCASE AND LOWER(a.address) IN (${marks(own)}) AND ${real.sql}`
        )
        .get(address, ...own, ...real.params);
    return row?.n ?? 0;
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
