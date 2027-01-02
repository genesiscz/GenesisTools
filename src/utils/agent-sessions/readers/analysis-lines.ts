import { closeSync, fstatSync, openSync } from "node:fs";
import {
    fileStamp,
    finishPrefix,
    markBefore,
    type PrefixMark,
    readPrefixMark,
} from "@genesiscz/utils/ai/transcripts/file-scan";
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

/** The mark of a cursor at `offset` of the file at `fd`, whose consumed bytes `prefix` holds. */
function markAt(fd: number, prefix: PrefixMark, offset: number): string {
    const read = finishPrefix(fd, prefix);
    // A line past the read limit is skipped, so its bytes never reached `prefix`.
    return read.consumed === offset ? read.digest : markBefore(fd, offset);
}

export interface AppendedCallParser {
    /** `provisional`: the call was read with a model that is not known yet, and its line has to be read again. */
    visit(line: string, emit: (call: SessionCall, provisional?: boolean) => void): void;
    snapshot(): unknown;
}

/** A usage line parser as an `AppendedCallParser`; an event without a time is no call, as in `callsOfParser`. */
export function appendedParserOf(parser: DriverLineParser): AppendedCallParser {
    return {
        visit: (line, emit) =>
            parser.parseLine(line, (event) => {
                if (event.timestamp) {
                    emit(callOfDriverEvent(event), event.modelPending);
                }
            }),
        snapshot: () => parser.snapshot(),
    };
}

/**
 * The calls appended to a transcript since `since`. A file that shrank or was written anew is read from its start: the
 * consumed bytes are checked by their prefix mark, unless no byte of the file was written since. A line the harness has
 * not finished stays for the next read, and so does a line whose call is provisional, with all that follows it.
 */
export function readAppendedCalls(input: {
    path: string;
    since: CallCursor | undefined;
    parser: (state: unknown) => AppendedCallParser;
}): AppendedCalls {
    const { path, since } = input;
    let fd: number | null = null;

    try {
        fd = openSync(path, "r");
        const stamp = fileStamp(fd);
        if (since?.generation === stamp) {
            return { supported: true, calls: [], cursor: since, restarted: false };
        }

        const { size } = fstatSync(fd);
        // A compressed transcript never grows and its offsets count decompressed bytes, so its size is what names it.
        const compressed = isZstdPath(path);
        let prefix =
            !compressed && since !== undefined && since.offset <= size ? readPrefixMark(fd, since.offset) : null;
        const resumes =
            since !== undefined &&
            (compressed ? since.mark === `zst ${size}` : prefix !== null && prefix.digest() === since.mark);
        if (!compressed && !resumes) {
            prefix = readPrefixMark(fd, 0);
        }

        const from = resumes ? since.offset : 0;
        const parser = input.parser(resumes ? since.state : undefined);
        const calls = new Map<string, SessionCall>();
        let held: { at: number; id: string } | undefined;
        const end = readCompleteLines({
            file: path,
            offset: from,
            size,
            tailReader: readTail,
            onLines: (lines, readTo) => {
                let at = readTo - Buffer.byteLength(lines, "utf8");
                const heldBefore = held;
                for (const line of lines.split("\n")) {
                    if (line.trim()) {
                        parser.visit(line, (call, provisional) => {
                            const first = calls.get(call.id);
                            calls.set(call.id, first ? { ...call, t: first.t } : call);
                            if (provisional) {
                                held ??= { at, id: call.id };
                            }
                        });
                    }

                    at += Buffer.byteLength(line, "utf8") + 1;
                }

                if (prefix && heldBefore === undefined) {
                    const bytes = Buffer.from(lines, "utf8");
                    prefix.update(
                        held === undefined ? bytes : bytes.subarray(0, held.at - (readTo - bytes.byteLength))
                    );
                }
            },
        });
        const offset = held?.at ?? end;
        const state = parser.snapshot();
        const mark = prefix ? markAt(fd, prefix, offset) : `zst ${size}`;
        // Only a file that did not move during the read, and was read to its end, may be skipped the next time.
        const generation = held === undefined && fileStamp(fd) === stamp ? stamp : undefined;

        return {
            supported: true,
            calls: [...calls.values()],
            cursor: {
                offset,
                mark,
                ...(generation === undefined ? {} : { generation }),
                ...(state === undefined ? {} : { state }),
            },
            ...(held === undefined ? {} : { unnamedFrom: held.id }),
            restarted: !resumes,
        };
    } catch (err) {
        logger.debug({ err, path }, "[session-analysis] could not read the transcript");
        return {
            supported: false,
            reason: `the transcript could not be read: ${err instanceof Error ? err.message : String(err)}`,
        };
    } finally {
        if (fd !== null) {
            closeSync(fd);
        }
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
