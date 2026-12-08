import { logger } from "@genesiscz/utils/logger";
import { Api } from "telegram";
import type { EntityLike } from "telegram/define";
import type { Dialog } from "telegram/tl/custom/dialog";
import { inputPeerFromRow, peerInputFromEntity, targetFromStoredPeer } from "./peers";
import type { PeerInput, TelegramHistoryStore } from "./TelegramHistoryStore";
import type { TGClient } from "./TGClient";
import type { ChatType, ContactConfig } from "./types";

export type DialogKind = "private" | "bot" | "saved" | "group" | "channel";

export const ALL_DIALOG_KINDS: readonly DialogKind[] = ["private", "bot", "saved", "group", "channel"];

export interface ChatTarget {
    /**
     * The id history.db stores (messages.chat_id, chats.chat_id, peers.peer_key): the marked id, a user's id, -<id> for
     * a basic group, -100<id> for a channel or a supergroup. It names one chat where the bare id can name three.
     */
    chatId: string;
    /** The bare entity id, as Telegram and the watched-contacts config give it. */
    peerId: string;
    kind: DialogKind;
    /** The chats.chat_type value. private, bot and saved store "user". */
    chatType: ChatType;
    title: string;
    username: string | null;
    /** What TGClient hands to GramJS. For a chat outside the watched list, the dialog's entity, never a bare id. */
    peer: EntityLike;
}

/** The fields of a GramJS Dialog that classifyDialog reads; every Dialog satisfies it. */
export type DialogLike = Pick<Dialog, "entity" | "title" | "isUser" | "isGroup" | "isChannel">;

const CHAT_TYPE_OF_KIND: Record<DialogKind, ChatType> = {
    private: "user",
    bot: "user",
    saved: "user",
    group: "group",
    channel: "channel",
};

const SAVED_MESSAGES_TITLE = "Saved Messages";

function usernameOf(entity: NonNullable<Dialog["entity"]>): string | null {
    if ("username" in entity && typeof entity.username === "string" && entity.username.length > 0) {
        return entity.username;
    }

    return null;
}

function kindOf(dialog: DialogLike, selfId: string): DialogKind | null {
    const entity = dialog.entity;

    if (dialog.isUser && entity instanceof Api.User) {
        if (entity.self || entity.id.toString() === selfId) {
            return "saved";
        }

        return entity.bot ? "bot" : "private";
    }

    if (dialog.isGroup) {
        return "group";
    }

    if (dialog.isChannel) {
        return "channel";
    }

    return null;
}

export function classifyDialog(dialog: DialogLike, selfId: string): ChatTarget | null {
    const entity = dialog.entity;

    if (!entity) {
        return null;
    }

    const kind = kindOf(dialog, selfId);

    if (!kind) {
        return null;
    }

    const peerId = entity.id.toString();
    const chatId = peerInputFromEntity(entity)?.peer_key ?? peerId;

    return {
        chatId,
        peerId,
        kind,
        chatType: CHAT_TYPE_OF_KIND[kind],
        title: kind === "saved" ? SAVED_MESSAGES_TITLE : dialog.title || chatId,
        username: usernameOf(entity),
        peer: entity,
    };
}

/** "all", or a comma list of DialogKind. Throws on an unknown word, naming the valid words. */
export function parseDialogKinds(input: string): Set<DialogKind> {
    const valid = `all, ${ALL_DIALOG_KINDS.join(", ")}`;
    const words = input
        .split(",")
        .map((word) => word.trim().toLowerCase())
        .filter((word) => word.length > 0);

    if (words.length === 0) {
        throw new Error(`--dialogs needs at least one kind. Valid: ${valid}`);
    }

    if (words.includes("all")) {
        return new Set(ALL_DIALOG_KINDS);
    }

    const kinds = new Set<DialogKind>();

    for (const word of words) {
        const kind = ALL_DIALOG_KINDS.find((candidate) => candidate === word);

        if (!kind) {
            throw new Error(`Unknown dialog kind "${word}". Valid: ${valid}`);
        }

        kinds.add(kind);
    }

    return kinds;
}

/** True when both targets are one chat: the same marked id. A user and a channel with the same bare id are two chats. */
export function isSameChat(a: ChatTarget, b: ChatTarget): boolean {
    return a.chatId === b.chatId;
}

/** Appends each target that is not one of targets already (isSameChat), in order, with set lookups only. */
export function addDistinctTargets(targets: ChatTarget[], more: ChatTarget[]): ChatTarget[] {
    const known = new Set(targets.map((target) => target.chatId));

    for (const target of more) {
        if (!known.has(target.chatId)) {
            known.add(target.chatId);
            targets.push(target);
        }
    }

    return targets;
}

/** The whole dialog list (no 200 cap), filtered by kind. Every dialog goes into the peers table with its access hash. */
export async function listChatTargets(
    client: TGClient,
    kinds: Set<DialogKind>,
    store: TelegramHistoryStore
): Promise<ChatTarget[]> {
    const me = await client.getMe();
    const selfId = me.id.toString();
    const dialogs = await client.getDialogs();
    const targets = new Map<string, ChatTarget>();
    const peers: PeerInput[] = [];

    for (const dialog of dialogs) {
        const peer = peerInputFromEntity(dialog.entity);

        if (peer) {
            peers.push(peer);
        }

        const target = classifyDialog(dialog, selfId);

        if (target && kinds.has(target.kind) && !targets.has(target.chatId)) {
            targets.set(target.chatId, target);
        }
    }

    store.upsertPeers(peers);
    // A history that the V5 migration kept under a bare id without a type moves to its group's or channel's id now.
    store.reconcileUnresolvedChats();
    logger.debug(`telegram: ${dialogs.length} dialogs listed, ${targets.size} of kinds ${[...kinds].join(",")}`);
    return [...targets.values()];
}

