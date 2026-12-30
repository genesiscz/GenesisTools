import {
    closeSync,
    existsSync,
    fstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    type Stats,
    statSync,
} from "node:fs";
import { dirname } from "node:path";
import { finishPrefix, readPrefixMark } from "@genesiscz/utils/ai/transcripts/file-scan";
import { isZstdPath } from "@genesiscz/utils/compress/zstd";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/storage";
import { asRecord, type JsonRecord, type JsonValue } from "./source-scan";

/** One file's fold, kept between processes: what was read up to `consumed`, and the issues found there. */
interface StoredFold<S> {
    ino: number;
    /** Bytes up to and including the last newline already folded into `state`. */
    consumed: number;
    /** Physical lines up to `consumed` (for "… at line N" issues after it). */
    line: number;
    mark: string;
    /** Issue messages found before `consumed`, in order: reported again on every read, as a full scan would. */
    issues: string[];
    /** Non-empty lines up to `consumed`; absent in a store written before `maxRecords` existed. */
    records?: number;
    /** The reader's `parserVersion` that folded `state`; absent in a store written before it was kept. */
    parserVersion?: string;
    state: S;
}

interface FoldStore {
    version: 1;
    files: Record<string, StoredFold<unknown>>;
}

/** Files kept per store: the live and recently changed sessions are what get re-read. */
const STORE_FILES = 20;
/** Smaller files resume in memory, without paying for a persisted store. */
const RESUME_MIN_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 8 * 1024 * 1024;
/**
 * Every fold of this process, any size, by store and path: the store above skips files under 8 MB, so a resident
 * process (the hub server) parsed each live 5-6 MB Codex sub-agent rollout from its start on every change, 35-40 ms
 * each and about 130 reads in 12 minutes (2026-10-08). A kept fold is checked like a stored one before it is used.
 * The store is part of the key: two kinds of read of one file (a whole fold and a head fold) keep separate states.
 */
const memoryFolds = new Map<string, StoredFold<unknown>>();

function memoryKey(storePath: string, path: string): string {
    return `${storePath}\u0000${path}`;
}
const MEMORY_FILES = 64;

function readStore(path: string): FoldStore {
    if (!existsSync(path)) {
        return { version: 1, files: {} };
    }

    try {
        const parsed: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        if (
            parsed !== null &&
            typeof parsed === "object" &&
            "version" in parsed &&
            parsed.version === 1 &&
            "files" in parsed &&
            parsed.files !== null &&
            typeof parsed.files === "object" &&
            !Array.isArray(parsed.files)
        ) {
            return { version: 1, files: parsed.files as FoldStore["files"] };
        }

        return { version: 1, files: {} };
    } catch (error) {
        logger.debug({ error, path }, "[agent-sessions] fold store unreadable; starting over");
        return { version: 1, files: {} };
    }
}

function validFold<S>(value: unknown, validState: (state: unknown) => state is S): value is StoredFold<S> {
    return (
        value !== null &&
        typeof value === "object" &&
        "ino" in value &&
        typeof value.ino === "number" &&
        Number.isSafeInteger(value.ino) &&
        value.ino >= 0 &&
        "consumed" in value &&
        typeof value.consumed === "number" &&
        Number.isSafeInteger(value.consumed) &&
        value.consumed >= 0 &&
        "line" in value &&
        typeof value.line === "number" &&
        Number.isSafeInteger(value.line) &&
        value.line >= 0 &&
        "mark" in value &&
        typeof value.mark === "string" &&
        "issues" in value &&
        Array.isArray(value.issues) &&
        value.issues.every((issue: unknown) => typeof issue === "string") &&
        (!("records" in value) || (typeof value.records === "number" && Number.isSafeInteger(value.records))) &&
        (!("parserVersion" in value) || typeof value.parserVersion === "string") &&
        "state" in value &&
        validState(value.state)
    );
}

