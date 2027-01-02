/**
 * A byte-offset index of the turns in a large Claude session file, so a tail or a page reads only
 * the lines it returns instead of the whole transcript.
 *
 * Measured 2026-09-24 (plan: .claude/plans/2026-09-24-TranscriptTurnIndex.md): a full parse costs
 * about 2.3 ms per MB, 401 ms and 1.5 GB of memory for a 172 MB session. Below INDEX_MIN_BYTES a
 * full parse stays under about 35 ms, so small files never get an index.
 *
 * Why it is exact: in `claudeMessagesToTurns` a turn exists because of its own line alone; later
 * lines only fill in tool results. So the turns parsed from the line of turn N to the end of the
 * file are turns N.. of the full parse. A count mismatch still falls back to the full parse.
 */
import { createHash } from "node:crypto";
import {
    closeSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { harnessDriver } from "@genesiscz/utils/ai/providers/harness-index";
import { agentProgressToSubagent } from "@genesiscz/utils/claude/session.utils";
import type { ConversationMessage, ProgressMessage } from "@genesiscz/utils/claude/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { claudeMessagesToTurns } from "./claude";
import { type PrefixMark, prefixMarkOf, readPrefixMark } from "./file-scan";
import type { ResolvedTranscript } from "./resolve";
import {
    DEFAULT_TURN_LIMIT,
    pickTurnIndices,
    type SliceOptions,
    sparseSliceOf,
    type TranscriptEnvelope,
    type TranscriptProvider,
    type TranscriptTotals,
    type TranscriptTurn,
    type TranscriptUsage,
    terminatedOf,
    totalsOf,
} from "./types";
export const INDEX_MIN_BYTES = 16 * 1024 * 1024;
// 4: a task result and a message typed mid-turn became turns (prompt parts), which moves the offsets.
// 5: usage counts once per assistant message id (`messageUsage`), as the full parser does.
const INDEX_VERSION = 5;
const USAGE_KEYS = ["inputTokens", "cacheReadTokens", "outputTokens", "reasoningTokens"] as const;
const HEAD_BYTES = 4096;
const TAIL_BYTES = 4096;
const MAX_INDEX_FILES = 256;
const NEWLINE = 0x0a;

/** The session file as it was when the index last read it. */
interface FileStamp {
    size: number;
    mtimeMs: number;
    ino: number;
}

export interface TurnIndex {
    version: number;
    path: string;
    /** Size, mtime and inode at the last read: equal means unchanged, the same size with a new mtime asks `prefixMark`. */
    stamp: FileStamp;
    headHash: string;
    /** Hash of the TAIL_BYTES before `indexedBytes`: an append keeps it, a rewrite in place changes it. */
    tailHash: string;
    /** The prefix mark up to `indexedBytes` (`prefixMarkOf`); an index written before it existed lacks it. */
    prefixMark?: string;
    /** Bytes covered: always the end of a complete line. */
    indexedBytes: number;
    /** Byte offset of the line that produced each turn, in turn order. */
    turnOffsets: number[];
    /**
     * Each turn's time (epoch ms, null without one), beside `turnOffsets`, so a period of the session is found without
     * parsing it. An index written before it existed lacks it, and one extended by such older code has fewer entries
     * than turns: both are built again (`rebuildReason`).
     */
    turnAts?: (number | null)[];
    totals: TranscriptTotals;
    terminated: "end" | "error" | null;
    /**
     * The usage counted so far for each assistant message id. One response can span several rows
     * (one per content block), each carrying its usage; the full parser counts the last one once.
     */
    messageUsage?: Record<string, TranscriptUsage>;
    /** Set while a build stopped at its budget before the end of the file; the index is not usable until it is gone. */
    building?: true;
    /**
     * Set while the line at `indexedBytes` is longer than a page: the offset up to which it holds no newline, so the
     * next call scans on from there instead of from the line's start.
     */
    lineScanned?: number;
}

/** Where each index `turnIndexFor` returned is saved, so a reader that finds it wrong can discard it. */
const savedAt = new WeakMap<TurnIndex, string>();

/**
 * Drops an index whose offsets no longer give its turns. Its stamp and hashes still match the file, so
 * `turnIndexFor` would return it again on every call; without it the next call builds from byte 0.
 */
function discardMismatched(index: TurnIndex): void {
    const file = savedAt.get(index);
    if (file) {
        logger.info({ path: index.path }, "turn index: disagrees with its lines, discarded");
        rmSync(file, { force: true });
    }
}

/** The assistant message id of a raw line, when it has one. */
function assistantMessageId(message: ConversationMessage): string | undefined {
    if (message.type !== "assistant") {
        return undefined;
    }

    const inner = (message as { message?: { id?: unknown } }).message;
    return typeof inner?.id === "string" ? inner.id : undefined;
}

export interface TurnIndexOptions {
    /** Files smaller than this keep the full parse. */
    minBytes?: number;
    /** Where index files live. */
    dir?: string;
    /** What one call may spend building the index; `DEFAULT_BUILD_BUDGET` when absent. */
    budget?: IndexBuildBudget;
    /** Bytes one build step reads; `BUILD_PAGE_BYTES` when absent. */
    pageBytes?: number;
    /** Told why the build failed, which the null of `turnIndexOfTranscript` cannot tell from an unfinished one. */
    onError?: (error: unknown) => void;
}

/** A cap on one call's index build: wall time and bytes read. */
export interface IndexBuildBudget {
    ms: number;
    bytes: number;
}

/**
 * One call's build budget in a hot path (the hub, the widget, a pager). Measured 2026-12-09 on a loaded Mac: a paged
 * build read the 2.2 GB session of that day in 2.8 s (2.7 s CPU, 1.0 GB RSS), so a call reads at most 512 MB (about
 * 0.6 s) and that session finishes over five calls. The old single read of the whole file ran past 160 s at 11.8 GB.
 */
export const DEFAULT_BUILD_BUDGET: IndexBuildBudget = { ms: 1500, bytes: 512 * 1024 * 1024 };

/** How much of the file one build step reads; a line longer than this widens the step until it holds the line. */
const BUILD_PAGE_BYTES = 32 * 1024 * 1024;

export function turnIndexDir(): string {
    return genesisToolsDir("cache", "transcript-index");
}

function indexFileFor(dir: string, path: string): string {
    return join(dir, `${createHash("sha1").update(path).digest("hex")}.json`);
}

export function readRange(path: string, start: number, end: number): Buffer {
    const length = Math.max(0, end - start);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
        let read = 0;
        while (read < length) {
            const n = readSync(fd, buffer, read, length - read, start + read);
            if (n === 0) {
                break;
            }
            read += n;
        }
        return read === length ? buffer : buffer.subarray(0, read);
    } finally {
        closeSync(fd);
    }
}