/** A --chat query that matched no chat, or more than one. */
export interface ChatQueryFailure {
    query: string;
    matches: ChatTarget[];
}

/**
 * The chats of --chat queries and --dialogs kinds. Without kinds, an exact numeric id with a usable peers row resolves
 * from that row and skips the dialog list (targetFromStoredPeer). The other queries, a stored peer that Telegram refuses,
 * and the kinds read the full dialog list once. Returns the chats of the kinds, then one per query in order; or the
 * first query that matches no chat or more than one.
 */
export async function resolveChatTargets(
    client: TGClient,
    store: TelegramHistoryStore,
    queries: string[],
    kinds: Set<DialogKind> | undefined
): Promise<{ targets: ChatTarget[]; failure: ChatQueryFailure | null; listed: boolean }> {
    const fromStore = new Map<string, ChatTarget>();

    if (!kinds) {
        for (const query of queries) {
            const target = await targetFromStoredPeer(client, store, query);

            if (target) {
                fromStore.set(query, target);
            }
        }
    }

    const needsList = kinds !== undefined || queries.some((query) => !fromStore.has(query));
    const listed = needsList ? await listChatTargets(client, new Set(ALL_DIALOG_KINDS), store) : [];
    const targets = kinds ? listed.filter((target) => kinds.has(target.kind)) : [];

    for (const query of queries) {
        const stored = fromStore.get(query);

        if (stored) {
            addDistinctTargets(targets, [stored]);
            continue;
        }

        const matches = matchChatTarget(listed, query);

        if (matches.length !== 1) {
            return { targets: [], failure: { query, matches }, listed: needsList };
        }

        addDistinctTargets(targets, [matches[0]]);
    }

    return { targets, failure: null, listed: needsList };
}

/**
 * The marked id (chatId) or the bare id (peerId, which a user, a group and a channel can share), then @username or
 * username, then title without case. Returns every match.
 */
export function matchChatTarget<T extends Pick<ChatTarget, "chatId" | "title" | "username"> & { peerId?: string }>(
    targets: T[],
    query: string
): T[] {
    const trimmed = query.trim();
    const byId = targets.filter((target) => target.chatId === trimmed || target.peerId === trimmed);

    if (byId.length > 0) {
        return byId;
    }

    const handle = trimmed.replace(/^@/, "").toLowerCase();
    const byUsername = targets.filter((target) => target.username?.toLowerCase() === handle);

    if (byUsername.length > 0) {
        return byUsername;
    }

    const lower = trimmed.toLowerCase();
    return targets.filter((target) => target.title.toLowerCase() === lower);
}

/** The fields of a watched contact (ContactConfig, TelegramContactV2) that a target needs; no chatType is a user. */
export type WatchedChat = Pick<ContactConfig, "userId" | "displayName" | "username"> & { chatType?: ChatType };

/**
 * A watched contact as a target; chatId is chatIdOfContact. A user's peer is its id (a positive id names a user). A
 * group or a channel gets the typed input peer of its stored peers row (of the same kind), never the bare id, which
 * GramJS could resolve to a user with the same id; without such a row it returns null, and the caller reads the dialog
 * list (which stores the row) or refuses the contact.
 */
export function targetFromContact(contact: WatchedChat, store: TelegramHistoryStore): ChatTarget | null {
    const chatType: ChatType = contact.chatType ?? "user";
    const kind: DialogKind = chatType === "user" ? "private" : chatType;
    const chatId = store.chatIdOfContact({ userId: contact.userId, chatType });
    let peer: EntityLike = contact.userId;

    if (chatType !== "user") {
        const row = store.getPeerByKey(chatId);
        const input = row?.kind === chatType ? inputPeerFromRow(row) : null;

        if (!input) {
            return null;
        }

        peer = input;
    }

    return {
        chatId,
        peerId: contact.userId,
        kind,
        chatType,
        title: contact.displayName,
        username: contact.username ?? null,
        peer,
    };
}

/** True when a watched contact has no settled chat id or no typed peer yet; a dialog list read gives it both. */
export function contactNeedsDialogList(contact: WatchedChat, store: TelegramHistoryStore): boolean {
    const chatType: ChatType = contact.chatType ?? "user";
    return (
        !store.resolveContactChatId({ userId: contact.userId, chatType }).known ||
        targetFromContact(contact, store) === null
    );
}

/**
 * The peer to ask Telegram with for a watched contact: a user's id, or a group's or a channel's typed input peer
 * (targetFromContact). When the store has no typed row yet, it reads the dialog list once, which stores it. null when the
 * dialog list has no such chat either; the caller then refuses, never falls back to the bare id.
 */
export async function typedPeerOfContact(
    client: TGClient,
    store: TelegramHistoryStore,
    contact: WatchedChat
): Promise<EntityLike | null> {
    if (contactNeedsDialogList(contact, store)) {
        await listChatTargets(client, new Set(ALL_DIALOG_KINDS), store);
    }

    return targetFromContact(contact, store)?.peer ?? null;
}
