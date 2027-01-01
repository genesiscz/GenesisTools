import { closeSync, openSync, readSync } from "node:fs";
import { isZstdPath } from "@genesiscz/utils/compress/zstd";
import { logger } from "@genesiscz/utils/logger";
import { readWholeTextSync } from "./read-lines";

/**
 * Read the file from `offset` to EOF (append-only tail).
 *
 * Exported because the series event cache (`events-cache.ts`) needs the exact
 * same incremental read: two implementations of "parse only what was appended"
 * would drift, and the one that drifted would silently lose events.
 */
export function readTail(path: string, offset: number, size: number): string {
    // A `.jsonl.zst` (a Codex rollout Codex compressed) never grows: read it whole once, then there is no tail.
    if (isZstdPath(path)) {
        return offset === 0 ? readWholeTextSync(path) : "";
    }

    const length = size - offset;
    const fd = openSync(path, "r");

    try {
        const buffer = Buffer.alloc(length);
        let read = 0;

        while (read < length) {
            const n = readSync(fd, buffer, read, length - read, offset + read);

            if (n <= 0) {
                break;
            }

            read += n;
        }

        return buffer.subarray(0, read).toString("utf8");
    } finally {
        closeSync(fd);
    }
}

/**
 * The most one read of a transcript holds. A string cannot pass 2^31 - 1 characters, and a Claude transcript passed
 * 2.4 GB on 2026-12-09: every monitor run then failed on it and saved nothing.
 */
export const TRANSCRIPT_WINDOW_BYTES = 64 * 1024 * 1024;
/** A line longer than this is skipped (with a warning) instead of read whole. */
const MAX_LINE_BYTES = 512 * 1024 * 1024;

export interface CompleteLinesInput {
    file: string;
    offset: number;
    size: number;
    tailReader: typeof readTail;
    /** Hands over each run of complete lines, at most a window long, and the offset after it. */
    onLines: (lines: string, end: number) => void;
    windowBytes?: number;
}

/**
 * Reads `file` from `offset` to `size` in windows that end at a newline, so a file of any size never becomes one
 * string. Returns the offset after the last complete line: a line the writer has not finished is read again on the
 * next run. A `.jsonl.zst` (never appended to, its offsets count decompressed bytes) is read in one call.
 */
export function readCompleteLines(input: CompleteLinesInput): number {
    const { file, size, tailReader, onLines } = input;
    const windowBytes = input.windowBytes ?? TRANSCRIPT_WINDOW_BYTES;
    let offset = input.offset;

    if (isZstdPath(file)) {
        const text = tailReader(file, offset, size);
        const complete = text.slice(0, text.lastIndexOf("\n") + 1);
        offset += Buffer.byteLength(complete, "utf8");
        onLines(complete, offset);
        return offset;
    }

    let window = windowBytes;

    while (offset < size) {
        const end = Math.min(size, offset + window);
        const chunk = tailReader(file, offset, end);
        const lastNewline = chunk.lastIndexOf("\n");

        if (lastNewline < 0) {
            if (end === size) {
                break;
            }

            if (window < MAX_LINE_BYTES) {
                window *= 2;
                continue;
            }

            logger.warn(
                { file, offset, skippedBytes: end - offset, maxLineBytes: MAX_LINE_BYTES },
                "a line longer than the read limit is skipped"
            );
            offset = end;
            continue;
        }

        const complete = chunk.slice(0, lastNewline + 1);
        offset += Buffer.byteLength(complete, "utf8");
        onLines(complete, offset);
        window = windowBytes;
    }

    return offset;
}