/**
 * True when the store already holds this fold: the same file, read to the same byte under the same prefix mark. A head
 * fold whose head is complete reads nothing new, and rewriting the whole store for it (189 KB for each large live
 * transcript, on every hub poll) was most of the hub server's disk writes left after the listing sort (2026-11-03).
 */
function storedAlready<S>(stored: unknown, fold: StoredFold<S>, validState: (state: unknown) => state is S): boolean {
    return (
        validFold(stored, validState) &&
        stored.ino === fold.ino &&
        stored.consumed === fold.consumed &&
        stored.mark === fold.mark &&
        stored.records === fold.records &&
        stored.parserVersion === fold.parserVersion
    );
}

function writeStore(path: string, store: FoldStore): void {
    const keys = Object.keys(store.files);
    for (const key of keys.slice(0, Math.max(0, keys.length - STORE_FILES))) {
        delete store.files[key];
    }

    try {
        mkdirSync(dirname(path), { recursive: true });
        atomicWriteFileSync(path, SafeJSON.stringify(store, { strict: true }) ?? "");
    } catch (error) {
        logger.debug({ error, path }, "[agent-sessions] fold store not written; the next read starts over");
    }
}

export interface FoldJsonlOptions<S> {
    path: string;
    /** The JSON file that keeps every file's fold for this kind of read (one per reader). */
    storePath: string;
    /**
     * The reader's `parserVersion`. A fold kept under another one, or under none, is folded from the start again: its
     * state came from other code, and a file that never changes again would keep it for good (a session title read
     * under an older prompt filter, 2026-12-17).
     */
    parserVersion: string;
    initial: () => S;
    /** The persisted state is untrusted JSON; reject a malformed state before copying or applying to it. */
    validState: (state: unknown) => state is S;
    /** A deep enough copy that `apply` on it leaves the stored state alone. */
    copy: (state: S) => S;
    /** One record, in file order. */
    apply: (state: S, row: JsonRecord) => void;
    onIssue: (message: string) => void;
    signal?: AbortSignal;
    /** Files smaller than this resume only in memory (default 8 MB; tests pass 0). */
    resumeMinBytes?: number;
    /**
     * Fold only the first this many non-empty lines (a head read), like a line reader that stops there. A fold that
     * reached the bound reads nothing more of a file that only grew: its prefix is checked, and the state returned.
     */
    maxRecords?: number;
    /** The byte range this call parsed (`from` is where a kept fold resumed, 0 for a fold from the start). */
    onFolded?: (range: { from: number; to: number }) => void;
}

/**
 * Folds every JSON record of an append-only JSONL file, like a full `scanJsonlRecords` pass, but kept
 * between processes: the next read of a file that only grew starts at the last complete line. The issues
 * are the scan's own, with the same line numbers ("Malformed record at line N"; "Partial final record at
 * line N" for an unfinished last line, which is folded into a copy and never kept). A file replaced (another
 * inode), shorter, or with other bytes at its start or before the kept end is folded from the start again.
 *
 * Measured 2026-10-08: the `ai usage` poll daemon, a new process every minute, read the whole live Codex
 * rollout (163 MB) for its metadata on each tick (`metadata.codex` ~1 s of CPU).
 *
 * Returns null when the file cannot be read (the issue is reported: "Source missing" / "Source read failed").
 */
