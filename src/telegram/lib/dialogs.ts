import { logger } from "@genesiscz/utils/logger";
import { Api } from "telegram";
import type { EntityLike } from "telegram/define";
import type { Dialog } from "telegram/tl/custom/dialog";
import type { TGClient } from "./TGClient";
import type { ChatType, ContactConfig, TelegramContactV2 } from "./types";

export type DialogKind = "private" | "bot" | "saved" | "group" | "channel";

export const ALL_DIALOG_KINDS: readonly DialogKind[] = ["private", "bot", "saved", "group", "channel"];

export interface ChatTarget {
    /** The id history.db stores (messages.chat_id, chats.chat_id): the entity id as a decimal string, as today. */
    chatId: string;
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

    const chatId = entity.id.toString();

    return {
        chatId,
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

/** The whole dialog list (no 200 cap), filtered by kind. */
export async function listChatTargets(client: TGClient, kinds: Set<DialogKind>): Promise<ChatTarget[]> {
    const me = await client.getMe();
    const selfId = me.id.toString();
    const dialogs = await client.getDialogs();
    const targets = new Map<string, ChatTarget>();

    for (const dialog of dialogs) {
        const target = classifyDialog(dialog, selfId);

        if (target && kinds.has(target.kind) && !targets.has(target.chatId)) {
            targets.set(target.chatId, target);
        }
    }

    logger.debug(`telegram: ${dialogs.length} dialogs listed, ${targets.size} of kinds ${[...kinds].join(",")}`);
    return [...targets.values()];
}

/** Exact chatId, then @username or username, then title without case. Returns every match. */
export function matchChatTarget<T extends Pick<ChatTarget, "chatId" | "title" | "username">>(
    targets: T[],
    query: string
): T[] {
    const trimmed = query.trim();
    const byId = targets.filter((target) => target.chatId === trimmed);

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

/** A watched contact as a target: peer is its userId string, as the code passes today. */
export function targetFromContact(contact: ContactConfig | TelegramContactV2): ChatTarget {
    const chatType: ChatType = "chatType" in contact ? contact.chatType : "user";
    const kind: DialogKind = chatType === "user" ? "private" : chatType;

    return {
        chatId: contact.userId,
        kind,
        chatType,
        title: contact.displayName,
        username: contact.username ?? null,
        peer: contact.userId,
    };
}