function headHashOf(path: string, size: number): string {
    return createHash("sha1")
        .update(readRange(path, 0, Math.min(HEAD_BYTES, size)))
        .digest("hex");
}

function tailHashOf(path: string, indexedBytes: number): string {
    return createHash("sha1")
        .update(readRange(path, Math.max(0, indexedBytes - TAIL_BYTES), indexedBytes))
        .digest("hex");
}

/** The message on one JSONL line, exactly as `ClaudeSession.fromFile` reads it, or null. */
function messageOfLine(line: string): ConversationMessage | null {
    if (!line.trim()) {
        return null;
    }
    try {
        const parsed = SafeJSON.parse(line, { jsonl: true }) as ConversationMessage;
        if (parsed.type === "progress") {
            return agentProgressToSubagent(parsed as ProgressMessage) ?? parsed;
        }
        return parsed;
    } catch {
        return null;
    }
}

/** Every complete line of `buffer` with its absolute byte offset; a final unterminated line only if it parses. */
function* linesOf(buffer: Buffer, base: number): Generator<{ offset: number; line: string; end: number }> {
    let start = 0;
    while (start < buffer.length) {
        const newline = buffer.indexOf(NEWLINE, start);
        if (newline === -1) {
            const line = buffer.toString("utf8", start);
            // A writer mid-line leaves half a JSON object: index it only once it parses.
            if (messageOfLine(line)) {
                yield { offset: base + start, line, end: base + buffer.length };
            }
            return;
        }
        yield { offset: base + start, line: buffer.toString("utf8", start, newline), end: base + newline + 1 };
        start = newline + 1;
    }
}

