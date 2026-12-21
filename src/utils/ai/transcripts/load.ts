import { statSync } from "node:fs";
import { harnessDriver } from "@genesiscz/utils/ai/providers/harness-index";
import { readLastLines } from "@genesiscz/utils/fs/read-lines";
import type { TranscriptParser } from "@genesiscz/utils/harness/parts";
import { logger } from "@genesiscz/utils/logger";
import type { ResolvedTranscript } from "./resolve";
import {
    DEFAULT_BUILD_BUDGET,
    INDEX_MIN_BYTES,
    type IndexBuildBudget,
    indexedClaudeEnvelope,
    indexedTurnPages,
    indexedTurnsWithin,
    UNCAPPED_BUILD,
    usesTurnIndex,
} from "./turn-index";
import {
    DEFAULT_TURN_LIMIT,
    type SliceOptions,
    sliceTurns,
    type TranscriptEnvelope,
    type TranscriptProvider,
    type TranscriptTurn,
    terminatedOf,
    totalsOf,
} from "./types";

/** The transcript parser of a provider: its harness driver's `parse` part, loaded on first use. */
export async function transcriptParser(provider: TranscriptProvider): Promise<TranscriptParser> {
    return harnessDriver(provider).parts.parse();
}

async function turnsFromFile(resolved: ResolvedTranscript, path: string, index = 1): Promise<TranscriptTurn[]> {
    return (await transcriptParser(resolved.provider)).fromFile(resolved, path, index);
}

/** Every turn of the transcript by a full parse, earlier chain files first; the array index is the global turn index. */
export async function allTranscriptTurns(resolved: ResolvedTranscript): Promise<TranscriptTurn[]> {
    const files = [...(resolved.extraFiles ?? []), resolved.filePath];
    const turns: TranscriptTurn[] = [];
    for (const [index, file] of files.entries()) {
        turns.push(...(await turnsFromFile(resolved, file, index + 1)));
    }
    return turns;
}

/** Tail windows a bounded read tries, smallest first (the widget's tail reply reads the same sizes). */
const TAIL_WINDOWS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024] as const;

/** A Claude session this large is read through its turn index or a tail window, never by a whole parse in a read. */
export const FULL_PARSE_MAX_BYTES = 256 * 1024 * 1024;

/** Turns per page of `transcriptTurnPages`: 500 kept the 2.2 GB session's fold at 1.1 GB RSS, 2000 at 2.0 GB. */
const FOLD_PAGE_TURNS = 500;

/** Refuses the whole parse of a large session: it would hold the whole file and all its turns (11 GB for 2.2 GB). */
function refuseWholeParse(resolved: ResolvedTranscript, why: string): void {
    const size = transcriptByteSize(resolved);
    if (size >= FULL_PARSE_MAX_BYTES) {
        throw new Error(
            `${resolved.filePath} (${size} bytes) cannot be read by its turn index (${why}), and a whole parse of it is refused`
        );
    }
}

/**
 * Every turn of a transcript, a page at a time, for a fold that needs them all (session insights). A large Claude
 * session is read through its turn index, built here without a cap (one page in memory at a time); anything else is
 * one page of the whole parse.
 */
export async function* transcriptTurnPages(resolved: ResolvedTranscript): AsyncGenerator<TranscriptTurn[]> {
    if (usesTurnIndex(resolved) && transcriptByteSize(resolved) >= INDEX_MIN_BYTES) {
        const pages = indexedTurnPages(resolved, FOLD_PAGE_TURNS, { budget: UNCAPPED_BUILD });
        if (pages) {
            yield* pages;
            return;
        }

        refuseWholeParse(resolved, "no finished index");
    }

    yield await allTranscriptTurns(resolved);
}

/**
 * The turns of a transcript with their session-wide index, for a caller that keeps only those in [since, until] (the
 * timeline's session detail, a hot path). A large Claude session parses only the pages of that period, found by the
 * index's turn times; anything else is the whole parse, every turn returned, and the caller filters. One call builds
 * the index within `budget` (the hot path's by default). A session too large to parse whole whose index is not
 * finished answers `pending` with no turn, and the next call goes on building it.
 */
