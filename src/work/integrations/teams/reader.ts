/** What the Teams source reads from the copy of Teams on this Mac (`tools ms-teams sync`). It reads no other file. */
import { existsSync } from "node:fs";
import { cacheDbPath } from "@app/ms-teams/lib/paths";
import { isOneToOneId, TeamsCache } from "@app/ms-teams/lib/store";
import type { ConversationRow, MessageRow } from "@app/ms-teams/lib/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";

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
    /** The chats somebody wrote in lately. No message of them is opened. */
    chats(): TeamsChat[];
    lines(ask: { chats: readonly TeamsChat[]; row: number; from: Date; limit: number }): TeamsLine[];
    beside(line: TeamsLine, side: "before" | "after", limit: number): TeamsLine[];
    close(): void;
}

const mentionsSchema = z.array(z.object({ id: z.string() }));

function mentions(json: string, mri: string | null): boolean {
    const parsed = mentionsSchema.safeParse(SafeJSON.parse(json, { strict: true }));
    return mri !== null && parsed.success && parsed.data.some(({ id }) => id === mri);
}

/**
 * The name that Teams shows. Two chats with one name would let a yes for the one open the other, so both then carry a
 * mark of their id, and a chat that was named without it is not read until the owner names it again.
 */
export function namedChats(rows: readonly ConversationRow[]): TeamsChat[] {
    const shown = ({ topic, title }: ConversationRow) => (topic || title).replace(/\s+/g, " ").trim();
    const names = uniqueNames(rows.map((row) => ({ id: row.id, name: shown(row) })));

    return rows.map((row, index) => ({
        id: row.id,
        name: names[index] ?? "",
        direct: isOneToOneId(row.id, row.title),
        people: row.memberCount,
        linkable: row.type === "chat" || row.type === "meeting",
    }));
}

/** No two of these are equal, also when a chat is called what another one got with its mark. */
function uniqueNames(chats: readonly { id: string; name: string }[]): string[] {
    const hashes = chats.map(({ id }) => new Bun.CryptoHasher("sha256").update(id).digest("hex"));
    let names = chats.map(({ name }) => name);

    // The mark grows in each further round, so also two ids that share its start come apart.
    for (let length = 6; ; length += 6) {
        const times = new Map<string, number>();

        for (const name of names) {
            times.set(name, (times.get(name) ?? 0) + 1);
        }

        if (names.every((name) => name !== "" && times.get(name) === 1)) {
            return names;
        }

        names = names.map((name, index) =>
            name !== "" && times.get(name) === 1 ? name : `${name || "A chat"} (${hashes[index]?.slice(0, length)})`
        );
    }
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
        chats: () => known.filter(({ id }) => lately.has(id)),
        lines({ chats, row, from, limit }) {
            const byId = new Map(chats.map((chat) => [chat.id, chat]));
            return cache.messagesAfter({ conversationIds: [...byId.keys()], row, from, limit }).flatMap((found) => {
                const chat = byId.get(found.message.conversationId);
                return chat === undefined ? [] : [lineOf(chat, found.message, found.row)];
            });
        },
        beside: ({ chat, at }, side, limit) =>
            cache
                .messagesBeside({ conversationId: chat.id, time: Date.parse(at), side, limit })
                .map((message) => lineOf(chat, message, 0)),
        close: () => cache.close(),
    };
}
