import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { formatLocalIso } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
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
    /** The path inside the export folder: <generation folder>/<chatId>-<slug>.<ext>. */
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

/** A generation folder name that exportAllChats writes; only such a folder is ever removed. */
const GENERATION_FOLDER = /^chats-[0-9]+-[0-9a-f]+$/;

/**
 * The generation folders the previous index names, read and checked before the new export is published: only an entry
 * whose file is "<generation folder>/<name>" counts, and any other shape is ignored. No index (a first export) is an
 * empty set; an index that cannot be read or parsed is logged with its path and is an empty set too, so nothing is
 * removed on its say.
 */
async function previousGenerations(dir: string): Promise<Set<string>> {
    const path = join(dir, "index.json");
    let parsed: unknown;

    try {
        parsed = SafeJSON.parse(await readFile(path, "utf8"));
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            logger.warn(
                `telegram export: the previous index ${path} is unreadable, so no previous folder is removed: ${err}`
            );
        }

        return new Set();
    }

    const chats = typeof parsed === "object" && parsed !== null && "chats" in parsed ? parsed.chats : undefined;
    const generations = new Set<string>();

    for (const chat of Array.isArray(chats) ? chats : []) {
        const file: unknown = typeof chat === "object" && chat !== null && "file" in chat ? chat.file : undefined;
        const parts = typeof file === "string" ? file.split("/") : [];

        if (parts.length === 2 && GENERATION_FOLDER.test(parts[0]) && parts[1].length > 0) {
            generations.add(parts[0]);
        }
    }

    return generations;
}

/**
 * Writes <dir>/<generation>/<chatId>-<slug of title>.<format> for every chat with messages in the range, into a new
 * generation folder (chats-<time>-<random>), then <dir>/index.json, which names the files with their folder. A chat with
 * no message in the range gets no file and no index entry. It reads the database only. The chats come from one indexed
 * query over the range, and each chat is read and written in pages of EXPORT_PAGE_SIZE, so the message buffer stays
 * bounded by a page; the index entries grow with the number of chats.
 *
 * Publication is one rename: the index. Until it lands, the previous index and the generation folder it names are
 * untouched, so a failure or a stop at any point leaves the previous export whole. A failure removes the new folder.
 * After the index lands, the previous generation folders are removed (a failed removal is logged).
 */
export async function exportAllChats(store: TelegramHistoryStore, options: ExportAllOptions): Promise<ExportIndex> {
    await mkdir(options.dir, { recursive: true });
    const previous = await previousGenerations(options.dir);
    const generation = `chats-${formatLocalIso(new Date())
        .replace(/[^0-9]/g, "")
        .slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const generationDir = join(options.dir, generation);
    const chats: ExportIndexEntry[] = [];
    const staged: Array<StagedResult<unknown>> = [];
    let index: ExportIndex;

    try {
        for (const chatId of store.listChatIdsWithMessages(options.since, options.until)) {
            const entry = await exportChat(store, chatId, { ...options, generation }, staged);

            if (entry) {
                chats.push(entry);
            }
        }

        index = {
            version: 1,
            exportedAt: formatLocalIso(new Date()),
            format: options.format,
            since: options.since ? formatLocalIso(options.since) : null,
            until: options.until ? formatLocalIso(options.until) : null,
            chats,
        };

        // The chat files go into the new generation folder, which nothing names yet.
        for (const file of staged) {
            await file.commit();
        }

        staged.length = 0;
        const stagedIndex = await stageFile(join(options.dir, "index.json"), (file) =>
            file.write(`${SafeJSON.stringify(index, null, 2)}\n`)
        );
        staged.push(stagedIndex);
        await stagedIndex.commit();
    } catch (err) {
        await Promise.all(staged.map((file) => file.discard()));
        await rm(generationDir, { recursive: true, force: true });
        throw err;
    }

    for (const old of previous) {
        if (old !== generation) {
            await rm(join(options.dir, old), { recursive: true, force: true }).catch((err) =>
                logger.warn(`telegram export: could not remove the previous folder ${join(options.dir, old)}: ${err}`)
            );
        }
    }

    return index;
}

/** Streams one chat into a staging file and adds it to staged unpublished. null, and no file, when the range is empty. */
async function exportChat(
    store: TelegramHistoryStore,
    chatId: string,
    options: ExportAllOptions & { generation: string },
    staged: Array<StagedResult<unknown>>
): Promise<ExportIndexEntry | null> {
    const chat = store.getChat(chatId);
    const title = chat?.title || chatId;
    const slug = chat?.title ? slugify(chat.title) : "";
    const file = `${options.generation}/${chatId}${slug ? `-${slug}` : ""}.${options.format}`;
    await mkdir(join(options.dir, options.generation), { recursive: true });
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
