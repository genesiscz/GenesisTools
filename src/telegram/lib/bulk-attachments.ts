import { existsSync } from "node:fs";
import type { EntityLike } from "telegram/define";
import type { AttachmentDownloader } from "./AttachmentDownloader";
import type { AttachmentRow } from "./types";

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
    downloader: Pick<AttachmentDownloader, "download">;
    selection: AttachmentSelection;
    /** The chat's peer for GramJS: for a chat outside the watched list, the dialog's entity. */
    peer: EntityLike;
    outputDir?: string;
    onFetched?: (row: AttachmentRow, result: { path: string; size: number }) => void;
    onFailed?: (row: AttachmentRow, err: unknown) => void;
}

/** Downloads the selected rows one by one. A failed file goes to onFailed and the run goes on. */
export async function fetchAttachments(request: BulkFetchRequest): Promise<BulkFetchSummary> {
    const summary: BulkFetchSummary = { fetched: 0, skipped: request.selection.skipped.length, failed: 0, bytes: 0 };

    for (const row of request.selection.fetch) {
        try {
            const result = await request.downloader.download(row.chat_id, row.message_id, row.attachment_index, {
                outputDir: request.outputDir,
                peer: request.peer,
            });
            summary.fetched++;
            summary.bytes += result.size;
            request.onFetched?.(row, result);
        } catch (err) {
            summary.failed++;
            request.onFailed?.(row, err);
        }
    }

    return summary;
}
