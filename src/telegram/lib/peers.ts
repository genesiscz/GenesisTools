import { logger } from "@genesiscz/utils/logger";
import bigInt from "big-integer";
import { Api } from "telegram";
import type { ChatTarget, DialogKind } from "./dialogs";
import type { PeerInput, PeerRow, TelegramHistoryStore } from "./TelegramHistoryStore";
import type { TGClient } from "./TGClient";
import type { MessageRow } from "./types";

/** Telegram's answers when a stored peer does not work for this account: another account's hash, or a chat that is gone. */
const REFUSED_PEER_TEXTS = [
    "Could not find the input entity",
    "PEER_ID_INVALID",
    "CHANNEL_INVALID",
    "CHANNEL_PRIVATE",
    "USER_ID_INVALID",
    "CHAT_ID_INVALID",
];

/** The MTProto peer type: users, basic groups (chat) and channels (supergroups too) have separate id sequences. */
export type PeerType = "user" | "chat" | "channel";

const DIALOG_KIND_OF_PEER: Record<PeerRow["kind"], DialogKind> = {
    user: "private",
    group: "group",
    channel: "channel",
};

/** One getMessagesByIds call asks for this many messages. */
const BACKFILL_BATCH = 100;

/** A sender whose message Telegram no longer returns is asked again with its next older stored message, this many rounds at most. */
const BACKFILL_ROUNDS = 3;

/**
 * The peers.peer_key of a peer: the marked id GramJS gives it (utils.getPeerId), which is also the messages.sender_id
 * form. A user is its id, a basic group -id, and a channel "-100" followed by its id. Users, basic groups and channels
 * have separate id sequences, so the bare id alone can name two peers; the marked id names one.
 */
export function peerKeyOf(type: PeerType, id: string): string {
    if (type === "user") {
        return id;
    }

    return type === "chat" ? `-${id}` : `-100${id}`;
}

function userDisplayName(user: Api.User): string {
    const name = [user.firstName, user.lastName].filter((part) => part && part.length > 0).join(" ");
    return name || user.username || "";
}

/** The hash of a full entity. A min entity's hash works only together with the message it came with, so it is not kept. */
function usableHash(entity: Api.User | Api.Channel): string | null {
    return !entity.min && entity.accessHash ? entity.accessHash.toString() : null;
}

/** A peers row for an Api.User, Api.Chat or Api.Channel; null for anything else. */
export function peerInputFromEntity(entity: unknown): PeerInput | null {
    if (entity instanceof Api.User) {
        return {
            peer_key: peerKeyOf("user", entity.id.toString()),
            peer_id: entity.id.toString(),
            peer_type: "user",
            kind: "user",
            display_name: userDisplayName(entity),
            username: entity.username ?? null,
            access_hash: usableHash(entity),
        };
    }

    if (entity instanceof Api.Chat) {
        return {
            peer_key: peerKeyOf("chat", entity.id.toString()),
            peer_id: entity.id.toString(),
            peer_type: "chat",
            kind: "group",
            display_name: entity.title,
            username: null,
            access_hash: null,
        };
    }

    if (entity instanceof Api.Channel) {
        return {
            peer_key: peerKeyOf("channel", entity.id.toString()),
            peer_id: entity.id.toString(),
            peer_type: "channel",
            kind: entity.megagroup ? "group" : "channel",
            display_name: entity.title,
            username: entity.username ?? null,
            access_hash: usableHash(entity),
        };
    }

    return null;
}

/**
 * The input peer GramJS needs, built without a dialog list read, by the stored MTProto type: a basic group needs no
 * hash. Returns null when a user or a channel (a supergroup too) has no stored hash; the caller then reads the dialog
 * list, never guesses another type.
 */
export function inputPeerFromRow(row: PeerRow): Api.TypeInputPeer | null {
    const id = bigInt(row.peer_id);

    if (row.peer_type === "chat") {
        return new Api.InputPeerChat({ chatId: id });
    }

    if (!row.access_hash) {
        return null;
    }

    const accessHash = bigInt(row.access_hash);

    if (row.peer_type === "user") {
        return new Api.InputPeerUser({ userId: id, accessHash });
    }

    return new Api.InputPeerChannel({ channelId: id, accessHash });
}

/** True for an error that says Telegram does not accept the peer (see REFUSED_PEER_TEXTS). */
export function isRefusedPeerError(err: unknown): boolean {
    const text = err instanceof Error ? err.message : String(err);
    return REFUSED_PEER_TEXTS.some((refusal) => text.includes(refusal));
}

/** The one stored peer of an id query: a marked id (-100…, -…) names one peer, a bare id one only when no other type has it. */
function storedPeerOf(store: TelegramHistoryStore, query: string): PeerRow | null {
    if (/^-\d+$/.test(query)) {
        return store.getPeerByKey(query);
    }

    if (!/^\d+$/.test(query)) {
        return null;
    }

    const rows = store.getPeersById(query);
    return rows.length === 1 ? rows[0] : null;
}

