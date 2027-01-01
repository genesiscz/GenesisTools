/**
 * New mails that could need the owner, read from Mail's own index. Fixed rules leave out what no reader has to see (junk,
 * promotions, senders that he left out, the same notice again), and each rule is counted. What stays comes with the facts
 * that tell a mail for him from a mailing. Subjects and addresses only: the text of a mail is not opened here.
 */
import type { Database } from "bun:sqlite";
import {
    ANSWERED,
    answersIn,
    type Clause,
    firstSince,
    leftOut,
    mailboxesOf,
    mailboxOf,
    marks,
    realMail,
    THROWN_AWAY,
    wroteTo,
} from "./waiting";

export interface IncomingMail {
    rowid: number;
    /** The Message-ID. For a person it is the first one since his last answer, so more mails of a thread are one wait. */
    id: string;
    messageId: string;
    subject: string;
    sender: { name: string | null; address: string };
    /** The mailbox's account, as Mail names it (an id, not an address). */
    account: string;
    /** Unix seconds. */
    sentAt: number;
    /** person: no list and no machine sent it. */
    from: "person" | "mailing" | "machine";
    /** How the mail names him. none: it came through a list or as a blind copy. */
    names: "to" | "copy" | "none";
    /** He marked it with a flag in Mail. */
    flagged: boolean;
    /** How often he wrote to this address. */
    written: number;
    /** Mails of this address in the last 90 days (`RECENT_DAYS`). */
    recent: number;
    /** So many finds of this address he threw away. */
    dropped: number;
    /** The subjects of its finds that still stand, the newest first: this mail can be about the same thing. */
    standing: string[];
}

/** What he did with an earlier find: nothing yet, he took it, it is done, or he threw it away. */
export type FindOutcome = "waits" | "open" | "done" | "dropped";

export type MailSkip =
    | "thrown-away"
    | "answered-already"
    | "promotion"
    | "left-out-sender"
    | "same-again"
    | "dropped-before"
    | "scope-not-named";

export interface IncomingAsk {
    /** Every address of the owner, lower case. */
    own: readonly string[];
    /** The accounts that he named, by the id that Mail gives them. Of every other one only the first mail comes, for its name. */
    accounts: ReadonlySet<string>;
    /** Addresses ("news@example.org") and domains ("example.org") that no reader sees. */
    never: readonly string[];
    /** What he did with earlier finds, by `IncomingMail.id`. */
    outcomes: ReadonlyMap<string, FindOutcome>;
    /** Read mails that Mail stored after this row. null: from the first one. */
    after: number | null;
    /** Not past this row, when another read of the same page ends there. */
    until?: number;
    /** Not older than this. */
    since: Date;
    limit: number;
}

export interface IncomingPage {
    mails: IncomingMail[];
    skipped: Partial<Record<MailSkip, number>>;
    /** The last row that was looked at; null when there was none. */
    end: number | null;
    more: boolean;
}

interface Row {
    rowid: number;
    global: number;
    conversation: number;
    sender: number;
    subject: string | null;
    name: string | null;
    address: string;
    url: string;
    sentAt: number;
    receivedAt: number;
    flags: number;
    flagged: number;
    mailing: number;
    machine: number;
    header: string | null;
    category: number | null;
}

const DAY = 86_400;
const WEEK = 7 * DAY;
const RECENT_DAYS = 90;
/** `message_global_data.model_category`: Mail sorted it under Promotions. */
const PROMOTION = 3;
/** After so many finds that he threw away, and none that he kept, a sender that he never wrote to is no longer read. */
const DROPPED_MANY = 3;
/** The same words of a machine while the earlier find stands are one thing. A bill comes each month, and it is a new one. */
const SAME_DAYS = 21;
const STANDING_SHOWN = 3;
const ROWS = 500;