export async function transcriptTurnsWithin(
    resolved: ResolvedTranscript,
    range: { since: Date; until: Date },
    { budget = DEFAULT_BUILD_BUDGET }: { budget?: IndexBuildBudget } = {}
): Promise<{ turns: { turn: TranscriptTurn; index: number }[]; pending: boolean }> {
    if (usesTurnIndex(resolved) && transcriptByteSize(resolved) >= INDEX_MIN_BYTES) {
        const found = indexedTurnsWithin(
            resolved,
            { sinceMs: range.since.getTime(), untilMs: range.until.getTime() },
            { budget }
        );
        if (found) {
            return { turns: found, pending: false };
        }

        if (transcriptByteSize(resolved) >= FULL_PARSE_MAX_BYTES) {
            logger.info(
                { file: resolved.filePath, budget },
                "transcript period: no finished turn index with turn times yet, so no turn is read instead of a whole parse"
            );
            return { turns: [], pending: true };
        }
    }

    return { turns: (await allTranscriptTurns(resolved)).map((turn, index) => ({ turn, index })), pending: false };
}

/**
 * Turns `[offset, offset + limit)` of a transcript with their session-wide position (no `offset`: the newest `limit`),
 * for a caller that reads the newest turns and widens the page until it holds what it needs (the handoff composer). A
 * large Claude session reads the page through its turn index, built here without a cap; anything else is the whole
 * parse, every turn, at offset 0.
 */
export async function transcriptTurnPage(
    resolved: ResolvedTranscript,
    opts: { offset?: number; limit: number }
): Promise<{ turns: TranscriptTurn[]; offset: number; total: number }> {
    if (usesTurnIndex(resolved) && transcriptByteSize(resolved) >= INDEX_MIN_BYTES) {
        const page = indexedClaudeEnvelope(resolved, opts, { budget: UNCAPPED_BUILD });
        if (page?.turnCount !== undefined) {
            return { turns: page.turns, offset: page.nextOffset - page.turns.length, total: page.turnCount };
        }

        refuseWholeParse(resolved, "no finished index");
    }

    const turns = await allTranscriptTurns(resolved);
    return { turns, offset: 0, total: turns.length };
}

export interface EnvelopeReadOptions {
    /**
     * A tail request (no offset, no turn list) on a transcript without a turn index reads only the end of its file
     * (`transcriptTailEnvelope`) once the file is `tailMinBytes` or more. For a caller that shows the newest turns and
     * never pages by session-wide offset: the phone gateway. The hub's paging and live follow need those offsets, so
     * they leave it off and keep the full parse a transcript without an index needs for them.
     */
    boundedTail?: boolean;
    /** Below this a full parse is cheap and exact (`INDEX_MIN_BYTES`, about 35 ms). */
    tailMinBytes?: number;
    /**
     * Never read or build the Claude turn index (`indexedClaudeEnvelope`). For a caller with a deadline that pages by
     * no session-wide offset (the inbox): a missing or stale index on a 2.2 GB transcript took more than 60 s and
     * 11 GB to rebuild (2026-12-09), so a call killed at its deadline started the rebuild over every time.
     */
    skipTurnIndex?: boolean;
    tailWindows?: readonly number[];
}

export async function transcriptEnvelope(
    resolved: ResolvedTranscript,
    opts: SliceOptions = {},
    read: EnvelopeReadOptions = {}
): Promise<TranscriptEnvelope> {
    // A large Claude session reads only the lines of the requested turns (turn-index.ts); null
    // means small file, other provider, or an index that disagreed: fall through to the full parse.
    const indexed = read.skipTurnIndex ? null : indexedClaudeEnvelope(resolved, opts);
    if (indexed) {
        return indexed;
    }

    // A large Claude session whose index is still being built (each call adds a capped part) is never parsed whole
    // here: that is a hot path, and a whole parse of a 2.2 GB session took over 60 s and 11 GB (2026-12-09).
    const large = usesTurnIndex(resolved) && transcriptByteSize(resolved) >= FULL_PARSE_MAX_BYTES;

    if ((read.boundedTail || large) && opts.offset === undefined && !opts.turns) {
        const tail = await transcriptTailEnvelope(resolved, opts.limit ?? DEFAULT_TURN_LIMIT, read);
        if (tail) {
            return tail;
        }
    }

    if (large) {
        logger.info(
            { file: resolved.filePath, offset: opts.offset, turns: opts.turns?.length },
            "transcript: the turn index is still being built, so this page is empty instead of a whole parse"
        );
        return {
            provider: resolved.provider,
            sessionId: resolved.sessionId,
            filePath: resolved.filePath,
            byteSize: transcriptByteSize(resolved),
            truncated: true,
            nextOffset: opts.offset ?? 0,
            turns: [],
            terminated: null,
            window: "building",
        };
    }

    return (await keptSnapshot(resolved))(opts);
}