/**
 * The chat of an exact numeric id from its peers row, without the dialog list. The id is a bare id, or the marked id
 * (-100… for a channel, -… for a basic group) when users, groups and channels share the bare id. One messages.Search
 * call (the message count) checks the stored peer first. Returns null when the query is not an id, has no usable row or
 * several (the dialog list then names them), and when Telegram refuses the stored peer (one info line).
 */
export async function targetFromStoredPeer(
    client: TGClient,
    store: TelegramHistoryStore,
    query: string
): Promise<ChatTarget | null> {
    const row = storedPeerOf(store, query.trim());
    const peer = row ? inputPeerFromRow(row) : null;

    if (!row || !peer) {
        return null;
    }

    const chatId = row.peer_key;

    try {
        await client.getMessageCount(peer);
    } catch (err) {
        if (!isRefusedPeerError(err)) {
            throw err;
        }

        logger.info(
            `telegram: Telegram refused the stored peer of chat ${chatId} (${String(err)}); reading the dialog list`
        );
        return null;
    }

    logger.debug(`telegram: chat ${chatId} resolved from its peers row, no dialog list read`);
    const chat = store.getChat(chatId);
    return {
        chatId,
        peerId: row.peer_id,
        kind: DIALOG_KIND_OF_PEER[row.kind],
        chatType: row.kind,
        title: chat?.title || row.display_name || chatId,
        username: chat?.username ?? row.username,
        peer,
    };
}

/**
 * Names the senders of the stored messages of a chat that have no peers row: one message per unknown sender is fetched
 * again (100 per call), and the sender entity GramJS attaches to it is stored. When Telegram no longer returns that
 * message, the next older stored message of the sender is asked in the next round. A sender that no round names stays
 * unknown. Returns how many unknown senders got a row.
 */
export async function backfillSenders(
    client: TGClient,
    store: TelegramHistoryStore,
    target: ChatTarget
): Promise<number> {
    const unknown = store.getUnknownSenders(target.chatId);
    let asking = unknown;
    let learned = 0;

    for (let round = 0; round < BACKFILL_ROUNDS && asking.length > 0; round++) {
        const missed: typeof asking = [];

        for (let start = 0; start < asking.length; start += BACKFILL_BATCH) {
            const chunk = asking.slice(start, start + BACKFILL_BATCH);
            const messages = await client.getMessagesByIds(
                target.peer,
                chunk.map((sender) => sender.messageId)
            );
            const peers = messages.flatMap((message) => {
                const peer = peerInputFromEntity(message.sender);
                return peer ? [peer] : [];
            });
            store.upsertPeers(peers);
            const named = new Set(peers.filter((peer) => peer.display_name !== "").map((peer) => peer.peer_key));

            for (const sender of chunk) {
                if (named.has(sender.senderId)) {
                    learned++;
                } else {
                    missed.push(sender);
                }
            }
        }

        asking = store.getOlderSenderMessages(target.chatId, missed);
    }

    logger.debug(`telegram: ${unknown.length} unknown senders in chat ${target.chatId}, ${learned} named`);
    return learned;
}

/** True for a group or a channel, whose md export names each sender; a private chat keeps the one-title form. */
export function exportNamesSenders(store: TelegramHistoryStore, chatId: string): boolean {
    const chatType = store.getChat(chatId)?.chat_type;
    return chatType === "group" || chatType === "channel";
}

/**
 * For the md export of a group or a channel: messages.sender_id to the display name, for each sender with a named peers
 * row. undefined for a private chat or a chat without a chats row, so its export keeps the one-title form.
 */
export function senderNamesForExport(
    store: TelegramHistoryStore,
    chatId: string,
    rows: Pick<MessageRow, "sender_id">[]
): Map<string, string> | undefined {
    if (!exportNamesSenders(store, chatId)) {
        return undefined;
    }

    const senderIds = [...new Set(rows.flatMap((row) => (row.sender_id ? [row.sender_id] : [])))];
    return store.getPeerNames(senderIds);
}

/**
 * The bare id of a chats.chat_id (a marked id): its peers row's peer_id when there is one; else a user's id is its
 * key, a channel's is the key without "-100", and a basic group's "-<id>" is the key without "-". A group key that
 * starts with "-100" and has no peers row reads two ways (the supergroup -100<id> or the basic group -<100…>), so it
 * gets no bare id (undefined) and is selected by its marked id, title or username only.
 */
export function bareIdOfChatKey(store: TelegramHistoryStore, chatId: string, chatType: string): string | undefined {
    const peer = store.getPeerByKey(chatId);

    if (peer) {
        return peer.peer_id;
    }

    if (chatType === "user" || !chatId.startsWith("-")) {
        return chatId;
    }

    if (chatType === "channel") {
        return chatId.slice(4);
    }

    if (chatId.startsWith("-100")) {
        return undefined;
    }

    return chatId.slice(1);
}
