import { prefixMarkOf } from "@genesiscz/utils/ai/transcripts/file-scan";
import { isZstdPath } from "@genesiscz/utils/compress/zstd";
import { readCompleteLines, type readTail } from "@genesiscz/utils/fs/complete-lines";
import type { MonitorDriver } from "./drivers";
import type { SpendEventStore, StoredTranscript } from "./event-store";
import { parseNativeChunk } from "./reports/native";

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

/**
 * Brings the store up to date with one transcript and returns what it knows of it then. An unchanged file is not opened, a
 * grown one is read from where the last read stopped, and any other one from its start.
 */
export function readIntoStore(input: {
    store: SpendEventStore;
    driver: MonitorDriver;
    file: string;
    stat: FileStat;
    known: StoredTranscript | null;
    tailReader: typeof readTail;
    windowBytes?: number;
}): { transcript: StoredTranscript; parsed: boolean } {
    const { store, driver, file, stat, known, tailReader, windowBytes } = input;

    if (known && isUnchanged(file, known, stat)) {
        if (known.mtimeMs !== stat.mtimeMs) {
            known.mtimeMs = stat.mtimeMs;
            store.finish(known);
        }

        return { transcript: known, parsed: false };
    }

    const transcript = known && hasOnlyGrown(file, known, stat) ? known : store.begin(file, driver.id);
    let { state } = transcript;
    // A live agent appends to these files, so a stat can land mid-line. Only complete lines are read, and the offset stays
    // before the unfinished one: advancing to the size would split it across two runs, and neither half would parse.
    transcript.offset = readCompleteLines({
        file,
        offset: transcript.offset,
        size: stat.size,
        tailReader,
        windowBytes,
        onLines: (chunk, readTo) => {
            const read = parseNativeChunk({ driver, source: driver.id, file, chunk, state });
            state = read.state;
            store.append(transcript, read.events, { readTo, state });
        },
    });
    stampRead(file, transcript, stat);
    store.finish(transcript);
    return { transcript, parsed: true };
}
