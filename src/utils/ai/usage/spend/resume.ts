import { prefixMarkOf } from "@genesiscz/utils/ai/transcripts/file-scan";
import { isZstdPath } from "@genesiscz/utils/compress/zstd";

/** What a spend cache knows of a transcript it has read. */
export interface ReadSpan {
    size: number;
    mtimeMs: number;
    /** Bytes already parsed: up to the last complete line. */
    offset: number;
    /** The prefix mark of the whole file at `size`; absent in a row written before it was kept. */
    mark?: string;
}

interface FileStat {
    size: number;
    mtimeMs: number;
}

/**
 * Whether a transcript is still the one that was read. A new time alone does not say no: Claude Code sets one on the
 * transcript of every open session each hour (`prefixMarkOf`), and the bytes decide then.
 */
export function isUnchanged(file: string, known: ReadSpan, stat: FileStat): boolean {
    if (known.size !== stat.size) {
        return false;
    }

    return known.mtimeMs === stat.mtimeMs || (known.mark !== undefined && known.mark === prefixMarkOf(file, stat.size));
}

/**
 * Whether only what follows `known.offset` is new: transcripts are append-only. A `.jsonl.zst` is never appended to, and
 * its offset counts decompressed bytes, so a changed one is parsed whole.
 */
export function hasOnlyGrown(file: string, known: ReadSpan, stat: FileStat): boolean {
    return stat.size > known.size && known.offset > 0 && !isZstdPath(file);
}

/** Records in `span` that `file` was read as `stat` describes it. */
export function stampRead(file: string, span: ReadSpan, stat: FileStat): void {
    span.size = stat.size;
    span.mtimeMs = stat.mtimeMs;
    span.mark = prefixMarkOf(file, stat.size);
}
