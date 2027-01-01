/**
 * What the iMessage source reads from the Messages database of this Mac, read-only. The names of chats come from the
 * message dates and the people in them; a text is selected only by `lines` and `beside`, for a named chat.
 */
import { logger } from "@genesiscz/utils/logger";
import { iMessagesDatabase, messageTextFromRow } from "@genesiscz/utils/macos/iMessagesDatabase";
import { contactKey, MacContactsDatabase } from "@genesiscz/utils/macos/MacContactsDatabase";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import { type ChatKeep, type ChatLine, type ChatPlace, type ChatReader, isKept, uniqueNames } from "../chats";

const OFFERED_DAYS = 60;
const DAY_MS = 86_400_000;
const APPLE_EPOCH = 978_307_200;
const NANOS = 1_000_000_000;
/** The style of a group chat in the database. */
const GROUP = 43;
const NAMES_SHOWN = 4;
/** Marks the place of a picture or a file in a text. */
const ATTACHMENT = /\uFFFC/g;

const toApple = (ms: number) => (ms / 1000 - APPLE_EPOCH) * NANOS;
const fromApple = (value: number) => new Date((value / NANOS + APPLE_EPOCH) * 1000).toISOString();

export interface Names {
    of(handle: string): string;
    close(): void;
}

/**
 * A contact name when Contacts may be read, else the number or address itself. All contacts are read once: names are made
 * unique over every chat, and one query for each of them takes seconds.
 */
function contactNames(): Names {
    refuseHostEffectInTest("the owner's contacts", "Give openImessage names of your own in tests.");
    const contacts = new MacContactsDatabase();
    let known: Map<string, string> | undefined;

    const load = () => {
        try {
            return contacts.allNames();
        } catch (error) {
            logger.debug({ error }, "[work] iMessage: Contacts cannot be read, so numbers stand for names");
            return new Map<string, string>();
        }
    };

    return {
        of(handle) {
            known ??= load();
            return known.get(contactKey(handle)) ?? handle;
        },
        close: () => contacts.close(),
    };
}

interface ChatRow {
    id: string;
    displayName: string | null;
    style: number;
    last: number;
}

interface LineRow {
    row: number;
    guid: string;
    chat: string;
    isFromMe: number;
    date: number;
    handle: string | null;
    text?: string | null;
    attributedBody?: Buffer | null;
}

class IntakeMessages extends iMessagesDatabase {
    handle() {
        return this.getDb();
    }
}

class IntakeMessagesAt extends IntakeMessages {
    protected override readonly dbPath: string;

    constructor(path: string) {
        super();
        this.dbPath = path;
    }
}

