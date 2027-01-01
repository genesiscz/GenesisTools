/**
 * What the Telegram source reads from the local history of `tools telegram`, read-only: its store class creates and
 * migrates on open, which a look must not do. The one write is `syncTelegram`, for the named chats of a real read.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { ConversationSyncService } from "@app/telegram/lib/ConversationSyncService";
import type { TelegramHistoryStore } from "@app/telegram/lib/TelegramHistoryStore";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { type ChatKeep, type ChatLine, type ChatPlace, type ChatReader, isKept, uniqueNames } from "../chats";

const OFFERED_DAYS = 60;
const DAY_MS = 86_400_000;
/** The schema in which a chat id is the marked one and the peers have names. */
const SCHEMA = 5;

const historyPath = () => genesisToolsDir("telegram", "history.db");

interface ChatRow {
    id: string;
    title: string | null;
    type: string | null;
    last: number;
}

interface LineRow {
    row: number;
    id: number;
    chat: string;
    sender: string | null;
    mine: number;
    at: number;
    text?: string | null;
}

export interface TelegramMe {
    firstName?: string;
    username?: string;
}

/** "none": there is no history yet. "old": an older build made it, and the tool has to bring it up to date. */
export function openTelegram(
    options: { now?: Date; path?: string; me?: TelegramMe } = {}
): ChatReader | "none" | "old" {
    const { now = new Date(), path = historyPath(), me } = options;

    if (!existsSync(path)) {
        return "none";
    }

    const db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 5000");

    if ((db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0) < SCHEMA) {
        db.close();
        return "old";
    }

    const said = "m.is_deleted = 0 AND COALESCE(m.text, '') != ''";
    const select = (opens: boolean) => `SELECT m.rowid AS row, m.id, m.chat_id AS chat, m.sender_id AS sender,
        m.is_outgoing AS mine, m.date_unix AS at${opens ? ", m.text" : ""} FROM messages m`;
    const peerName = db.query<{ name: string }, [string]>("SELECT display_name AS name FROM peers WHERE peer_key = ?");

    // Names are made unique over every chat, so a name does not change when a namesake falls silent.
    const chats = (keep?: ChatKeep): ChatPlace[] => {
        const since = Math.floor((now.getTime() - OFFERED_DAYS * DAY_MS) / 1000);
        const found = db
            .query<ChatRow, []>(
                `SELECT m.chat_id AS id, COALESCE(c.title, p.display_name) AS title, c.chat_type AS type,
                    MAX(m.date_unix) AS last
                    FROM messages m
                    LEFT JOIN chats c ON c.chat_id = m.chat_id
                    LEFT JOIN peers p ON p.peer_key = m.chat_id
                    GROUP BY m.chat_id ORDER BY m.chat_id`
            )
            .all();
        const names = uniqueNames(found, ({ title }) => title ?? "");

        return found.flatMap(({ id, type, last }, index) => {
            const name = names[index] ?? id;
            // The id of a group and of a channel is negative.
            const direct = type === null ? !id.startsWith("-") : type === "user";
            const chat = { id, name, direct, people: null };
            // A named chat stays also when it is silent here, because only a sync of it can say otherwise.
            return last >= since || isKept(keep, chat) ? [chat] : [];
        });
    };

    const lineOf = (chat: ChatPlace, row: LineRow): ChatLine => {
        const mine = row.mine === 1;
        const text = row.text === undefined ? null : (row.text ?? "");
        const sender = row.sender === null ? null : (peerName.get(row.sender)?.name ?? null);

        return {
            row: row.row,
            id: String(row.id),
            chat,
            who: mine ? (me?.firstName ?? "me") : (sender ?? (chat.direct ? chat.name : null)),
            mine,
            mentionsMe: me?.username ? (text?.includes(`@${me.username}`) ?? false) : false,
            text,
            at: new Date(row.at * 1000).toISOString(),
        };
    };

    return {
        me: me?.firstName || null,
        lastRow: db.query<{ row: number }, []>("SELECT COALESCE(MAX(rowid), 0) AS row FROM messages").get()?.row ?? 0,
        // A restore and a compaction of this table can number the rows anew.
        markAt(row) {
            const found = db
                .query<{ mark: string }, [number]>("SELECT chat_id || '/' || id AS mark FROM messages WHERE rowid = ?")
                .get(row);
            return found?.mark ?? null;
        },
        chats,
        lines({ chats: named, row, from, limit, opens }) {
            const byId = new Map(named.map((chat) => [chat.id, chat]));

            if (byId.size === 0) {
                return [];
            }

            const marks = [...byId.keys()].map(() => "?").join(",");
            return db
                .query<LineRow, (string | number)[]>(
                    `${select(opens)} WHERE m.chat_id IN (${marks}) AND m.rowid > ? AND m.date_unix >= ? AND ${said}
                        ORDER BY m.rowid LIMIT ?`
                )
                .all(...byId.keys(), row, Math.floor(from.getTime() / 1000), limit)
                .flatMap((found) => {
                    const chat = byId.get(found.chat);
                    return chat === undefined ? [] : [lineOf(chat, found)];
                });
        },
        beside({ chat, id, at }, side, limit) {
            const [compare, order] = side === "before" ? ["<", "DESC"] : [">", "ASC"];
            const time = Math.floor(Date.parse(at) / 1000);
            const found = db
                .query<LineRow, [string, number, number, number, number]>(
                    `${select(true)} WHERE m.chat_id = ? AND ${said}
                        AND (m.date_unix ${compare} ? OR (m.date_unix = ? AND m.id ${compare} ?))
                        ORDER BY m.date_unix ${order}, m.id ${order} LIMIT ?`
                )
                .all(chat.id, time, time, Number(id), limit)
                .map((row) => lineOf(chat, row));
            return side === "before" ? found.reverse() : found;
        },
        close: () => db.close(),
    };
}