/** Transcripts kept parsed between page requests; a parse holds every turn (about 17 MB for a 163 MB rollout). */
const SNAPSHOT_FILES = 4;
/** A transcript nobody paged for this long is dropped, so an idle server holds no parsed session. */
const SNAPSHOT_IDLE_MS = 60_000;

interface KeptSnapshot {
    /** Every file of the transcript as it was before the parse: path, inode, size and mtime. */
    stamp: string;
    page: (opts?: SliceOptions) => TranscriptEnvelope;
    lastUsed: number;
}

const snapshots = new Map<string, KeptSnapshot>();
let snapshotSweep: ReturnType<typeof setTimeout> | null = null;

function scheduleSnapshotSweep(): void {
    if (snapshotSweep) {
        return;
    }

    snapshotSweep = setTimeout(() => {
        snapshotSweep = null;
        const now = Date.now();

        for (const [key, kept] of snapshots) {
            if (now - kept.lastUsed > SNAPSHOT_IDLE_MS) {
                snapshots.delete(key);
            }
        }

        if (snapshots.size > 0) {
            scheduleSnapshotSweep();
        }
    }, SNAPSHOT_IDLE_MS);
    // Never what keeps a process alive.
    snapshotSweep.unref?.();
}

/** The identity of every file of the transcript; null when one cannot be read (the caller then parses, uncached). */
function transcriptStamp(resolved: ResolvedTranscript): string | null {
    try {
        return [...(resolved.extraFiles ?? []), resolved.filePath]
            .map((path) => {
                const stat = statSync(path);
                return `${path}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
            })
            .join("|");
    } catch (error) {
        logger.debug({ error, file: resolved.filePath }, "transcript snapshot: a file could not be stat'ed; not kept");
        return null;
    }
}

/**
 * The parse of a transcript without a turn index, kept while its files do not change. The hub's Session Details pages
 * one session again and again (the newest turns, "Load earlier", a refresh) and pages by the session-wide `turnCount`
 * and `nextOffset`, so every page used to parse the whole transcript; now only the first one does, and any write (size,
 * mtime or inode) parses it again. The stamp is read before the parse, so a write during it is seen on the next call.
 */
async function keptSnapshot(resolved: ResolvedTranscript): Promise<(opts?: SliceOptions) => TranscriptEnvelope> {
    const key = `${resolved.provider}:${resolved.source}:${resolved.filePath}`;
    const stamp = transcriptStamp(resolved);
    const kept = snapshots.get(key);

    if (stamp && kept?.stamp === stamp) {
        kept.lastUsed = Date.now();
        snapshots.delete(key);
        snapshots.set(key, kept);
        return kept.page;
    }

    const page = await transcriptSnapshot(resolved);

    if (stamp) {
        snapshots.delete(key);
        snapshots.set(key, { stamp, page, lastUsed: Date.now() });

        if (snapshots.size > SNAPSHOT_FILES) {
            const oldest = snapshots.keys().next().value;

            if (oldest !== undefined) {
                snapshots.delete(oldest);
            }
        }

        scheduleSnapshotSweep();
    }

    return page;
}

/**
 * The newest `limit` turns, from growing windows of the end of the transcript's last file, parsed by its provider's
 * reader (`TranscriptParser.fromLines`), so a large transcript without a turn index costs a window and not a parse of
 * every turn. The first turn of a window may have started before it, so a window must hold one turn more than asked.
 *
 * A window knows no session-wide position: the envelope says `window: "tail"`, has no `turnCount` and no `totals`,
 * and its `nextOffset` counts only the returned turns. Null, for the full parse, when the file is small, or no window
 * short of the whole file holds enough turns (a chain whose last file is short, turns longer than the window).
 */
export async function transcriptTailEnvelope(
    resolved: ResolvedTranscript,
    limit: number,
    {
        tailMinBytes = INDEX_MIN_BYTES,
        tailWindows = TAIL_WINDOWS,
        since,
        incomplete = false,
    }: EnvelopeReadOptions & {
        /** Every turn at or after this time (epoch ms) instead of the newest `limit`: a window counts once it reaches back past it. */
        since?: number;
        /**
         * When no window holds the page, return the turns of the largest window instead of null, so the caller never
         * parses the whole transcript: `turns` can be fewer than `limit` (also none), and the first one can have
         * started before the window. A file below `tailMinBytes` is still null.
         */
        incomplete?: boolean;
    } = {}
): Promise<TranscriptEnvelope | null> {
    const size = transcriptByteSize(resolved);

    if (size < tailMinBytes) {
        return null;
    }

    const parser = await transcriptParser(resolved.provider);
    let widest: TranscriptTurn[] | null = null;
    const tailOf = (turns: TranscriptTurn[]): TranscriptEnvelope => ({
        provider: resolved.provider,
        sessionId: resolved.sessionId,
        filePath: resolved.filePath,
        byteSize: size,
        truncated: true,
        nextOffset: turns.length,
        turns,
        terminated: terminatedOf(turns),
        window: "tail",
    });

    for (const bytes of tailWindows) {
        let read: ReturnType<typeof readLastLines>;

        try {
            read = readLastLines(resolved.filePath, { maxBytes: bytes });
        } catch (error) {
            logger.debug({ error, file: resolved.filePath }, "transcript tail: the file could not be read");
            return null;
        }

        // The window reached the start of the file: the full parse reads as much and knows every position. With
        // earlier files in the chain it reads far more, so a caller that wants no full parse keeps this file's turns.
        if (read.wholeFile) {
            if (incomplete && resolved.extraFiles?.length) {
                return tailOf(parser.fromLines(resolved, read.lines).slice(-limit));
            }

            return null;
        }

        const turns = parser.fromLines(resolved, read.lines);
        widest = turns;
        const page =
            since === undefined ? (turns.length > limit ? turns.slice(-limit) : null) : turnsSince(turns, since);

        if (page) {
            logger.debug(
                { file: resolved.filePath, bytes, size, lines: read.lines.length, turns: page.length },
                "transcript tail: read a window instead of the whole transcript"
            );
            return tailOf(page);
        }
    }

    if (incomplete && widest !== null) {
        logger.warn(
            { file: resolved.filePath, size, limit, windows: tailWindows, turns: widest.length },
            "transcript tail: no window held the page; returning what the largest window holds, older turns are left out"
        );
        return tailOf(widest.slice(-limit));
    }

    logger.debug(
        { file: resolved.filePath, size, limit, windows: tailWindows },
        "transcript tail: no window held the page; parsing the whole transcript"
    );
    return null;
}

/**
 * The turns at or after `since` when the window reaches back past it: a turn older than `since` stands after the
 * window's first turn (which may have started before the window). Null when the window does not reach that far.
 */
function turnsSince(turns: readonly TranscriptTurn[], since: number): TranscriptTurn[] | null {
    for (let index = turns.length - 1; index > 0; index--) {
        const at = turns[index]?.at;

        if (at && Date.parse(at) < since) {
            return turns.slice(index + 1);
        }
    }

    return null;
}

/** The transcript's bytes on disk, its extra files included; 0 when a file cannot be read. No parse. */
export function transcriptByteSize(resolved: ResolvedTranscript): number {
    try {
        let size = statSync(resolved.filePath).size;

        for (const extra of resolved.extraFiles ?? []) {
            size += statSync(extra).size;
        }

        return size;
    } catch (error) {
        logger.debug({ error, file: resolved.filePath }, "transcript size: a file could not be read");
        return 0;
    }
}

/** One caller-owned parse for a catch-up drain; discarded before the next file-growth wake. */
export async function transcriptSnapshot(
    resolved: ResolvedTranscript
): Promise<(opts?: SliceOptions) => TranscriptEnvelope> {
    const turns = await allTranscriptTurns(resolved);
    const totals = totalsOf(turns);
    const terminated = terminatedOf(turns);
    const byteSize = transcriptByteSize(resolved);
    return (opts = {}) => {
        const sliced = sliceTurns(turns, opts);
        return {
            provider: resolved.provider,
            sessionId: resolved.sessionId,
            filePath: resolved.filePath,
            byteSize,
            truncated: sliced.truncated,
            nextOffset: sliced.nextOffset,
            turns: sliced.turns,
            totals,
            terminated,
            turnCount: turns.length,
        };
    };
}