/**
 * Adds the turns of the bytes from `index.indexedBytes` to `size`, one page of the file at a time, and calls `save`
 * after each page that leaves bytes for later. Only a page's own lines and turns are held, so memory stays at a page
 * (a single read of the whole 2.2 GB session took 11.8 GB, 2026-12-09). False when `budget` ran out first: the index
 * then ends at a line boundary, and the next call continues from there. A line longer than a page is scanned for its
 * end a page at a time and the scan is saved (`lineScanned`), so a record longer than the budget still moves on
 * across calls; once its end is found, that one line is read whole, past the budget when it is longer.
 */
function extend(input: {
    index: TurnIndex;
    path: string;
    size: number;
    budget: IndexBuildBudget;
    pageBytes: number;
    save: () => void;
    /** Takes the bytes that a page added to the index, so the saved mark names the bytes that were parsed. */
    prefix: PrefixMark;
}): boolean {
    const { index, path, size, budget, pageBytes, save, prefix } = input;
    const indexLines = (buffer: Buffer, base: number): void => {
        indexPage({ index, buffer, base });
        prefix.update(buffer.subarray(0, index.indexedBytes - base));
    };
    const started = Date.now();
    let spent = 0;
    while (index.indexedBytes < size) {
        if (spent >= budget.bytes || Date.now() - started >= budget.ms) {
            return false;
        }

        const from = index.indexedBytes;
        const scanned = index.lineScanned ?? from;
        if (scanned > from) {
            const end = Math.min(size, scanned + pageBytes);
            spent += end - scanned;
            const newline = readRange(path, scanned, end).indexOf(NEWLINE);
            if (newline === -1 && end < size) {
                index.lineScanned = end;
                save();
                continue;
            }

            // Its end is found, or the file ends: read the line whole once and index it as any other line.
            const lineEnd = newline === -1 ? size : scanned + newline + 1;
            spent += lineEnd - from;
            indexLines(readRange(path, from, lineEnd), from);
            if (index.indexedBytes === from) {
                // A writer is mid-line at the end of the file: the next call scans on from there.
                index.lineScanned = size;
                return true;
            }

            delete index.lineScanned;
        } else {
            const end = Math.min(size, from + pageBytes);
            spent += end - from;
            indexLines(readRange(path, from, end), from);
            if (index.indexedBytes === from) {
                // No whole line in the page: at the end of the file a writer is mid-line; before it, the line is longer.
                if (end === size) {
                    return true;
                }

                index.lineScanned = end;
                save();
                continue;
            }
        }

        if (index.indexedBytes < size) {
            save();
        }
    }

    return true;
}

/** A turn time as the index keeps it: epoch ms, or null when the turn has none or it does not parse. */
function timeOf(at: string | null | undefined): number | null {
    const ms = at ? Date.parse(at) : Number.NaN;
    return Number.isFinite(ms) ? ms : null;
}

/** Indexes the complete lines of one page that starts at byte `base`. */
function indexPage(input: { index: TurnIndex; buffer: Buffer; base: number }): void {
    const { index, buffer, base } = input;
    const added: TranscriptTurn[] = [];
    const seen: Record<string, TranscriptUsage> = index.messageUsage ?? {};
    index.messageUsage = seen;
    for (const { offset, line, end } of linesOf(buffer, base)) {
        const message = messageOfLine(line);
        if (message) {
            // One message alone decides whether it is a turn (see the file header).
            const turns = claudeMessagesToTurns([message]);
            const messageId = assistantMessageId(message);
            for (const turn of turns) {
                index.turnOffsets.push(offset);
                index.turnAts?.push(timeOf(turn.at));

                // A later row of the same response replaces that response's usage, never adds to it.
                if (messageId && turn.usage) {
                    const earlier = seen[messageId];

                    if (earlier) {
                        index.totals.modelCalls -= 1;

                        for (const key of USAGE_KEYS) {
                            if (earlier[key] !== undefined) {
                                index.totals[key] = (index.totals[key] ?? 0) - earlier[key];
                            }
                        }
                    }

                    seen[messageId] = turn.usage;
                }

                added.push(turn);
            }
        }
        index.indexedBytes = end;
    }
    if (added.length > 0) {
        const more = totalsOf(added);
        const totals = index.totals;
        totals.modelCalls += more.modelCalls;
        for (const key of ["inputTokens", "cacheReadTokens", "outputTokens", "reasoningTokens", "costUsd"] as const) {
            if (more[key] !== undefined) {
                totals[key] = (totals[key] ?? 0) + more[key];
            }
        }
        index.terminated = terminatedOf(added);
    }
}

