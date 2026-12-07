import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { formatLocalIso } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { slugify } from "@genesiscz/utils/string";
import { createExportStream, type ExportFormat } from "./export";
import { exportNamesSenders, senderNamesForExport } from "./peers";
import { type StagedResult, stageFile } from "./staged-file";
import type { TelegramHistoryStore } from "./TelegramHistoryStore";
import type { ChatType, MessageRow } from "./types";

/** exportAllChats reads and writes a chat this many messages at a time. */
const EXPORT_PAGE_SIZE = 2000;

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
 * A chat with no message in the range gets no file and no index entry. It reads the database only. The chats come from
 * one indexed query over the range, and each chat is read and written in pages of EXPORT_PAGE_SIZE, so memory stays
 * bounded by a page, not by the largest chat.
 */
export async function exportAllChats(store: TelegramHistoryStore, options: ExportAllOptions): Promise<ExportIndex> {
    await mkdir(options.dir, { recursive: true });
    const chats: ExportIndexEntry[] = [];
    // Every chat file and the index are staged first and published together at the end, index last: a failure before
    // that leaves the previous export (files and index) as it was.
    const staged: Array<StagedResult<unknown>> = [];

    try {
        for (const chatId of store.listChatIdsWithMessages(options.since, options.until)) {
            const entry = await exportChat(store, chatId, options, staged);

            if (entry) {
                chats.push(entry);
            }
        }

        const index: ExportIndex = {
            version: 1,
            exportedAt: formatLocalIso(new Date()),
            format: options.format,
            since: options.since ? formatLocalIso(options.since) : null,
            until: options.until ? formatLocalIso(options.until) : null,
            chats,
        };
        const stagedIndex = await stageFile(join(options.dir, "index.json"), (file) =>
            file.write(`${SafeJSON.stringify(index, null, 2)}\n`)
        );
        staged.push(stagedIndex);

        for (const file of staged.slice(0, -1)) {
            await file.commit();
        }

        await stagedIndex.commit();
        return index;
    } catch (err) {
        await Promise.all(staged.map((file) => file.discard()));
        throw err;
    }
}

/** Streams one chat into a staging file and adds it to staged unpublished. null, and no file, when the range is empty. */
async function exportChat(
    store: TelegramHistoryStore,
    chatId: string,
    options: ExportAllOptions,
    staged: Array<StagedResult<unknown>>
): Promise<ExportIndexEntry | null> {
    const chat = store.getChat(chatId);
    const title = chat?.title || chatId;
    const slug = chat?.title ? slugify(chat.title) : "";
    const file = `${chatId}${slug ? `-${slug}` : ""}.${options.format}`;
    const stagedChat = await stageFile(join(options.dir, file), (part) =>
        streamChatExport(store, {
            chatId,
            title,
            format: options.format,
            since: options.since,
            until: options.until,
            write: (chunk) => part.write(chunk),
        })
    );
    const written = stagedChat.result;

    if (!written) {
        await stagedChat.discard();
        return null;
    }

    staged.push(stagedChat);
    return {
        chatId,
        title,
        chatType: chat?.chat_type ?? null,
        username: chat?.username ?? null,
        messages: written.messages,
        first: written.first,
        last: written.last,
        file,
    };
}

export interface ChatExportStreamOptions {
    chatId: string;
    title: string;
    format: ExportFormat;
    since?: Date;
    until?: Date;
    /** Receives the export text in order; the concatenation is the whole export. */
    write: (chunk: string) => Promise<void> | void;
}

/**
 * Reads one chat in keyset pages of EXPORT_PAGE_SIZE and writes each page as it is read, so memory stays bounded by a
 * page. The sender names of a group or a channel are loaded per page. null, with nothing written, when the range has
 * no message.
 */
export async function streamChatExport(
    store: TelegramHistoryStore,
    options: ChatExportStreamOptions
): Promise<{ messages: number; first: string; last: string } | null> {
    const { chatId, since, until } = options;
    let page = store.getMessagesPage(chatId, { since, until, limit: EXPORT_PAGE_SIZE });
    const first = page.at(0);

    if (!first) {
        return null;
    }

    const isGroup = exportNamesSenders(store, chatId);
    const senderNames = new Map<string, string>();
    const stream = createExportStream({
        format: options.format,
        title: options.title,
        senderNames: isGroup ? senderNames : undefined,
    });
    let count = 0;
    let last: MessageRow = first;
    await options.write(stream.start());

    while (page.length > 0) {
        if (isGroup) {
            // Only this page's senders: the map would otherwise grow with the whole history.
            senderNames.clear();

            for (const [senderId, name] of senderNamesForExport(store, chatId, page) ?? []) {
                senderNames.set(senderId, name);
            }
        }

        await options.write(stream.rows(page));
        count += page.length;
        last = page[page.length - 1];
        page =
            page.length < EXPORT_PAGE_SIZE
                ? []
                : store.getMessagesPage(chatId, { since, until, after: last, limit: EXPORT_PAGE_SIZE });
    }

    await options.write(stream.end());
    return { messages: count, first: first.date_iso, last: last.date_iso };
}
