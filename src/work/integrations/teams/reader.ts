/** What the Teams source reads from the copy of Teams on this Mac (`tools ms-teams sync`). It reads no other file. */
import { existsSync } from "node:fs";
import { cacheDbPath } from "@app/ms-teams/lib/paths";
import { isOneToOneId, TeamsCache } from "@app/ms-teams/lib/store";
import type { ConversationRow, MessageRow } from "@app/ms-teams/lib/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { type ChatKeep, type ChatReader, isKept, uniqueNames } from "../chats";

/** A chat is offered by its name while somebody wrote in it so lately. */
const OFFERED_DAYS = 60;
const DAY_MS = 86_400_000;

export interface TeamsChat {
    id: string;
    /** Unique among the chats of this Mac: the owner names a chat by it. */
    name: string;
    /** One other person and nobody else. */
    direct: boolean;
    people: number;
    /** False for a channel of a team: a link to its message needs ids that the copy does not have. */
    linkable: boolean;
}

export interface TeamsLine {
    row: number;
    id: string;
    chat: TeamsChat;
    /** null: Teams kept no name. */
    who: string | null;
    mine: boolean;
    mentionsMe: boolean;
    text: string;
    at: string;
}

export interface TeamsReader {
    /** The name of the owner in Teams. */
    me: string | null;
    lastRow: number;
    /** The chats somebody wrote in lately, and the ones in `keep`. No message of them is opened. */
    chats(keep?: ChatKeep): TeamsChat[];
    lines(ask: { chats: readonly TeamsChat[]; row: number; from: Date; limit: number }): TeamsLine[];
    beside(line: TeamsLine, side: "before" | "after", limit: number): TeamsLine[];
    markAt(row: number): string | null;
    edits: NonNullable<ChatReader<TeamsChat>["edits"]>;
    close(): void;
}

const mentionsSchema = z.array(z.object({ id: z.string() }));

function mentions(json: string, mri: string | null): boolean {
    const parsed = mentionsSchema.safeParse(SafeJSON.parse(json, { strict: true }));
    return mri !== null && parsed.success && parsed.data.some(({ id }) => id === mri);
}

/** The name that Teams shows, made unique, because the owner names a chat by it. */
export function namedChats(rows: readonly ConversationRow[]): TeamsChat[] {
    const names = uniqueNames(rows, ({ topic, title }) => topic || title);
    return rows.map((row, index) => ({
        id: row.id,
        name: names[index] ?? row.id,
        direct: isOneToOneId(row.id, row.title),
        people: row.memberCount,
        linkable: row.type === "chat" || row.type === "meeting",
    }));
}

/** null: there is no copy yet. */
export async function openTeams(now = new Date(), path = cacheDbPath()): Promise<TeamsReader | null> {
    if (!existsSync(path)) {
        return null;
    }

    const cache = new TeamsCache(path, { readonly: true });
    const mri = cache.getMeta("me_mri");
    const all = cache.listConversations();
    const known = namedChats(all);
    const since = now.getTime() - OFFERED_DAYS * DAY_MS;
    const lately = new Set(all.filter((row) => (row.lastMessageTime ?? 0) >= since).map(({ id }) => id));

    const lineOf = (chat: TeamsChat, message: MessageRow, row: number): TeamsLine => ({
        row,
        id: message.id,
        chat,
        who: message.fromName,
        mine: message.isFromMe,
        mentionsMe: mentions(message.mentionsJson, mri),
        text: message.text,
        at: new Date(message.originalArrivalTime).toISOString(),
    });

    return {
        me: cache.listPeople().find((person) => person.mri === mri)?.displayName ?? null,
        lastRow: cache.lastRow(),
        chats: (keep) => known.filter((chat) => lately.has(chat.id) || isKept(keep, chat)),
        lines({ chats, row, from, limit }) {
            const byId = new Map(chats.map((chat) => [chat.id, chat]));
            return cache.messagesAfter({ conversationIds: [...byId.keys()], row, from, limit }).flatMap((found) => {
                const chat = byId.get(found.message.conversationId);
                return chat === undefined ? [] : [lineOf(chat, found.message, found.row)];
            });
        },
        markAt: (row) => cache.messageAt(row),
        edits: {
            last: cache.lastVersion(),
            after({ chats, row, edited, from, limit }) {
                const byId = new Map(chats.map((chat) => [chat.id, chat]));
                const conversationIds = [...byId.keys()];
                return cache
                    .messagesEditedAfter({ conversationIds, row, version: edited, from, limit })
                    .flatMap(({ row: at, message }) => {
                        const chat = byId.get(message.conversationId);
                        return chat === undefined
                            ? []
                            : [{ edited: message.version ?? edited, line: lineOf(chat, message, at) }];
                    });
            },
        },
        beside: ({ chat, id }, side, limit) =>
            cache
                .messagesBeside({ conversationId: chat.id, id, side, limit })
                .map((message) => lineOf(chat, message, 0)),
        close: () => cache.close(),
    };
}
