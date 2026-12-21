import { SafeJSON } from "@genesiscz/utils/json";
import { isSystemMessageType } from "../ingest-parse";
import type { TeamsCache } from "../store";
import type {
    Attachment,
    ExportedMessage,
    ListMessagesOptions,
    Mention,
    MessageRow,
    Person,
    Reaction,
    ThreadExport,
} from "../types";
import { COMPLETENESS_NOTE } from "../types";

export function exportThread(cache: TeamsCache, conversationId: string, opts: ListMessagesOptions = {}): ThreadExport {
    const conversation = cache.getConversation(conversationId);

    if (!conversation) {
        throw new Error(`Conversation not found: ${conversationId}`);
    }

    const messages = dropPendingCopies(cache.listMessages(conversationId, opts));
    const lastSyncAt = Number(cache.getMeta("last_seen_at") ?? 0);
    const retainedCount = messages.filter((m) => m.lastSeenAt !== null && m.lastSeenAt < lastSyncAt).length;
    const byId = new Map(messages.map((m) => [m.id, m]));
    const exported = messages.map((row) => toExported(row, byId));
    const first = messages[0];
    const last = messages[messages.length - 1];
    const cachedFrom = first ? new Date(first.originalArrivalTime).toISOString() : null;
    const cachedTo = last ? new Date(last.originalArrivalTime).toISOString() : null;
    let members: Person[] = [];

    try {
        const parsed = SafeJSON.parse(conversation.membersJson);
        members = Array.isArray(parsed) ? parsed : [];
    } catch {
        members = [];
    }

    return {
        conversation: {
            id: conversation.id,
            type: conversation.type,
            title: conversation.title,
            topic: conversation.topic,
            members: Array.isArray(members) ? members : [],
            cachedFrom,
            cachedTo,
            messageCount: exported.length,
            retainedCount,
            completenessNote: COMPLETENESS_NOTE,
        },
        messages: exported,
    };
}

function toExported(row: MessageRow, byId: Map<string, MessageRow>): ExportedMessage {
    const reply = row.replyToId ? byId.get(row.replyToId) : undefined;
    const system = isSystemMessageType(row.messageType) ? row.text || row.messageType : null;

    return {
        id: row.id,
        sequenceId: row.sequenceId,
        time: new Date(row.originalArrivalTime).toISOString(),
        from: {
            mri: row.fromMri ?? "",
            displayName: row.fromName ?? row.fromMri ?? "unknown",
            email: null,
        },
        isFromMe: row.isFromMe,
        messageType: row.messageType,
        text: row.text,
        html: row.html,
        replyToId: row.replyToId,
        replyTo: reply
            ? {
                  id: reply.id,
                  from: reply.fromName ?? "unknown",
                  excerpt: replyExcerpt(reply.text || ""),
              }
            : replyFromHtml(row),
        reactions: parseJsonArray<Reaction>(row.reactionsJson),
        mentions: parseJsonArray<Mention>(row.mentionsJson),
        links: parseJsonArray<string>(row.linksJson),
        attachments: parseJsonArray<Attachment>(row.attachmentsJson),
        call: row.messageType === "Event/Call" ? { state: row.text || "call" } : null,
        system,
        deletedAt: row.deletedAt ? new Date(row.deletedAt).toISOString() : null,
    };
}

const REPLY_EXCERPT_CHARS = 140;

/** One line: a line break or a tab in the excerpt would end the markdown quote and start a code block. */
export function replyExcerpt(text: string): string {
    const oneLine = text.replace(/\s+/g, " ").trim();

    if (oneLine.length <= REPLY_EXCERPT_CHARS) {
        return oneLine;
    }

    return `${oneLine.slice(0, REPLY_EXCERPT_CHARS).trimEnd()}…`;
}

const REPLY_QUOTE = /<blockquote\b[^>]*schema\.skype\.com\/Reply[^>]*>([\s\S]*?)<\/blockquote>/i;

/** The parent is outside the cache or the export window; Teams keeps its author and a preview in the reply itself. */
export function replyFromHtml(row: Pick<MessageRow, "html" | "replyToId">): ExportedMessage["replyTo"] {
    const quote = row.html?.match(REPLY_QUOTE)?.[1];

    if (!quote) {
        return null;
    }

    const from = quote.match(/<strong\b[^>]*>([\s\S]*?)<\/strong>/i)?.[1];
    const preview = quote.match(/<p\b[^>]*itemprop=["']preview["'][^>]*>([\s\S]*?)<\/p>/i)?.[1];

    if (!preview) {
        return null;
    }

    return {
        id: row.replyToId ?? "",
        from: plainText(from ?? "") || "unknown",
        excerpt: replyExcerpt(plainText(preview)),
    };
}

function plainText(html: string): string {
    return html
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&quot;/gi, '"')
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&amp;/gi, "&")
        .trim();
}

const PENDING_COPY_WINDOW_MS = 2 * 60 * 1000;

/**
 * While a message is being sent, the Teams client keeps a local copy with no sequence number.
 * It stays in the cache next to the delivered message, so the export showed the message twice.
 */
export function dropPendingCopies<
    T extends Pick<MessageRow, "sequenceId" | "fromMri" | "text" | "originalArrivalTime">,
>(messages: T[]): T[] {
    const delivered = messages.filter((message) => (message.sequenceId ?? 0) > 0);

    return messages.filter((message) => {
        if ((message.sequenceId ?? 0) > 0) {
            return true;
        }

        return !delivered.some(
            (other) =>
                other.fromMri === message.fromMri &&
                other.text.replace(/\s+/g, " ").trim() === message.text.replace(/\s+/g, " ").trim() &&
                Math.abs(other.originalArrivalTime - message.originalArrivalTime) < PENDING_COPY_WINDOW_MS
        );
    });
}

export function messageCountLabel(conversation: ThreadExport["conversation"]): string {
    const base = `${conversation.messageCount} messages`;

    if (conversation.retainedCount > 0) {
        return `${base} (${conversation.retainedCount} kept from earlier syncs)`;
    }

    return base;
}

function parseJsonArray<T>(raw: string): T[] {
    try {
        const value = SafeJSON.parse(raw);
        return Array.isArray(value) ? (value as T[]) : [];
    } catch {
        return [];
    }
}
