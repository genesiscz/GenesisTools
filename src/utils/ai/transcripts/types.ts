import type { AccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { detachedCopy, sliceWhole } from "@genesiscz/utils/string";
import type { PromptPart } from "./prompt-parts";

export type TranscriptProvider = AccountProviderAlias;

export type TranscriptRole = "user" | "assistant" | "system";

export interface TranscriptTool {
    id: string;
    name: string;
    /** Short preview (path, command, pattern). Not the full args blob. */
    inputPreview: string;
    result: string | null;
    isError: boolean;
    /** Process exit status when the tool ran a command. */
    exitCode?: number;
    /** Length of the full output before `clipResult`, so a reader knows what was cut. */
    resultChars?: number;
}

/** Tokens of the one model call that produced a turn. */
export interface TranscriptUsage {
    inputTokens?: number;
    cacheReadTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
}

/** A terminal event of the transcript, carried by a `system` turn. */
export type TranscriptEvent =
    | { kind: "end"; stopReason: string; costUsd?: number }
    | { kind: "error"; message: string }
    | { kind: "turn.started"; turn: number };

export interface TranscriptTurn {
    id: string;
    role: TranscriptRole;
    at: string | null;
    text: string;
    tools: TranscriptTool[];
    /** Coalesced thinking of this model call. */
    reasoning?: string;
    usage?: TranscriptUsage;
    /** Only on `system` turns that carry a terminal event. */
    event?: TranscriptEvent;
    /** 1-based model-call index inside one worker turn file. */
    step?: number;
    /** 0-based position in the whole transcript; set only on the turns of a sparse (`turns`) envelope. */
    index?: number;
    /**
     * A user turn that holds more than the user's plain words (a peer's message, a task result, an Esc
     * marker, a reminder), split in order. Absent on an ordinary prompt; `text` stays as it always was.
     */
    parts?: PromptPart[];
}

export interface TranscriptTotals extends TranscriptUsage {
    modelCalls: number;
    costUsd?: number;
}

export interface TranscriptEnvelope {
    provider: TranscriptProvider;
    sessionId: string;
    filePath: string;
    byteSize: number;
    truncated: boolean;
    nextOffset: number;
    turns: TranscriptTurn[];
    /** Summed over EVERY turn of the transcript, not only the slice returned. */
    totals?: TranscriptTotals;
    /** How the transcript ended, from its last terminal event; null while it is still running. */
    terminated?: "end" | "error" | null;
    /**
     * Turns in the whole transcript, so a window can tell whether it reaches the latest turn
     * (`nextOffset === turnCount`). `truncated` cannot say that: any offset above 0 sets it.
     */
    turnCount?: number;
    /**
     * `"tail"`: a bounded read of the newest turns (`transcriptTailEnvelope`). It has no session-wide position, so
     * `turnCount` and `totals` are absent and `nextOffset` counts only `turns`; never page or follow from it.
     * `"building"`: an empty page of a large session whose turn index is not finished yet (each read adds a capped
     * part of it); ask again later.
     */
    window?: "tail" | "building";
}

export function totalsOf(turns: readonly TranscriptTurn[]): TranscriptTotals {
    const totals: TranscriptTotals = { modelCalls: 0 };
    const add = (key: keyof TranscriptUsage, value: number | undefined) => {
        if (value !== undefined) {
            totals[key] = (totals[key] ?? 0) + value;
        }
    };

    for (const turn of turns) {
        if (turn.usage) {
            totals.modelCalls += 1;
            add("inputTokens", turn.usage.inputTokens);
            add("cacheReadTokens", turn.usage.cacheReadTokens);
            add("outputTokens", turn.usage.outputTokens);
            add("reasoningTokens", turn.usage.reasoningTokens);
        }

        if (turn.event?.kind === "end" && turn.event.costUsd !== undefined) {
            totals.costUsd = (totals.costUsd ?? 0) + turn.event.costUsd;
        }
    }

    return totals;
}

/**
 * How the transcript ended, or null while it is still running.
 *
 * ONLY the last turn decides. A worker session is a CHAIN of turn files, so
 * turn 1's `end` sits in the middle of the array while turn 2 is still being
 * written. Scanning the whole history backward found that older terminal event
 * and reported a live turn as finished, which made follow mode abort at once
 * and made line renderers emit a growing turn as settled (PR #364 review).
 */
export function terminatedOf(turns: readonly TranscriptTurn[]): "end" | "error" | null {
    const event = turns.at(-1)?.event;
    if (event?.kind === "end" || event?.kind === "error") {
        return event.kind;
    }

    return null;
}

export interface SliceOptions {
    offset?: number;
    limit?: number;
    /** Exactly these 0-based turns (a search hit list); `offset` and `limit` are ignored. */
    turns?: number[];
}

export const DEFAULT_TURN_LIMIT = 80;
export const DEFAULT_RESULT_CHARS = 2000;

/** The requested turn positions that exist in a transcript of `total` turns, ascending and unique. */
export function pickTurnIndices(requested: readonly number[], total: number): number[] {
    const valid = requested.filter((index) => Number.isInteger(index) && index >= 0 && index < total);
    return [...new Set(valid)].sort((a, b) => a - b);
}

/** A sparse slice: `nextOffset` is one past the last returned turn, `truncated` whether any turn was left out. */
export function sparseSliceOf(picked: readonly number[], total: number): { truncated: boolean; nextOffset: number } {
    return { truncated: picked.length < total, nextOffset: (picked.at(-1) ?? -1) + 1 };
}

export function sliceTurns(
    turns: TranscriptTurn[],
    opts: SliceOptions = {}
): { turns: TranscriptTurn[]; truncated: boolean; nextOffset: number; offset: number } {
    if (opts.turns) {
        const picked = pickTurnIndices(opts.turns, turns.length);
        return {
            turns: picked.map((index) => ({ ...turns[index], index })),
            ...sparseSliceOf(picked, turns.length),
            offset: picked[0] ?? 0,
        };
    }

    const limit = opts.limit ?? DEFAULT_TURN_LIMIT;
    const offset = opts.offset ?? Math.max(0, turns.length - limit);
    const sliced = turns.slice(offset, offset + limit);
    const nextOffset = offset + sliced.length;
    return {
        turns: sliced,
        truncated: nextOffset < turns.length || offset > 0,
        nextOffset,
        offset,
    };
}

export function clipResult(text: string, max = DEFAULT_RESULT_CHARS): string {
    if (text.length <= max) {
        return text;
    }
    // A copy: turns are kept (caches, live follows), and a slice would keep the whole output alive.
    return detachedCopy(`${sliceWhole(text, max - 1)}…`);
}

/** The widest epoch a JS Date accepts; beyond it `toISOString()` throws RangeError. */
export const MAX_EPOCH_MS = 8.64e15;

/**
 * ISO-8601 for a transcript record's clock, or null when it is unusable. An
 * unguarded `toISOString()` on a corrupt number throws out of the converter and
 * abandons every remaining line of the file (PR #341 review round 4, t1).
 */
export function isoFromRecordTimestamp(timestamp: unknown): string | null {
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
        return null;
    }

    const ms = timestamp * (timestamp < 1e12 ? 1000 : 1);
    if (ms <= 0 || ms > MAX_EPOCH_MS) {
        return null;
    }

    return new Date(ms).toISOString();
}
