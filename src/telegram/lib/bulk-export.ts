import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { formatLocalIso } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { slugify } from "@genesiscz/utils/string";
import { type ExportFormat, formatMessages } from "./export";
import { senderNamesForExport } from "./peers";
import type { TelegramHistoryStore } from "./TelegramHistoryStore";
import type { ChatType } from "./types";

export interface ExportIndexEntry {
    chatId: string;
    /** The chats table title; the chat id when the table has no row for the chat. */
    title: string;
    /** null when the chats table has no row for the chat. */
    chatType: ChatType | null;
    username: string | null;
    messages: number;
    /** date_iso of the first and the last exported message (UTC, as stored). */
    first: string | null;
    last: string | null;
    /** The file name inside the export folder. */
    file: string;
}

export interface ExportIndex {
    version: 1;
    exportedAt: string;
    format: ExportFormat;
    since: string | null;
    until: string | null;
    chats: ExportIndexEntry[];
}

export interface ExportAllOptions {
    dir: string;
    format: ExportFormat;
    since?: Date;
    until?: Date;
}

/**
 * Writes <dir>/<chatId>-<slug of title>.<format> for every chat with messages in the range, then <dir>/index.json.
 * A chat with no message in the range gets no file and no index entry. It reads the database only.
 */
export async function exportAllChats(store: TelegramHistoryStore, options: ExportAllOptions): Promise<ExportIndex> {
    await mkdir(options.dir, { recursive: true });
    const chats: ExportIndexEntry[] = [];

    for (const { chatId } of store.getStats()) {
        const messages = store.getByDateRange(chatId, options.since, options.until);
        const first = messages.at(0);
        const last = messages.at(-1);

        if (!first || !last) {
            continue;
        }

        const chat = store.getChat(chatId);
        const title = chat?.title || chatId;
        const slug = chat?.title ? slugify(chat.title) : "";
        const file = `${chatId}${slug ? `-${slug}` : ""}.${options.format}`;
        const senderNames = senderNamesForExport(store, chatId, messages);
        await Bun.write(join(options.dir, file), formatMessages(messages, options.format, title, senderNames));
        chats.push({
            chatId,
            title,
            chatType: chat?.chat_type ?? null,
            username: chat?.username ?? null,
            messages: messages.length,
            first: first.date_iso,
            last: last.date_iso,
            file,
        });
    }

    const index: ExportIndex = {
        version: 1,
        exportedAt: formatLocalIso(new Date()),
        format: options.format,
        since: options.since ? formatLocalIso(options.since) : null,
        until: options.until ? formatLocalIso(options.until) : null,
        chats,
    };
    await Bun.write(join(options.dir, "index.json"), `${SafeJSON.stringify(index, null, 2)}\n`);
    return index;
}