export function openImessage(options: { now?: Date; path?: string; names?: () => Names } = {}): ChatReader {
    const { now = new Date(), path, names: openNames = contactNames } = options;

    if (path === undefined) {
        refuseHostEffectInTest("the owner's own messages", "Give openImessage a path of your own in tests.");
    }

    const database = path === undefined ? new IntakeMessages() : new IntakeMessagesAt(path);
    const db = database.handle();
    const names = openNames();
    const columns = new Set(
        db
            .query<{ name: string }, []>("SELECT name FROM pragma_table_info('message')")
            .all()
            .map(({ name }) => name)
    );
    // An unsent message keeps its row, and a reaction and a change of a group are rows too.
    const said = [
        "m.associated_message_type = 0",
        "m.item_type = 0",
        ...(columns.has("date_retracted") ? ["COALESCE(m.date_retracted, 0) = 0"] : []),
        "(COALESCE(m.text, '') != '' OR m.attributedBody IS NOT NULL)",
    ].join(" AND ");
    // A deleted message leaves this join, so it is not read.
    const from = `FROM message m
        JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
        JOIN chat c ON c.ROWID = cmj.chat_id
        LEFT JOIN handle h ON h.ROWID = m.handle_id`;
    const select = (
        opens: boolean
    ) => `SELECT m.ROWID AS row, m.guid, c.chat_identifier AS chat, m.is_from_me AS isFromMe,
        m.date, h.id AS handle${opens ? ", m.text, m.attributedBody" : ""} ${from}`;
    const members = db.query<{ id: string }, [string]>(
        `SELECT DISTINCT h.id FROM chat c
            JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
            JOIN handle h ON h.ROWID = chj.handle_id
            WHERE c.chat_identifier = ? ORDER BY h.id`
    );

    // Names are made unique over every chat, so a name does not change when a namesake falls silent.
    const chats = (keep?: ChatKeep): ChatPlace[] => {
        const since = toApple(now.getTime() - OFFERED_DAYS * DAY_MS);
        // The date stands in the join, so no message row is read for it.
        const found = db
            .query<ChatRow, []>(
                `SELECT c.chat_identifier AS id, MAX(c.display_name) AS displayName, MAX(c.style) AS style,
                    MAX((SELECT MAX(j.message_date) FROM chat_message_join j WHERE j.chat_id = c.ROWID)) AS last
                    FROM chat c GROUP BY c.chat_identifier HAVING last IS NOT NULL ORDER BY c.chat_identifier`
            )
            .all()
            .map((row) => ({ ...row, people: members.all(row.id).map(({ id }) => id) }));
        const shown = uniqueNames(found, ({ id, displayName, style, people }) => {
            if (displayName) {
                return displayName;
            }

            if (style !== GROUP) {
                return names.of(id);
            }

            const first = people.slice(0, NAMES_SHOWN).map(names.of).join(", ");
            const rest = people.length - NAMES_SHOWN;
            return rest > 0 ? `${first} and ${rest} more` : first;
        });

        return found.flatMap(({ id, style, people, last }, index) => {
            const name = shown[index] ?? id;
            // The database lists the others, and the owner is one more.
            const chat = { id, name, direct: style !== GROUP, people: people.length + 1 };
            return last >= since || isKept(keep, chat) ? [chat] : [];
        });
    };

    const lineOf = (chat: ChatPlace, row: LineRow): ChatLine => {
        const body =
            row.text === undefined
                ? null
                : (messageTextFromRow({ text: row.text, attributedBody: row.attributedBody ?? null }) ?? "")
                      .replace(ATTACHMENT, "")
                      .trim();
        const mine = row.isFromMe === 1;

        return {
            row: row.row,
            id: row.guid,
            chat,
            who: mine ? "me" : row.handle === null ? null : names.of(row.handle),
            mine,
            mentionsMe: false,
            text: body,
            at: fromApple(row.date),
        };
    };

    return {
        me: null,
        lastRow: db.query<{ row: number }, []>("SELECT COALESCE(MAX(ROWID), 0) AS row FROM message").get()?.row ?? 0,
        markAt: (row) =>
            db.query<{ guid: string }, [number]>("SELECT guid FROM message WHERE ROWID = ?").get(row)?.guid ?? null,
        chats,
        lines({ chats: named, row, from: first, limit, opens }) {
            const byId = new Map(named.map((chat) => [chat.id, chat]));

            if (byId.size === 0) {
                return [];
            }

            const marks = [...byId.keys()].map(() => "?").join(",");
            return db
                .query<LineRow, (string | number)[]>(
                    `${select(opens)} WHERE c.chat_identifier IN (${marks}) AND m.ROWID > ? AND m.date >= ? AND ${said}
                        ORDER BY m.ROWID LIMIT ?`
                )
                .all(...byId.keys(), row, toApple(first.getTime()), limit)
                .flatMap((found) => {
                    const chat = byId.get(found.chat);
                    return chat === undefined ? [] : [lineOf(chat, found)];
                });
        },
        // By the stored date and the row: `at` of a line has milliseconds only, and the database holds nanoseconds.
        beside({ chat, row }, side, limit) {
            const [compare, order] = side === "before" ? ["<", "DESC"] : [">", "ASC"];
            const found = db
                .query<LineRow, [string, number, number]>(
                    `${select(true)} WHERE c.chat_identifier = ?
                        AND (m.date, m.ROWID) ${compare} (SELECT date, ROWID FROM message WHERE ROWID = ?) AND ${said}
                        ORDER BY m.date ${order}, m.ROWID ${order} LIMIT ?`
                )
                .all(chat.id, row, limit)
                .map((one) => lineOf(chat, one))
                .filter(({ text }) => text !== "");
            return side === "before" ? found.reverse() : found;
        },
        close() {
            names.close();
            database.close();
        },
    };
}