function readIndex(file: string): TurnIndex | null {
    try {
        const parsed = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }) as TurnIndex;
        return parsed.version === INDEX_VERSION && Array.isArray(parsed.turnOffsets) ? parsed : null;
    } catch {
        return null;
    }
}

function writeIndex(dir: string, file: string, index: TurnIndex): void {
    mkdirSync(dir, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, SafeJSON.stringify(index, { strict: true }));
    renameSync(temp, file);
    prune(dir);
}

/** Keeps the newest MAX_INDEX_FILES index files. */
function prune(dir: string): void {
    let entries: { file: string; mtime: number }[];
    try {
        entries = readdirSync(dir)
            .filter((name) => name.endsWith(".json"))
            .map((name) => ({ file: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }));
    } catch {
        return;
    }
    if (entries.length <= MAX_INDEX_FILES) {
        return;
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const { file } of entries.slice(MAX_INDEX_FILES)) {
        rmSync(file, { force: true });
    }
}

/** Why an index on disk cannot be extended and must start over at byte 0, or null when it can. */
function rebuildReason(input: {
    index: TurnIndex | null;
    path: string;
    stamp: FileStamp;
    headHash: string;
}): string | null {
    const { index, path, stamp, headHash } = input;
    const was = index?.stamp;
    if (!index || !was) {
        return "no index";
    }

    if (index.path !== path) {
        return "another path";
    }

    if (index.headHash !== headHash) {
        return "new head";
    }

    if (was.ino !== stamp.ino) {
        return "another inode";
    }

    if (stamp.size < was.size) {
        return "the file shrank";
    }

    if (index.turnAts?.length !== index.turnOffsets.length) {
        return "no turn times";
    }

    if (index.tailHash !== tailHashOf(path, index.indexedBytes)) {
        return "new bytes where the index ended";
    }

    // The two hashes miss a rewrite between them. A file with another size or mtime is checked by its prefix mark: a
    // session that is only open gets a new mtime every hour, so the bytes decide. An index without a mark is kept only
    // when the file grew.
    const touched = stamp.size !== was.size || stamp.mtimeMs !== was.mtimeMs;
    if (
        touched &&
        (index.prefixMark === undefined
            ? stamp.size === was.size
            : index.prefixMark !== prefixMarkOf(path, index.indexedBytes))
    ) {
        return "the indexed bytes changed";
    }

    return null;
}

/**
 * The current index of a session file, built or extended as needed; null below the size floor, and null while a
 * build is not finished. A build spends at most `options.budget` per call and saves each page, so a multi-GB session
 * is built over several calls, and a caller that is killed keeps every saved page for the next one.
 */
export function turnIndexFor(path: string, options: TurnIndexOptions = {}): TurnIndex | null {
    const stat = statSync(path);
    const size = stat.size;
    if (size < (options.minBytes ?? INDEX_MIN_BYTES)) {
        return null;
    }
    const dir = options.dir ?? turnIndexDir();
    const file = indexFileFor(dir, path);
    const stamp: FileStamp = { size, mtimeMs: stat.mtimeMs, ino: stat.ino };
    let index = readIndex(file);
    const was = index?.stamp;
    // The two 4 KiB hashes are checked on every call. The stamp only adds to them: a rewrite inside
    // the clock's resolution, or one that restores the mtime, keeps size, mtime and inode.
    const headHash = headHashOf(path, size);
    const reason = rebuildReason({ index, path, stamp, headHash });
    const sameStamp = was?.size === size && was.mtimeMs === stamp.mtimeMs && was.ino === stamp.ino;
    if (index && reason === null && sameStamp && !index.building) {
        savedAt.set(index, file);
        return index;
    }

    // A session file only grows. An append keeps the inode and both hashes while the size grows; a build stopped
    // at its budget keeps them too and goes on from its last page. Anything else is a rewrite: start over.
    if (!index || reason !== null) {
        if (index) {
            logger.info(
                { path, reason, was, now: stamp, indexedBytes: index.indexedBytes },
                "turn index: starting over"
            );
        }

        index = {
            version: INDEX_VERSION,
            path,
            stamp,
            headHash,
            tailHash: "",
            indexedBytes: 0,
            turnOffsets: [],
            turnAts: [],
            totals: { modelCalls: 0 },
            terminated: null,
        };
    }

    const built = index;
    const from = built.indexedBytes;
    const fd = openSync(path, "r");
    let done: boolean;
    try {
        const prefix = readPrefixMark(fd, from);
        const save = (building: boolean): void => {
            built.stamp = stamp;
            built.tailHash = tailHashOf(path, built.indexedBytes);
            built.prefixMark = prefix.finish().digest;
            if (building) {
                built.building = true;
            } else {
                delete built.building;
            }

            writeIndex(dir, file, built);
        };
        done = extend({
            index: built,
            path,
            size,
            budget: options.budget ?? DEFAULT_BUILD_BUDGET,
            pageBytes: options.pageBytes ?? BUILD_PAGE_BYTES,
            save: () => save(true),
            prefix,
        });
        save(!done);
    } finally {
        closeSync(fd);
    }

    if (!done) {
        logger.info(
            { path, from, to: built.indexedBytes, size, turns: built.turnOffsets.length },
            "turn index: build paused at its budget; the next call goes on from here"
        );
        return null;
    }

    savedAt.set(built, file);
    return built;
}