/** How long one sync may take; the local history still reads after it. */
const SYNC_DEADLINE_MS = 90_000;
/** So many messages of one chat one run downloads at most. */
const SYNC_MESSAGES = 500;

/**
 * Downloads what is missing of each chat from the day on, the newest first. What the limit or the deadline leaves out
 * stays a gap in the history, and the next run goes on there.
 */
export async function syncChats(ask: {
    service: ConversationSyncService;
    store: TelegramHistoryStore;
    chatIds: readonly string[];
    from: Date;
    until?: Date;
    limit?: number;
}): Promise<void> {
    const { service, store, chatIds, from, until = new Date(), limit = SYNC_MESSAGES } = ask;
    const { inputPeerFromRow } = await import("@app/telegram/lib/peers");

    for (const id of chatIds) {
        const row = store.getPeerByKey(id);
        const peer = row ? inputPeerFromRow(row) : null;
        await service.syncRange(id, from, until, { limit, ...(peer ? { peer } : {}) });
    }
}

/** Brings these chats up to date with the sync of `tools telegram`. "signed-out": the saved session no longer works. */
export async function syncTelegram(chatIds: readonly string[], from: Date): Promise<"synced" | "signed-out"> {
    const [{ openClient, disconnectWithDeadline, TelegramSessionError }, { TelegramToolConfig }] = await Promise.all([
        import("@app/telegram/lib/session"),
        import("@app/telegram/lib/TelegramToolConfig"),
    ]);
    const [{ ConversationSyncService }, { TelegramHistoryStore }, { withTimeout }] = await Promise.all([
        import("@app/telegram/lib/ConversationSyncService"),
        import("@app/telegram/lib/TelegramHistoryStore"),
        import("@genesiscz/utils/async"),
    ]);
    const config = new TelegramToolConfig();
    await config.load();
    let client: Awaited<ReturnType<typeof openClient>>;

    try {
        client = await openClient(config);
    } catch (error) {
        if (error instanceof TelegramSessionError) {
            return "signed-out";
        }

        throw error;
    }

    const store = new TelegramHistoryStore();

    try {
        store.open();
        const service = new ConversationSyncService(client, store);
        await withTimeout(
            syncChats({ service, store, chatIds, from }),
            SYNC_DEADLINE_MS,
            new Error(`no answer within ${SYNC_DEADLINE_MS / 1000} s`)
        );
        return "synced";
    } finally {
        await disconnectWithDeadline(client);
        store.close();
    }
}
