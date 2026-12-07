import { existsSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import type { Api } from "telegram";
import type { EntityLike } from "telegram/define";
import type { AttachmentDownloader } from "./AttachmentDownloader";
import { floodWaitSeconds } from "./flood-wait";
import type { AttachmentRow } from "./types";

/** Indexed attachment rows read from history.db at a time by a bulk fetch. */
export const ATTACHMENT_PAGE = 1000;
/** Messages looked up per Telegram call. */
const LOOKUP_BATCH = 100;
const MAX_FLOOD_RETRIES = 3;
/** Files downloaded at the same time. The files of one chat sit on several data centers, and each download waits on its own. */
const DOWNLOAD_CONCURRENCY = 3;

/** The kind words AttachmentIndexer writes: photo for a photo, the rest from the attributes of a document. */
export const ATTACHMENT_KINDS = [
    "photo",
    "video",
    "video_note",
    "animation",
    "voice",
    "audio",
    "sticker",
    "document",
] as const;

/** A comma list of attachment kinds. Throws on an unknown word, naming the valid words. */
export function parseAttachmentKinds(input: string): Set<string> {
    const words = input
        .split(",")
        .map((word) => word.trim().toLowerCase())
        .filter((word) => word.length > 0);

    if (words.length === 0) {
        throw new Error("--kinds needs at least one kind");
    }

    const valid = new Set<string>(ATTACHMENT_KINDS);

    for (const word of words) {
        if (!valid.has(word)) {
            throw new Error(`Unknown attachment kind "${word}". Valid: ${ATTACHMENT_KINDS.join(", ")}`);
        }
    }

    return new Set(words);
}

export interface AttachmentFilter {
    /** Keep only these kinds; undefined keeps every kind. */
    kinds?: Set<string>;
    /** Skip a file whose known size is above this; a file of unknown size is fetched. */
    maxSizeBytes?: number;
}

export interface AttachmentSelection {
    /** The rows to download, in the order listAttachments returned them. */
    fetch: AttachmentRow[];
    /** Rows already downloaded (the file still exists) or larger than maxSizeBytes. */
    skipped: AttachmentRow[];
}

export function selectAttachments(
    rows: AttachmentRow[],
    filter: AttachmentFilter,
    fileExists: (path: string) => boolean = existsSync
): AttachmentSelection {
    const selection: AttachmentSelection = { fetch: [], skipped: [] };

    for (const row of rows) {
        if (filter.kinds && !filter.kinds.has(row.kind)) {
            continue;
        }

        const downloaded = row.is_downloaded === 1 && row.local_path !== null && fileExists(row.local_path);
        const tooLarge =
            filter.maxSizeBytes !== undefined && row.file_size !== null && row.file_size > filter.maxSizeBytes;

        if (downloaded || tooLarge) {
            selection.skipped.push(row);
        } else {
            selection.fetch.push(row);
        }
    }

    return selection;
}

export interface BulkFetchSummary {
    fetched: number;
    skipped: number;
    failed: number;
    bytes: number;
}

export interface BulkFetchRequest {
    downloader: Pick<AttachmentDownloader, "download" | "fetchMessages">;
    selection: AttachmentSelection;
    /** The chat's peer for GramJS: for a chat outside the watched list, the dialog's entity. */
    peer: EntityLike;
    outputDir?: string;
    onFetched?: (row: AttachmentRow, result: { path: string; size: number }) => void;
    onFailed?: (row: AttachmentRow, err: unknown) => void;
    /** Waits out a flood wait; default Bun.sleep. */
    sleep?: (ms: number) => Promise<void>;
}

/** Runs one Telegram step. A flood wait is waited out (the asked seconds, doubled per attempt) and retried, 3 times at most. */
async function withFloodRetry<T>(
    label: string,
    run: () => Promise<T>,
    sleep: (ms: number) => Promise<void>
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await run();
        } catch (err) {
            const waitSeconds = floodWaitSeconds(err);

            if (waitSeconds === null || attempt >= MAX_FLOOD_RETRIES) {
                throw err;
            }

            const sleepSeconds = waitSeconds * 2 ** attempt;
            logger.warn(
                `Flood wait: Telegram asks for ${waitSeconds} s; waiting ${sleepSeconds} s before retry ${attempt + 1} of ${MAX_FLOOD_RETRIES} (${label})`
            );
            await sleep(sleepSeconds * 1000);
        }
    }
}

/**
 * Looks up the messages of the selected rows in batches of 100 (one Telegram call each), then downloads the files, 3 at
 * a time. A flood wait is retried per step; any other failure goes to onFailed and the run goes on.
 */
export async function fetchAttachments(request: BulkFetchRequest): Promise<BulkFetchSummary> {
    const summary: BulkFetchSummary = { fetched: 0, skipped: request.selection.skipped.length, failed: 0, bytes: 0 };
    const sleep = request.sleep ?? ((ms: number) => Bun.sleep(ms));
    const rows = request.selection.fetch;

    const fetchRow = async (row: AttachmentRow, message: Api.Message | undefined): Promise<void> => {
        try {
            if (!message) {
                throw new Error(`Message ${row.message_id} not found`);
            }

            const result = await withFloodRetry(
                `message ${row.message_id}`,
                () =>
                    request.downloader.download(row.chat_id, row.message_id, row.attachment_index, {
                        outputDir: request.outputDir,
                        peer: request.peer,
                        message,
                    }),
                sleep
            );
            summary.fetched++;
            summary.bytes += result.size;
            request.onFetched?.(row, result);
        } catch (err) {
            summary.failed++;
            request.onFailed?.(row, err);
        }
    };

    for (let start = 0; start < rows.length; start += LOOKUP_BATCH) {
        const batch = rows.slice(start, start + LOOKUP_BATCH);
        const ids = [...new Set(batch.map((row) => row.message_id))];
        let messages: Map<number, Api.Message>;

        try {
            messages = await withFloodRetry(
                `messages ${ids[0]}..${ids[ids.length - 1]}`,
                () => request.downloader.fetchMessages(request.peer, ids),
                sleep
            );
        } catch (err) {
            for (const row of batch) {
                summary.failed++;
                request.onFailed?.(row, err);
            }

            continue;
        }

        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < batch.length) {
                const row = batch[next++];
                await fetchRow(row, messages.get(row.message_id));
            }
        };
        await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, batch.length) }, worker));
    }

    return summary;
}

export interface PagedFetchRequest extends Omit<BulkFetchRequest, "selection"> {
    filter: AttachmentFilter;
    /** The next page of indexed rows after this row (the first page without one), in listAttachments order. */
    readPage: (after: AttachmentRow | undefined) => AttachmentRow[];
}

/**
 * Pages through the indexed attachments with readPage and fetches each page's selection before reading the next, so
 * memory holds one page of rows, not the whole chat. Returns the summed summary and the number of indexed rows read.
 */
export async function fetchAttachmentPages(
    request: PagedFetchRequest
): Promise<BulkFetchSummary & { indexed: number }> {
    const total = { fetched: 0, skipped: 0, failed: 0, bytes: 0, indexed: 0 };
    let page = request.readPage(undefined);

    while (page.length > 0) {
        const summary = await fetchAttachments({ ...request, selection: selectAttachments(page, request.filter) });
        total.fetched += summary.fetched;
        total.skipped += summary.skipped;
        total.failed += summary.failed;
        total.bytes += summary.bytes;
        total.indexed += page.length;
        page = request.readPage(page[page.length - 1]);
    }

    return total;
}