/** The turns parsed from the complete lines in the byte range [start, end). */
function turnsInRange(path: string, start: number, end: number): TranscriptTurn[] {
    const messages: ConversationMessage[] = [];
    for (const { line } of linesOf(readRange(path, start, end), start)) {
        const message = messageOfLine(line);
        if (message) {
            messages.push(message);
        }
    }
    return claudeMessagesToTurns(messages);
}

/** How many following turns a turn with an unanswered tool may read ahead for its results. */
export const MAX_RESULT_REACH = 16;

/**
 * Turn `position` exactly as the full parse builds it, reading only its own lines. Its tool results
 * normally sit before the next turn's line; when one is still missing, the range grows turn by turn
 * until the results land or an assistant turn starts (which ends the wait in `claudeMessagesToTurns`).
 * Null when the lines disagree with the index.
 */
export function indexedTurnAt(path: string, index: TurnIndex, position: number): TranscriptTurn | null {
    const offsets = index.turnOffsets;
    const total = offsets.length;
    if (position < 0 || position >= total) {
        return null;
    }

    const { first, stop } = responseBounds({ path, index, from: position, to: position + 1, reach: 0 });
    let end = stop;
    for (;;) {
        const turns = turnsInRange(path, offsets[first], end < total ? offsets[end] : index.indexedBytes);
        if (turns.length !== end - first) {
            logger.debug({ path, position, expected: end - first, got: turns.length }, "turn index mismatch");
            discardMismatched(index);
            return null;
        }

        const turn = turns[position - first];
        const waiting = turn.tools.some((tool) => tool.result === null);
        const waitEnded = end - position > 1 && turns[turns.length - 1].role === "assistant";
        if (!waiting || waitEnded || end >= total || end - position > MAX_RESULT_REACH) {
            return turn;
        }

        end += 1;
    }
}

/** How much of a turn's first line `responseIdAt` reads at first; a longer line doubles it until it holds the line. */
const RESPONSE_PROBE_BYTES = 64 * 1024;

/** The message id of the assistant row that starts turn `position`, or null when another kind of row starts it. */
function responseIdAt(path: string, index: TurnIndex, position: number): string | null {
    const offsets = index.turnOffsets;
    const start = offsets[position];
    const end = position + 1 < offsets.length ? offsets[position + 1] : index.indexedBytes;
    let length = Math.min(end - start, RESPONSE_PROBE_BYTES);
    for (;;) {
        const buffer = readRange(path, start, start + length);
        const newline = buffer.indexOf(NEWLINE);
        if (newline !== -1 || start + length >= end) {
            const message = messageOfLine(buffer.toString("utf8", 0, newline === -1 ? buffer.length : newline));
            return message ? (assistantMessageId(message) ?? null) : null;
        }

        length = Math.min(end - start, length * 2);
    }
}

/**
 * The turns `[first, stop)` to parse so that turns `[from, to)` come out exactly as the full parse builds them. One API
 * response is written as one row per content block, all with its message.id, and `claudeMessagesToTurns` puts the
 * response's usage on its first visible row, with its last row's figures. A range cut inside a response put the usage
 * on its first row in the range as well (1000-turn pages counted 658 model calls in a day where 100-turn pages counted
 * 663) and took the figures of its last row in the range. So the range starts at the first row of the response turn
 * `from` belongs to, and ends after the last row of the response turn `to - 1` belongs to, plus `reach` turns for the
 * tool results of its calls. A response's rows are consecutive, so only its neighbours are read.
 */
