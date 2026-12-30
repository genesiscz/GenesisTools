import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isRecord } from "@genesiscz/utils/ai/usage/transcripts/parse-helpers";
import type { DriverLineParser, DriverUsageEvent } from "@genesiscz/utils/ai/usage/transcripts/types";
import { isZstdPath } from "@genesiscz/utils/compress/zstd";
import { readCompleteLines, readTail } from "@genesiscz/utils/fs/complete-lines";
import { readLines } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { AppendedCalls, CallCursor, SessionCall, SessionFacts } from "../analysis-types";

/**
 * Every non-empty line of a transcript (plain or `.zst`), in file order. Answers why the file could not be read
 * (missing, unreadable, or failed midway), or undefined when every line was read: a reader turns that reason into
 * `{ supported: false, reason }`, never into an empty or partial list that reads as a real one.
 */
export async function forEachTranscriptLine(
    path: string,
    visit: (line: string, lineNumber: number) => void
): Promise<string | undefined> {
    try {
        let lineNumber = 0;
        for await (const line of readLines(path)) {
            lineNumber++;
            if (line.trim()) {
                visit(line, lineNumber);
            }
        }

        return undefined;
    } catch (err) {
        logger.debug({ err, path }, "[session-analysis] could not read the transcript");
        return `the transcript could not be read: ${err instanceof Error ? err.message : String(err)}`;
    }
}

/** The facts a transcript walk collected, or why it could not give them. */
export function factsOrFailure<T>(items: T[], failed: string | undefined): SessionFacts<T> {
    return failed === undefined ? { supported: true, items } : { supported: false, reason: failed };
}

/** A JSON object row, or null for a line that is not one. Malformed lines are logged at debug and skipped. */
export function parseRow(line: string, path: string): Record<string, unknown> | null {
    try {
        const value: unknown = SafeJSON.parse(line, { strict: true });

        return isRecord(value) && !Array.isArray(value) ? value : null;
    } catch (err) {
        logger.debug({ err, path }, "[session-analysis] skipping a malformed transcript line");
        return null;
    }
}

export function callOfDriverEvent(event: DriverUsageEvent): SessionCall {
    return {
        id: event.id,
        t: event.timestamp,
        model: event.model,
        input: event.inputTokens,
        cacheRead: event.cacheReadTokens,
        cacheWrite: event.cacheCreationTokens,
        ...(event.cacheCreation1hTokens === undefined ? {} : { cacheWrite1h: event.cacheCreation1hTokens }),
        output: event.outputTokens,
        sidechain: event.isSidechain === true,
        aggregate: event.aggregate === true,
        ...(event.recordedCostUsd === undefined ? {} : { recordedCostUsd: event.recordedCostUsd }),
        ...(event.serviceTier === undefined ? {} : { serviceTier: event.serviceTier }),
    };
}

/**
 * The calls a usage line parser emits over one transcript, each id once and every call with a timestamp. The same
 * parser the spend report uses, so a session's analysis and its spend count the same calls.
 */
export async function callsOfParser(path: string, parser: DriverLineParser): Promise<SessionFacts<SessionCall>> {
    const seen = new Set<string>();
    const calls: SessionCall[] = [];

    const failed = await forEachTranscriptLine(path, (line) => {
        parser.parseLine(line, (event) => {
            if (!event.timestamp || seen.has(event.id)) {
                return;
            }

            seen.add(event.id);
            calls.push(callOfDriverEvent(event));
        });
    });

    return factsOrFailure(
        calls.sort((a, b) => Date.parse(a.t) - Date.parse(b.t)),
        failed
    );
}

const MARK_BYTES = 256;

function markBefore(path: string, offset: number, size: number): string {
    // A compressed transcript never grows and its offsets count decompressed bytes, so its size is what names it.
    const text = isZstdPath(path) ? `zst ${size}` : readTail(path, Math.max(0, offset - MARK_BYTES), offset);
    return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export interface AppendedCallParser {
    visit(line: string, emit: (call: SessionCall) => void): void;
    snapshot(): unknown;
}

/** A usage line parser as an `AppendedCallParser`; an event without a time is no call, as in `callsOfParser`. */
export function appendedParserOf(parser: DriverLineParser): AppendedCallParser {
    return {
        visit: (line, emit) =>
            parser.parseLine(line, (event) => {
                if (event.timestamp) {
                    emit(callOfDriverEvent(event));
                }
            }),
        snapshot: () => parser.snapshot(),
    };
}

/**
 * The calls appended to a transcript since `since`. A file that shrank or was written anew is read from its start. A
 * line the harness has not finished stays for the next read.
 */
export function readAppendedCalls(input: {
    path: string;
    since: CallCursor | undefined;
    parser: (state: unknown) => AppendedCallParser;
}): AppendedCalls {
    const { path, since } = input;

    try {
        const { size } = statSync(path);
        const resumes =
            since !== undefined &&
            (isZstdPath(path) || since.offset <= size) &&
            markBefore(path, since.offset, size) === since.mark;
        const parser = input.parser(resumes ? since.state : undefined);
        const calls = new Map<string, SessionCall>();
        const offset = readCompleteLines({
            file: path,
            offset: resumes ? since.offset : 0,
            size,
            tailReader: readTail,
            onLines: (lines) => {
                for (const line of lines.split("\n")) {
                    if (!line.trim()) {
                        continue;
                    }

                    parser.visit(line, (call) => {
                        const first = calls.get(call.id);
                        calls.set(call.id, first ? { ...call, t: first.t } : call);
                    });
                }
            },
        });
        const state = parser.snapshot();

        return {
            supported: true,
            calls: [...calls.values()],
            cursor: { offset, mark: markBefore(path, offset, size), ...(state === undefined ? {} : { state }) },
            restarted: !resumes,
        };
    } catch (err) {
        logger.debug({ err, path }, "[session-analysis] could not read the transcript");
        return {
            supported: false,
            reason: `the transcript could not be read: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
}

/** An ISO instant of a row's `timestamp` (ISO text, Unix seconds or milliseconds), or null. */
export function isoOf(value: unknown): string | null {
    if (typeof value === "string" && !Number.isNaN(Date.parse(value))) {
        return new Date(value).toISOString();
    }

    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        return new Date(value < 1e12 ? value * 1000 : value).toISOString();
    }

    return null;
}