/** No digit may touch a match, so a part of an address ("10.0.0.1:80") is no date and no time. */
const VOLATILE = [
    // A counter: "#41".
    /(?<=#\s?)\d+/g,
    // Dates.
    /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g,
    /(?<![\d.])\d{1,2}\.\s?\d{1,2}\.(?:\s?\d{4})?(?!\.?\d)/g,
    /(?<![\d/])\d{1,2}\/\d{1,2}\/\d{2,4}(?![\d/])/g,
    /(?<!\p{L})(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?) \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?(?![\p{L}\d])/gu,
    // Times, percentages and sizes.
    /(?<![\d.:])\d{1,2}:\d{2}(?::\d{2})?(?![\d]|[.:]\d)/g,
    /(?<![\d.,])\d+(?:[.,]\d+)?\s?%/g,
    /(?<![\p{L}\d.,])\d+(?:[.,]\d+)?\s?(?:bytes|[kmgt]i?b)(?![\p{L}\d])/gu,
    // The number of a run: "build 812", "version 2.4.1".
    /(?<=(?<![\p{L}\d])(?:build|run|job|pipeline|workflow|attempt|deploy|deployment|release|version|backup|report)\s*(?:#|no\.?|number)?\s*:?\s*v?)\d+(?:\.\d+)*/gu,
];

/**
 * What makes two subjects one notice that comes again. Only a number that surely counts is blanked. Any other number can
 * name the thing ("node 12", "Order 1001"), and an alert that is not read is worse than one more row for the reader.
 */
export function seriesOf(subject: string | null): string {
    const plain = (subject ?? "").toLowerCase().trim();
    return VOLATILE.reduce((key, volatile) => key.replace(volatile, "*"), plain);
}

interface Finds {
    kept: number;
    dropped: number;
    /** Not done and not thrown away, the newest first. */
    standing: { subject: string; at: number }[];
}

/** The earlier finds of each address. */
function findsBy(db: Database, outcomes: IncomingAsk["outcomes"]): Map<string, Finds> {
    const ids = [...outcomes.keys()];
    const rows =
        ids.length === 0
            ? []
            : db
                  .query<{ header: string; address: string; subject: string | null; at: number }, string[]>(
                      `SELECT g.message_id_header AS header, LOWER(a.address) AS address, s.subject AS subject,
                              MAX(m.date_received) AS at
                       FROM message_global_data g JOIN messages m ON m.global_message_id = g.ROWID
                       JOIN addresses a ON a.ROWID = m.sender LEFT JOIN subjects s ON s.ROWID = m.subject
                       WHERE g.message_id_header IN (${marks(ids)}) GROUP BY g.message_id_header ORDER BY at DESC`
                  )
                  .all(...ids);
    const finds = new Map<string, Finds>();

    for (const { header, address, subject, at } of rows) {
        const outcome = outcomes.get(header);
        const find = finds.get(address) ?? { kept: 0, dropped: 0, standing: [] };
        finds.set(address, find);

        if (outcome === "dropped") {
            find.dropped++;
        } else if (outcome !== "waits") {
            find.kept++;
        }

        if (outcome === "waits" || outcome === "open") {
            find.standing.push({ subject: subject?.trim() ?? "", at });
        }
    }

    return finds;
}

const standingNear = (finds: Finds | undefined, { receivedAt }: Row) =>
    (finds?.standing ?? []).filter(({ at }) => Math.abs(receivedAt - at) < SAME_DAYS * DAY);

export function readIncomingMails(db: Database, ask: IncomingAsk): IncomingPage {
    const { own, accounts, never, limit } = ask;
    const page: IncomingPage = { mails: [], skipped: {}, end: null, more: false };

    // With no address of his, every mail of his own would look like one of somebody else.
    if (own.length === 0) {
        return page;
    }

    const since = Math.floor(ask.since.getTime() / 1000);
    const real = realMail(mailboxesOf(db).unsent);
    // An older macOS sorts no mail into categories.
    const sorts = db
        .query("SELECT 1 FROM pragma_table_info('message_global_data') WHERE name = 'model_category'")
        .get();
    const rows = db.query<Row, (string | number)[]>(
        `SELECT m.ROWID AS rowid, m.global_message_id AS global, m.conversation_id AS conversation, m.sender AS sender,
                s.subject AS subject, a.comment AS name, a.address AS address, mb.url AS url, m.date_sent AS sentAt,
                m.date_received AS receivedAt, m.flags AS flags, m.flagged AS flagged,
                COALESCE(m.list_id_hash, 0) <> 0 OR COALESCE(m.unsubscribe_type, 0) <> 0 AS mailing,
                COALESCE(m.automated_conversation, 0) <> 0 AS machine, g.message_id_header AS header,
                ${sorts === null ? "NULL" : "g.model_category"} AS category
         FROM messages m
         JOIN addresses a ON a.ROWID = m.sender
         JOIN mailboxes mb ON mb.ROWID = m.mailbox
         LEFT JOIN subjects s ON s.ROWID = m.subject
         LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id
         WHERE m.ROWID > ? AND m.ROWID <= ? AND m.date_received >= ? AND m.deleted = 0 AND ${real.sql}
           AND LOWER(a.address) NOT IN (${marks(own)})
         ORDER BY m.ROWID LIMIT ${ROWS}`
    );
    const finds = findsBy(db, ask.outcomes);
    const firsts = new Map<string, Map<string, number>>();
    const elsewhere = new Set<string>();
    const skip = (why: MailSkip) => {
        page.skipped[why] = (page.skipped[why] ?? 0) + 1;
    };

    /** Why no reader has to see this mail; null when one should. */
    const reasonOf = (row: Row, account: string, address: string): MailSkip | null => {
        const count = finds.get(address);

        if (leftOut(address, never)) {
            return "left-out-sender";
        }

        if (row.category === PROMOTION && row.flagged === 0) {
            return "promotion";
        }

        if ((row.flags & ANSWERED) !== 0 || (answersIn(db, own, real, row.conversation).upTo ?? 0) >= row.sentAt) {
            return "answered-already";
        }

        if (
            count !== undefined &&
            count.dropped >= DROPPED_MANY &&
            count.kept === 0 &&
            !wroteTo(db, own, real, address)
        ) {
            return "dropped-before";
        }

        // A person who writes twice under one subject says two things. A machine says the same thing again.
        if (row.flagged !== 0 || (row.mailing === 0 && row.machine === 0)) {
            return null;
        }

        const subject = row.subject?.trim() ?? "";
        const stands = standingNear(count, row).some((one) => one.subject === subject);
        return stands || firstOfWeek(db, { row, account, since, firsts }) < row.rowid ? "same-again" : null;
    };

    for (let after = ask.after ?? 0; ; ) {
        const batch = rows.all(after, ask.until ?? Number.MAX_SAFE_INTEGER, since, ...real.params, ...own);

        for (const row of batch) {
            const { account, name: box } = mailboxOf(row.url);
            const address = row.address.toLowerCase();

            if (page.mails.length === limit) {
                return { ...page, more: true };
            }

            page.end = row.rowid;
            after = row.rowid;

            if (row.header === null || isCopy(db, row, account)) {
                continue;
            }

            if (accounts.has(account)) {
                const why = THROWN_AWAY.test(box) ? "thrown-away" : reasonOf(row, account, address);

                if (why !== null) {
                    skip(why);
                    continue;
                }
            } else if (elsewhere.has(account)) {
                skip("scope-not-named");
                continue;
            } else {
                elsewhere.add(account);
            }

            const found = finds.get(address);
            page.mails.push({
                ...factsOf(db, { own, real }, row),
                account,
                dropped: found?.dropped ?? 0,
                standing: standingNear(found, row)
                    .slice(0, STANDING_SHOWN)
                    .map((one) => one.subject),
            });
        }

        if (batch.length < ROWS) {
            return page;
        }
    }
}

function factsOf(
    db: Database,
    { own, real }: { own: readonly string[]; real: Clause },
    row: Row
): Omit<IncomingMail, "account" | "dropped" | "standing"> {
    const { rowid, address, sentAt, conversation } = row;
    const messageId = row.header ?? "";
    const from = row.mailing ? "mailing" : row.machine ? "machine" : "person";
    const since = from === "person" ? answersIn(db, own, real, conversation).upTo : null;
    const first = from === "person" ? firstSince(db, own, real, conversation, since) : null;
    const recent = db
        .query<{ n: number }, [string, number]>(
            `SELECT COUNT(DISTINCT m.global_message_id) AS n FROM messages m
             WHERE m.sender IN (SELECT ROWID FROM addresses WHERE address = ? COLLATE NOCASE) AND m.date_received > ?`
        )
        .get(address, row.receivedAt - RECENT_DAYS * DAY);
    return {
        rowid,
        id: first ?? messageId,
        messageId,
        subject: row.subject?.trim() ?? "",
        sender: { name: row.name?.trim() || null, address },
        sentAt,
        from,
        names: namedIn(db, own, rowid),
        flagged: row.flagged !== 0,
        written: wroteTo(db, own, real, address),
        recent: recent?.n ?? 0,
    };
}

/**
 * Mail keeps a mail once for each mailbox that shows it. The first copy in an account is the mail. The "+" keeps SQLite
 * off its index of deleted mails, which holds every row (7 ms for each mail).
 */
function isCopy(db: Database, { global, rowid }: Row, account: string): boolean {
    return db
        .query<{ url: string }, [number, number]>(
            `SELECT mb.url AS url FROM messages m JOIN mailboxes mb ON mb.ROWID = m.mailbox
             WHERE m.global_message_id = ? AND m.ROWID < ? AND +m.deleted = 0`
        )
        .all(global, rowid)
        .map(({ url }) => mailboxOf(url))
        .some((box) => box.account === account && !THROWN_AWAY.test(box.name));
}

/**
 * The first row of this notice in its week and account, so each notice is read once a week. A mail with no Message-ID
 * is never read, so it is not the first one.
 */
function firstOfWeek(
    db: Database,
    ask: { row: Row; account: string; since: number; firsts: Map<string, Map<string, number>> }
): number {
    const { row, account, since, firsts } = ask;
    const week = Math.floor(row.receivedAt / WEEK);
    const key = `${row.sender} ${week} ${account}`;
    const known = firsts.get(key) ?? new Map<string, number>();

    if (!firsts.has(key)) {
        firsts.set(key, known);
        const rows = db
            .query<{ rowid: number; subject: string | null; url: string }, [number, number, number]>(
                `SELECT m.ROWID AS rowid, s.subject AS subject, mb.url AS url FROM messages m
                 JOIN mailboxes mb ON mb.ROWID = m.mailbox LEFT JOIN subjects s ON s.ROWID = m.subject
                 JOIN message_global_data g ON g.ROWID = m.global_message_id
                 WHERE m.sender = ? AND m.date_received >= ? AND m.date_received < ? AND +m.deleted = 0
                   AND g.message_id_header IS NOT NULL ORDER BY m.ROWID`
            )
            .all(row.sender, Math.max(since, week * WEEK), (week + 1) * WEEK);

        for (const { rowid, subject, url } of rows) {
            const box = mailboxOf(url);
            const series = seriesOf(subject);

            if (box.account === account && !THROWN_AWAY.test(box.name) && !known.has(series)) {
                known.set(series, rowid);
            }
        }
    }

    return known.get(seriesOf(row.subject)) ?? row.rowid;
}

function namedIn(db: Database, own: readonly string[], rowid: number): IncomingMail["names"] {
    const type = db
        .query<{ type: number | null }, (string | number)[]>(
            `SELECT MIN(r.type) AS type FROM recipients r JOIN addresses t ON t.ROWID = r.address
             WHERE r.message = ? AND LOWER(t.address) IN (${marks(own)})`
        )
        .get(rowid, ...own)?.type;
    return type === 0 ? "to" : type === 1 ? "copy" : "none";
}

const TEXT_MAX = 900;
/** Where the older mail begins that an answer carries below it. */
const OLDER =
    /^(?:On .{5,150} wrote:|Dne .{5,150} napsal(?:\(a\)|a)?:|(?:Od|From): .{3,150}|-{3,} ?(?:Original Message|Původní zpráva).*|_{10,})\s*$/m;

/** The first words of a mail as a person reads them: no link, no hidden filler, no older mail below. */
export function mailGist(body: string): string {
    const older = OLDER.exec(body);
    const own = older !== null && body.slice(0, older.index).trim() !== "" ? body.slice(0, older.index) : body;
    return own
        .replace(/^>.*$/gm, " ")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/\p{Cf}|\u034f|\u115f|\u17b4/gu, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, TEXT_MAX);
}