function responseBounds(input: { path: string; index: TurnIndex; from: number; to: number; reach: number }): {
    first: number;
    stop: number;
} {
    const { path, index, from, to, reach } = input;
    const total = index.turnOffsets.length;
    let first = from;
    const head = responseIdAt(path, index, from);
    while (head !== null && first > 0 && responseIdAt(path, index, first - 1) === head) {
        first -= 1;
    }

    let end = to;
    const tail = to - 1 === from ? head : responseIdAt(path, index, to - 1);
    while (tail !== null && end < total && responseIdAt(path, index, end) === tail) {
        end += 1;
    }

    return { first, stop: Math.min(total, end + reach) };
}

/** Whether a provider's native session file is read by turn through this index: its driver's transcript facts. */
export function pagesByTurnIndex(provider: TranscriptProvider): boolean {
    return harnessDriver(provider).parts.transcript.pagesByTurnIndex;
}

/** Whether a transcript is read through the turn index: a plain native session file of a provider that pages by it. */
export function usesTurnIndex(resolved: ResolvedTranscript): boolean {
    return (
        pagesByTurnIndex(resolved.provider) && resolved.source === "native" && (resolved.extraFiles?.length ?? 0) === 0
    );
}

/** The current index when `resolved` is a plain Claude session file large enough to have one. */
export function turnIndexOfTranscript(resolved: ResolvedTranscript, options: TurnIndexOptions = {}): TurnIndex | null {
    if (!usesTurnIndex(resolved)) {
        return null;
    }

    try {
        return turnIndexFor(resolved.filePath, options);
    } catch (error) {
        logger.debug({ error, path: resolved.filePath }, "transcript turn index unavailable");
        options.onError?.(error);
        return null;
    }
}

function sparseIndexedTurns(path: string, index: TurnIndex, requested: number[]): TranscriptTurn[] | null {
    const turns: TranscriptTurn[] = [];
    for (const position of pickTurnIndices(requested, index.turnOffsets.length)) {
        const turn = indexedTurnAt(path, index, position);
        if (!turn) {
            return null;
        }

        turns.push({ ...turn, index: position });
    }
    return turns;
}

/**
 * The envelope `transcriptEnvelope` would return, read through the turn index. Null when the file is
 * small, not a plain Claude session file, or the index disagrees with the lines it points at.
 */
/**
 * Turns `offset` to `offset + limit` exactly as the full parse builds them, reading their lines plus the reach their
 * tool results get (as in `indexedTurnAt`), not the rest of the file. Null when the lines disagree with the index.
 */
function indexedPageTurns(input: {
    path: string;
    index: TurnIndex;
    offset: number;
    limit: number;
}): TranscriptTurn[] | null {
    const { path, index, offset, limit } = input;
    const total = index.turnOffsets.length;
    const to = Math.min(total, offset + limit);
    const { first, stop: stopAt } = responseBounds({ path, index, from: offset, to, reach: MAX_RESULT_REACH });
    const start = index.turnOffsets[first];
    const stop = stopAt < total ? index.turnOffsets[stopAt] : index.indexedBytes;
    const messages: ConversationMessage[] = [];
    for (const { line } of linesOf(readRange(path, start, stop), start)) {
        const message = messageOfLine(line);
        if (message) {
            messages.push(message);
        }
    }
    const tail = claudeMessagesToTurns(messages);
    if (tail.length !== stopAt - first) {
        logger.debug({ path, expected: stopAt - first, got: tail.length }, "turn index mismatch");
        discardMismatched(index);
        return null;
    }

    return tail.slice(offset - first, to - first);
}

/** A build with no cap: an explicit read of a whole session (insights, a period of it), still one page in memory. */
export const UNCAPPED_BUILD: IndexBuildBudget = { ms: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY };

export class TurnIndexMismatchError extends Error {}

/**
 * Every turn of a session through its finished index, `pageTurns` at a time, so a fold over a multi-GB session holds
 * one page and never the whole transcript. Null when the transcript has no index (small, another provider) or the
 * build is not finished; a page whose lines disagree with the index throws.
 */