export function foldJsonlResumable<S>(options: FoldJsonlOptions<S>): S | null {
    if (isZstdPath(options.path)) {
        return foldCompressed(options);
    }

    let fd: number | null = null;
    try {
        fd = openSync(options.path, "r");
    } catch (error) {
        const missing = error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
        options.onIssue(missing ? "Source missing" : "Source read failed");
        return null;
    }

    try {
        const initialStatus = fstatSync(fd);
        const { size, ino } = initialStatus;
        const resumable = size >= (options.resumeMinBytes ?? RESUME_MIN_BYTES);
        const store: FoldStore = resumable ? readStore(options.storePath) : { version: 1, files: {} };
        const memory = memoryKey(options.storePath, options.path);
        const inMemory: unknown = memoryFolds.get(memory);
        const stored: unknown = store.files[options.path];
        const candidates = [inMemory, stored];
        const kept = candidates.find(
            (candidate): candidate is StoredFold<S> =>
                validFold(candidate, options.validState) &&
                candidate.parserVersion === options.parserVersion &&
                candidate.ino === ino &&
                candidate.consumed <= size &&
                (options.maxRecords === undefined || candidate.records !== undefined)
        );
        let prefix = readPrefixMark(fd, kept?.consumed ?? 0);
        const usable = kept !== undefined && prefix.digest() === kept.mark;
        const fold: StoredFold<S> =
            usable && kept
                ? { ...kept, records: kept.records ?? 0, issues: [...kept.issues], state: options.copy(kept.state) }
                : {
                      ino,
                      consumed: 0,
                      line: 0,
                      mark: "",
                      issues: [],
                      records: 0,
                      parserVersion: options.parserVersion,
                      state: options.initial(),
                  };
        if (!usable) {
            prefix = readPrefixMark(fd, 0);
        }

        for (const message of fold.issues) {
            options.onIssue(message);
        }

        const fold1 = (text: string, line: number, partial: boolean, into: S, issues: string[] | null): void =>
            foldLine(options, { text, line, partial, into, issues });

        const resumedAt = fold.consumed;
        // Complete lines, in chunks, cut at newline bytes.
        const full = () => options.maxRecords !== undefined && (fold.records ?? 0) >= options.maxRecords;
        let position = fold.consumed;
        let carried = Buffer.alloc(0);
        const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(CHUNK_BYTES, size - fold.consumed)));
        while (!full()) {
            options.signal?.throwIfAborted();
            const read = readSync(fd, chunk, 0, chunk.length, position);
            if (read === 0) {
                break;
            }

            position += read;
            const bytes =
                carried.length > 0 ? Buffer.concat([carried, chunk.subarray(0, read)]) : chunk.subarray(0, read);
            let start = 0;
            let newline = bytes.indexOf(10, start);
            while (newline !== -1 && !full()) {
                fold.line++;
                const text = bytes.toString("utf8", start, newline);
                fold1(text, fold.line, false, fold.state, fold.issues);
                if (text.trim()) {
                    fold.records = (fold.records ?? 0) + 1;
                }

                fold.consumed += newline + 1 - start;
                start = newline + 1;
                newline = bytes.indexOf(10, start);
            }

            prefix.update(bytes.subarray(0, start));
            carried = full() ? Buffer.alloc(0) : Buffer.from(bytes.subarray(start));
        }

        const checkpoint = finishPrefix(fd, prefix);
        memoryFolds.delete(memory);
        if (checkpoint.stable) {
            fold.mark = checkpoint.digest;
            memoryFolds.set(memory, { ...fold, issues: [...fold.issues], state: options.copy(fold.state) });
            if (memoryFolds.size > MEMORY_FILES) {
                const oldest = memoryFolds.keys().next().value;
                if (oldest !== undefined) {
                    memoryFolds.delete(oldest);
                }
            }

            if (resumable && !storedAlready(stored, fold, options.validState)) {
                delete store.files[options.path];
                store.files[options.path] = { ...fold, state: options.copy(fold.state) } as StoredFold<unknown>;
                writeStore(options.storePath, store);
            }
        }

        // The unfinished last line counts as a full scan counts it, in a copy that is never kept.
        const result = options.copy(fold.state);
        if (carried.length > 0) {
            fold1(carried.toString("utf8"), fold.line + 1, true, result, null);
        }

        options.onFolded?.({ from: resumedAt, to: fold.consumed + carried.length });
        return result;
    } catch (error) {
        options.signal?.throwIfAborted();
        logger.debug({ error, path: options.path }, "[agent-sessions] resumable fold failed");
        options.onIssue("Source read failed");
        return null;
    } finally {
        closeSync(fd);
    }
}

