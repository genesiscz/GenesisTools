import { logger } from "@genesiscz/utils/logger";
import bigInt from "big-integer";
import { Api } from "telegram";
import type { ChatTarget, DialogKind } from "./dialogs";
import type { PeerInput, PeerRow, TelegramHistoryStore } from "./TelegramHistoryStore";
import type { TGClient } from "./TGClient";
import type { MessageRow } from "./types";

/** GramJS marks a channel id as -(10^12 + id) and a basic group id as -id. */
const CHANNEL_MARK = 1_000_000_000_000;

/** Telegram's answers when a stored peer does not work for this account: another account's hash, or a chat that is gone. */
const REFUSED_PEER_TEXTS = [
    "Could not find the input entity",
    "PEER_ID_INVALID",
    "CHANNEL_INVALID",
    "CHANNEL_PRIVATE",
    "USER_ID_INVALID",
    "CHAT_ID_INVALID",
];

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
 * The peers.peer_id of a messages.sender_id. GramJS stores a sender in the marked form: a user as its id, a basic
 * group as -id and a channel as -(10^12 + id). peer_id is the plain entity id, the chats.chat_id form.
 */
export function peerIdFromSenderId(senderId: string): string {
    const marked = Number(senderId);

    if (!Number.isSafeInteger(marked) || marked >= 0) {
        return senderId;
    }

    const unmarked = -marked;
    return String(unmarked < CHANNEL_MARK ? unmarked : unmarked - CHANNEL_MARK);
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
            peer_id: entity.id.toString(),
            kind: "user",
            display_name: userDisplayName(entity),
            username: entity.username ?? null,
            access_hash: usableHash(entity),
        };
    }

    if (entity instanceof Api.Chat) {
        return {
            peer_id: entity.id.toString(),
            kind: "group",
            display_name: entity.title,
            username: null,
            access_hash: null,
        };
    }

    if (entity instanceof Api.Channel) {
        return {
            peer_id: entity.id.toString(),
            kind: entity.megagroup ? "group" : "channel",
            display_name: entity.title,
            username: entity.username ?? null,
            access_hash: usableHash(entity),
        };
    }

    return null;
}

/**
 * The input peer GramJS needs, built without a dialog list read. A group without a hash is a basic group, which needs
 * none. Returns null when the kind needs a hash and none is stored.
 */
export function inputPeerFromRow(row: PeerRow): Api.TypeInputPeer | null {
    const id = bigInt(row.peer_id);

    if (row.kind === "group" && !row.access_hash) {
        return new Api.InputPeerChat({ chatId: id });
    }

    if (!row.access_hash) {
        return null;
    }

    const accessHash = bigInt(row.access_hash);

    if (row.kind === "user") {
        return new Api.InputPeerUser({ userId: id, accessHash });
    }

    return new Api.InputPeerChannel({ channelId: id, accessHash });
}

/** True for an error that says Telegram does not accept the peer (see REFUSED_PEER_TEXTS). */
export function isRefusedPeerError(err: unknown): boolean {
    const text = err instanceof Error ? err.message : String(err);
    return REFUSED_PEER_TEXTS.some((refusal) => text.includes(refusal));
}

/**
 * The chat of an exact numeric id from its peers row, without the dialog list. One messages.Search call (the message
 * count) checks the stored peer first. Returns null when the query is not a numeric id or has no usable row, and when
 * Telegram refuses the stored peer (one info line; the caller then reads the dialog list).
 */
export async function targetFromStoredPeer(
    client: TGClient,
    store: TelegramHistoryStore,
    query: string
): Promise<ChatTarget | null> {
    const chatId = query.trim();

    if (!/^\d+$/.test(chatId)) {
        return null;
    }

    const row = store.getPeer(chatId);
    const peer = row ? inputPeerFromRow(row) : null;

    if (!row || !peer) {
        return null;
    }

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
            const named = new Set(peers.map((peer) => peer.peer_id));

            for (const sender of chunk) {
                if (named.has(peerIdFromSenderId(sender.senderId))) {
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

/**
 * For the md export of a group or a channel: messages.sender_id to the display name, for each sender with a named peers
 * row. undefined for a private chat or a chat without a chats row, so its export keeps the one-title form.
 */
export function senderNamesForExport(
    store: TelegramHistoryStore,
    chatId: string,
    rows: Pick<MessageRow, "sender_id">[]
): Map<string, string> | undefined {
    const chatType = store.getChat(chatId)?.chat_type;

    if (chatType !== "group" && chatType !== "channel") {
        return undefined;
    }

    const senderIds = [...new Set(rows.flatMap((row) => (row.sender_id ? [row.sender_id] : [])))];
    const names = store.getPeerNames(senderIds.map(peerIdFromSenderId));
    const bySender = new Map<string, string>();

    for (const senderId of senderIds) {
        const name = names.get(peerIdFromSenderId(senderId));

        if (name) {
            bySender.set(senderId, name);
        }
    }

    return bySender;
}