export function indexedTurnPages(
    resolved: ResolvedTranscript,
    pageTurns: number,
    options: TurnIndexOptions = {}
): Iterable<TranscriptTurn[]> | null {
    const index = turnIndexOfTranscript(resolved, options);
    if (!index) {
        return null;
    }

    return (function* pages(): Generator<TranscriptTurn[]> {
        for (let offset = 0; offset < index.turnOffsets.length; offset += pageTurns) {
            const page = indexedPageTurns({ path: resolved.filePath, index, offset, limit: pageTurns });
            if (!page) {
                throw new TurnIndexMismatchError(
                    `The turn index of ${resolved.filePath} disagrees with its lines at turn ${offset}`
                );
            }

            yield page;
        }
    })();
}

/**
 * The turns whose time is within [sinceMs, untilMs], with their session-wide index, read through the index's saved turn
 * times: only the pages between the first and the last such turn are parsed. Null when the transcript has no finished
 * index, the index keeps no turn times, or a page disagrees with the index.
 */
export function indexedTurnsWithin(
    resolved: ResolvedTranscript,
    range: { sinceMs: number; untilMs: number },
    options: TurnIndexOptions = {}
): { turn: TranscriptTurn; index: number }[] | null {
    const index = turnIndexOfTranscript(resolved, options);
    const ats = index?.turnAts;
    if (!index || !ats || ats.length !== index.turnOffsets.length) {
        return null;
    }

    const inside = (at: number | null | undefined): boolean =>
        typeof at === "number" && at >= range.sinceMs && at <= range.untilMs;
    const first = ats.findIndex(inside);
    if (first === -1) {
        return [];
    }

    const last = ats.findLastIndex(inside);
    const found: { turn: TranscriptTurn; index: number }[] = [];
    for (let offset = first; offset <= last; offset += WITHIN_PAGE_TURNS) {
        const limit = Math.min(WITHIN_PAGE_TURNS, last - offset + 1);
        const page = indexedPageTurns({ path: resolved.filePath, index, offset, limit });
        if (!page) {
            return null;
        }

        for (const [k, turn] of page.entries()) {
            if (inside(ats[offset + k])) {
                found.push({ turn, index: offset + k });
            }
        }
    }

    return found;
}

/**
 * Turns per page of a period read. Measured 2026-12-09 on one day of a 2.2 GB session (5 interleaved runs, medians):
 * 1000 turns took 246 ms at 648 MB RSS, 200 took 259 ms at 423 MB, and 100 took 286 ms at 402 MB. The answer is the
 * same for every size since a page reads whole responses (`responseBounds`).
 */
const WITHIN_PAGE_TURNS = 200;

export function indexedClaudeEnvelope(
    resolved: ResolvedTranscript,
    opts: SliceOptions = {},
    options: TurnIndexOptions = {}
): TranscriptEnvelope | null {
    const index = turnIndexOfTranscript(resolved, options);
    if (!index) {
        return null;
    }

    const total = index.turnOffsets.length;
    if (opts.turns) {
        const turns = sparseIndexedTurns(resolved.filePath, index, opts.turns);
        if (!turns) {
            return null;
        }

        return {
            provider: resolved.provider,
            sessionId: resolved.sessionId,
            filePath: resolved.filePath,
            byteSize: statSync(resolved.filePath).size,
            ...sparseSliceOf(
                turns.map((turn) => turn.index ?? 0),
                total
            ),
            turns,
            totals: { ...index.totals },
            terminated: index.terminated,
            turnCount: total,
        };
    }

    const limit = opts.limit ?? DEFAULT_TURN_LIMIT;
    const offset = opts.offset ?? Math.max(0, total - limit);
    let turns: TranscriptTurn[] = [];
    if (offset < total) {
        const page = indexedPageTurns({ path: resolved.filePath, index, offset, limit });
        if (!page) {
            return null;
        }

        turns = page;
    }
    // Same arithmetic as `sliceTurns`, so both paths agree even past the end.
    const nextOffset = offset + turns.length;
    return {
        provider: resolved.provider,
        sessionId: resolved.sessionId,
        filePath: resolved.filePath,
        byteSize: statSync(resolved.filePath).size,
        truncated: nextOffset < total || offset > 0,
        nextOffset,
        turns,
        totals: { ...index.totals },
        terminated: index.terminated,
        turnCount: total,
    };
}