/** Folds one JSONL line into `into`; a line that does not parse is an issue ("Malformed record at line N"). */
function foldLine<S>(
    options: FoldJsonlOptions<S>,
    input: { text: string; line: number; partial: boolean; into: S; issues: string[] | null }
): void {
    const original = input.text.replace(/\r$/, "");
    if (!original.trim()) {
        return;
    }

    let value: JsonValue;
    try {
        value = SafeJSON.parse(original, { strict: true }) as JsonValue;
    } catch {
        const message = `${input.partial ? "Partial final record" : "Malformed record"} at line ${input.line}`;
        input.issues?.push(message);
        options.onIssue(message);
        return;
    }

    options.apply(input.into, asRecord(value));
}

/**
 * A `.jsonl.zst` (Codex compresses its old rollouts) never grows, so it is folded whole once and kept by inode, size
 * and mtime. It is persisted from 2 MB compressed, about the 8 MB of text a plain file needs (Codex rollouts shrink
 * about 3.7 times).
 */
function foldCompressed<S>(options: FoldJsonlOptions<S>): S | null {
    let status: Stats;
    try {
        status = statSync(options.path);
    } catch (error) {
        const missing = error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
        options.onIssue(missing ? "Source missing" : "Source read failed");
        return null;
    }

    const mark = `zst:${status.size}:${status.mtimeMs}`;
    const resumable = status.size >= (options.resumeMinBytes ?? RESUME_MIN_BYTES) / 4;
    const store: FoldStore = resumable ? readStore(options.storePath) : { version: 1, files: {} };
    const memory = memoryKey(options.storePath, options.path);
    const kept = [memoryFolds.get(memory), store.files[options.path]].find(
        (candidate): candidate is StoredFold<S> =>
            validFold(candidate, options.validState) &&
            candidate.parserVersion === options.parserVersion &&
            candidate.ino === status.ino &&
            candidate.mark === mark
    );

    if (kept) {
        for (const message of kept.issues) {
            options.onIssue(message);
        }

        return options.copy(kept.state);
    }

    const fold: StoredFold<S> = {
        ino: status.ino,
        consumed: status.size,
        line: 0,
        mark,
        issues: [],
        parserVersion: options.parserVersion,
        state: options.initial(),
    };

    try {
        // One line behind, so the last one is known: an unfinished last line is a partial record, as in a plain file.
        let previous: string | undefined;
        for (const text of readLinesSync(options.path)) {
            options.signal?.throwIfAborted();
            if (previous !== undefined) {
                fold.line++;
                foldLine(options, {
                    text: previous,
                    line: fold.line,
                    partial: false,
                    into: fold.state,
                    issues: fold.issues,
                });
            }

            previous = text;
        }

        if (previous) {
            fold.line++;
            foldLine(options, {
                text: previous,
                line: fold.line,
                partial: true,
                into: fold.state,
                issues: fold.issues,
            });
        }
    } catch (error) {
        options.signal?.throwIfAborted();
        logger.debug({ error, path: options.path }, "[agent-sessions] compressed fold failed");
        options.onIssue("Source read failed");
        return null;
    }

    memoryFolds.delete(memory);
    memoryFolds.set(memory, { ...fold, issues: [...fold.issues], state: options.copy(fold.state) });
    if (memoryFolds.size > MEMORY_FILES) {
        const oldest = memoryFolds.keys().next().value;
        if (oldest !== undefined) {
            memoryFolds.delete(oldest);
        }
    }

    if (resumable) {
        delete store.files[options.path];
        store.files[options.path] = { ...fold, state: options.copy(fold.state) } as StoredFold<unknown>;
        writeStore(options.storePath, store);
    }

    return options.copy(fold.state);
}
