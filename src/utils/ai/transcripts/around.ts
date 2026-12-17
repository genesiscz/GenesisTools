import type { TranscriptAnchor } from "@genesiscz/utils/agent/source-anchor";
import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import type { WindowContext } from "@genesiscz/utils/agent-sessions/types";

import { isAccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { harnessDriver } from "@genesiscz/utils/ai/providers/harness-index";

import { logger } from "@genesiscz/utils/logger";

import { readTailWindow } from "./native-scan";
import { parseTranscriptLine } from "./parse-line";
import type { ResolvedTranscript } from "./resolve";
import { isoFromRecordTimestamp, type TranscriptTurn } from "./types";

export interface TranscriptAround {
    status: "native" | "receipt-time" | "native-not-found" | "unanchored" | "unsupported";
    detail: string;
    before: TranscriptTurn[];
    around: TranscriptTurn[];
    after: TranscriptTurn[];
    bytesRead: number;
    fileSize: number;
    truncated: boolean;
    skippedLines: number;
    anchorOffset?: number;
}

interface LocatedRecord {
    gapBefore: boolean;
    offset: number;
    value: Record<string, unknown>;
    at: number | null;
}
const DEFAULT_BYTES = 2 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_WINDOW_BYTES = 256 * 1024;
const MAX_RECORDS = 100;

function findNativeRecord({
    rows,
    anchor,
}: {
    rows: LocatedRecord[];
    anchor: Extract<TranscriptAnchor, { kind: "native" }>;
}): number {
    const anchorsOf = resolveHistoryProvider(anchor.provider).reader.rowAnchors();
    for (const [index, { value: row, gapBefore }] of rows.entries()) {
        const { messageIds, toolCallIds, turnIds } = anchorsOf(row, gapBefore);
        // Every supplied identity must be supported at this record. A broad turn match cannot
        // substitute for a missing tool/message ID, and contradictory enclosing turns are rejected.
        if (
            (!anchor.toolCallId || toolCallIds.includes(anchor.toolCallId)) &&
            (!anchor.messageId || messageIds.includes(anchor.messageId)) &&
            (!anchor.turnId || (turnIds.length > 0 && turnIds.every((id) => id === anchor.turnId)))
        ) {
            return index;
        }
    }
    return -1;
}

function turns({
    records,
    resolved,
    toolCallId,
    context,
}: {
    records: LocatedRecord[];
    resolved: ResolvedTranscript;
    toolCallId?: string;
    context: WindowContext;
}): { turns: TranscriptTurn[]; truncated: boolean } {
    const values = records.map((item) => item.value);
    const result = resolveHistoryProvider(resolved.provider).reader.windowTurns(values, context);
    const truncated = result.some(
        (turn) => turn.text.length > 8_000 || (turn.reasoning?.length ?? 0) > 2_000 || turn.tools.length > 12
    );
    return {
        truncated,
        turns: result.map((turn) => ({
            ...turn,
            // This is presentation identity within a byte window, never a native source ID.
            id: `${records[0]?.offset ?? 0}:${turn.id}`,
            text: turn.text.slice(0, 8_000),
            reasoning: turn.reasoning?.slice(0, 2_000),
            tools:
                toolCallId && turn.tools.length > 12
                    ? [
                          ...turn.tools.filter((tool) => tool.id === toolCallId),
                          ...turn.tools.filter((tool) => tool.id !== toolCallId),
                      ].slice(0, 12)
                    : turn.tools.slice(0, 12),
        })),
    };
}

/** Reads a bounded, complete-line tail window. It never builds a whole-file index or normalizes ordinal IDs as anchors. */
export function transcriptAround({
    resolved,
    anchor,
    maxBytes = DEFAULT_BYTES,
    radius = 40,
    before: beforeCount = 2,
    after: afterCount = 2,
    signal,
}: {
    resolved: ResolvedTranscript;
    anchor: TranscriptAnchor;
    maxBytes?: number;
    radius?: number;
    before?: number;
    after?: number;
    signal?: AbortSignal;
}): TranscriptAround {
    for (const count of [beforeCount, afterCount]) {
        if (!Number.isInteger(count) || count < 0 || count > 10) {
            throw new Error("Context before/after counts must be integers between 0 and 10");
        }
    }
    const result: TranscriptAround = {
        status: "unanchored",
        detail: "No source session or native anchor was recorded.",
        before: [],
        around: [],
        after: [],
        bytesRead: 0,
        fileSize: 0,
        truncated: false,
        skippedLines: 0,
    };
    signal?.throwIfAborted();
    if (anchor.kind === "unanchored") {
        return result;
    }
    if (anchor.provider !== resolved.provider || anchor.sessionId !== resolved.sessionId) {
        throw new Error("The receipt and transcript have different provider/session identities");
    }
    if (resolved.source !== "native" || !isAccountProviderAlias(resolved.provider)) {
        return {
            ...result,
            status: "unsupported",
            detail: "Receipt context currently supports native Claude, Codex and Grok transcripts.",
        };
    }
    const budget = Math.max(1, Math.min(8 * 1024 * 1024, Math.floor(maxBytes)));
    // A `.jsonl.zst` rollout is windowed over its decompressed content; `size` and offsets count those bytes.
    const { buffer, start, size } = readTailWindow(resolved.filePath, budget);
    result.bytesRead = buffer.length;
    result.fileSize = size;
    result.truncated = start > 0;
    let cursor = start > 0 ? buffer.indexOf(10) + 1 : 0;
    if (start > 0 && cursor === 0) {
        result.skippedLines += 1;
        cursor = buffer.length;
    }
    const rows: LocatedRecord[] = [];
    const windowRow = resolveHistoryProvider(resolved.provider).reader.windowRow;
    let gapBefore = false;
    while (cursor < buffer.length) {
        signal?.throwIfAborted();
        const end = buffer.indexOf(10, cursor);
        if (end < 0) {
            result.skippedLines += 1;
            break;
        }
        const long = end - cursor > MAX_LINE_BYTES;
        // A line too long to read whole still counts as skipped, but the reader keeps what a neighbouring turn needs
        // of it (a Claude response's usage belongs on its first row with its last row's figures).
        const value = long
            ? windowRow(buffer.subarray(cursor, end))
            : parseTranscriptLine(buffer.toString("utf8", cursor, end));
        if (long) {
            result.skippedLines += 1;
        }

        if (value) {
            const rawAt = value.timestamp;
            const at =
                typeof rawAt === "number"
                    ? Date.parse(isoFromRecordTimestamp(rawAt) ?? "")
                    : typeof rawAt === "string"
                      ? Date.parse(rawAt)
                      : NaN;
            rows.push({ offset: start + cursor, value, at: Number.isFinite(at) ? at : null, gapBefore });
            gapBefore = false;
        } else {
            gapBefore = true;
            if (!long) {
                result.skippedLines += 1;
            }
        }
        cursor = end + 1;
    }
    let selected = anchor.kind === "native" ? findNativeRecord({ rows, anchor }) : -1;
    const exact = selected >= 0;
    if (selected < 0) {
        let distance = Infinity;
        for (const [index, row] of rows.entries()) {
            if (row.at !== null && Math.abs(row.at - anchor.receivedAt) < distance) {
                selected = index;
                distance = Math.abs(row.at - anchor.receivedAt);
            }
        }
    }
    result.status = exact ? "native" : anchor.kind === "native" ? "native-not-found" : "receipt-time";
    result.detail = exact
        ? "Matched all supplied native source IDs."
        : anchor.kind === "native"
          ? "Not all supplied native source IDs could be verified in the scanned window. Nearby receipt-time context is shown when available."
          : "No native source ID was supplied. This is the nearest recorded time within the scanned window, not an exact message match.";
    if (selected >= 0) {
        const count = Math.min(MAX_RECORDS, Math.max(1, Math.floor(radius)));
        const anchorRow = rows[selected];
        const before = rows
            .slice(Math.max(0, selected - count), selected)
            .filter((row) => anchorRow.offset - row.offset <= MAX_WINDOW_BYTES / 2);
        const after = rows
            .slice(selected + 1, selected + count + 1)
            .filter((row) => row.offset - anchorRow.offset <= MAX_WINDOW_BYTES / 2);
        result.anchorOffset = anchorRow.offset;
        const first = selected - before.length;
        const rendered = turns({
            records: [...before, anchorRow, ...after],
            resolved,
            toolCallId: anchor.kind === "native" ? anchor.toolCallId : undefined,
            // The rest of the scanned rows, so a reader completes what the window cuts (a response's rows).
            context: {
                before: rows.slice(0, first).map((row) => row.value),
                after: rows.slice(selected + 1 + after.length).map((row) => row.value),
                fromFileStart: start === 0,
                toFileEnd: true,
            },
        });
        const window = rendered.turns;
        result.truncated ||= rendered.truncated;
        let turnIndex =
            anchor.kind === "native" && anchor.toolCallId
                ? window.findIndex((turn) => turn.tools.some((tool) => tool.id === anchor.toolCallId))
                : -1;
        if (
            turnIndex < 0 &&
            anchor.kind === "native" &&
            anchor.messageId &&
            harnessDriver(resolved.provider).parts.transcript.turnIdsEndWithRowUuid
        ) {
            const uuid = anchorRow.value.uuid;
            turnIndex = window.findIndex((turn) => typeof uuid === "string" && turn.id.endsWith(`:${uuid}`));
        }
        if (turnIndex < 0) {
            let nearest = Infinity;
            for (const [index, turn] of window.entries()) {
                const delta = Math.abs(Date.parse(turn.at ?? "") - (anchorRow.at ?? anchor.receivedAt));
                if (delta < nearest) {
                    turnIndex = index;
                    nearest = delta;
                }
            }
        }
        result.before =
            turnIndex < 0 || beforeCount === 0 ? [] : window.slice(Math.max(0, turnIndex - beforeCount), turnIndex);
        result.around = turnIndex < 0 ? [] : window.slice(turnIndex, turnIndex + 1);
        result.after =
            turnIndex < 0 || afterCount === 0
                ? []
                : window.slice(Math.max(0, turnIndex + 1), Math.max(0, turnIndex + 1) + afterCount);
        result.truncated ||= result.before.length + result.around.length + result.after.length < window.length;
        result.truncated ||= before.length < selected || selected + 1 + after.length < rows.length;
    }
    result.truncated ||= result.skippedLines > 0;
    logger.debug(
        {
            path: resolved.filePath,
            bytesRead: result.bytesRead,
            status: result.status,
            skippedLines: result.skippedLines,
        },
        "Receipt transcript window read"
    );
    return result;
}
