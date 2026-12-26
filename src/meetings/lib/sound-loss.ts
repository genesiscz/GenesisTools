import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJSON, SafeJSON } from "@genesiscz/utils/json";
import type { RecordingSpan } from "@genesiscz/utils/meetings/record";
import { type AudioCaptureChange, cutAtHandover } from "@genesiscz/utils/screen-recorder/audio-session";
import { AUDIO_SOURCES, type AudioSource } from "@genesiscz/utils/screen-recorder/control";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { AUDIO_INDEX, audioRowSchema, audioRowZeroMs } from "./sound";

type Interval = [number, number];
const savedRow = audioRowSchema.loose();
const missingMedia = audioRowSchema.pick({ source: true, at: true }).extend({
    event: z.literal("sound-loss"),
    lostSpans: audioRowSchema.shape.lostSpans.unwrap(),
});

/** Native writers tolerate 5 ms of timestamp jitter before declaring samples missing. */
function uncovered(from: number, to: number, excluded: Interval[]): Interval[] {
    const result: Interval[] = [];
    let cursor = from;
    for (const [start, end] of excluded) {
        if (start >= to) {
            break;
        }
        if (end <= cursor) {
            continue;
        }
        if (start - cursor > 5) {
            result.push([cursor, start]);
        }
        cursor = Math.max(cursor, end);
    }
    if (to - cursor > 5) {
        result.push([cursor, to]);
    }
    return result;
}

/** The length that the intervals cover together: a moment in two of them counts once. */
function unionLength(intervals: readonly Interval[]): number {
    let length = 0;
    let end = -Infinity;
    for (const [from, to] of intervals.toSorted(([a], [b]) => a - b)) {
        length += Math.max(0, to - Math.max(from, end));
        end = Math.max(end, to);
    }

    return length;
}

/** Seconds of sound that the recorder lost, per source. A source that lost none is absent. */
export type LostSound = Partial<Record<AudioSource, number>>;

/**
 * Adds up what `audio.jsonl` says was lost: the spans of each sound file and the ones no file owns. Spans of two files
 * over the same moment count once. A muted or paused stretch is no loss, and the writer keeps it out of the spans.
 */
export function lostSound(folder: string): LostSound {
    const index = join(folder, AUDIO_INDEX);
    const lost: Record<AudioSource, Interval[]> = { mic: [], system: [] };
    for (const line of existsSync(index) ? readFileSync(index, "utf8").split("\n") : []) {
        const raw = parseJSON<unknown>(line);
        const row = savedRow.safeParse(raw);
        const loss = row.success ? undefined : missingMedia.safeParse(raw);
        const [source, zero, spans] = row.success
            ? [row.data.source, audioRowZeroMs(row.data), row.data.lostSpans ?? []]
            : loss?.success
              ? [loss.data.source, Date.parse(loss.data.at), loss.data.lostSpans]
              : [undefined, 0, []];
        if (source) {
            lost[source].push(...spans.map(([from, to]): Interval => [zero + from, zero + to]));
        }
    }

    return Object.fromEntries(
        AUDIO_SOURCES.flatMap((source) => {
            const seconds = Math.round(unionLength(lost[source]) / 100) / 10;
            return seconds > 0 ? [[source, seconds]] : [];
        })
    );
}

/** Runs with the recorder claim held, after all writers have closed and crash fragments have been salvaged.
 * Native writers can finish out of order. Compare the union of file times, never the order of JSON lines.
 */
export function markMeetingSoundLoss(options: {
    folder: string;
    files: ReadonlySet<string>;
    interruptedFrom?: number;
    /** Recover the earlier requested-stop run in its own time window. */
    deferredFrom?: number;
    spans: readonly RecordingSpan[];
    changes: readonly AudioCaptureChange[];
    sources: readonly AudioSource[];
    stoppedMs: number;
}): void {
    const { files, changes, interruptedFrom, deferredFrom, stoppedMs } = options;
    const recoverFrom = deferredFrom ?? interruptedFrom;
    if (!files.size && recoverFrom === undefined && !changes.some((change) => change.kind === "failure")) {
        return;
    }
    const index = join(options.folder, AUDIO_INDEX);
    const original = existsSync(index) ? readFileSync(index, "utf8") : "";
    const lines = original ? original.split("\n") : [];
    if (lines.at(-1) === "") {
        lines.pop();
    }
    const savedLoss: Record<AudioSource, Interval[]> = { mic: [], system: [] };
    let dirty = false;
    const entries = lines.flatMap((line, lineNumber) => {
        // Keep damaged lines and other writers' fields byte for byte.
        const raw = parseJSON<unknown>(line);
        const parsed = savedRow.safeParse(raw);
        if (!parsed.success) {
            const loss = missingMedia.safeParse(raw);
            if (loss.success) {
                const zero = Date.parse(loss.data.at);
                for (const [start, end] of loss.data.lostSpans) {
                    savedLoss[loss.data.source].push([zero + start, zero + end]);
                }
            }
            return [];
        }
        let row = parsed.data;
        const from = audioRowZeroMs(row);
        const belongs = files.has(row.file) || (recoverFrom !== undefined && from + row.durationMs > recoverFrom);
        // `normal` is a file of the continuous sound. A salvaged file can be one too, so only an earlier start tells.
        if (belongs && row.kept !== "normal" && !row.clockGuess && !row.durationGuess) {
            const cut = cutAtHandover(row, {
                source: row.source,
                fromMs: from,
                changes:
                    row.kept === undefined
                        ? changes
                        : changes.filter((change) => change.kind === "handover" && from < change.atMs),
            });
            if (cut !== row) {
                row = cut;
                lines[lineNumber] = SafeJSON.stringify(row);
                dirty = true;
            }
        }
        const end = from + row.durationMs;
        if (
            !Number.isFinite(end) ||
            (deferredFrom !== undefined && from >= stoppedMs) ||
            (!files.has(row.file) && (recoverFrom === undefined || end <= recoverFrom))
        ) {
            return [];
        }
        return [{ row, from, end, lineNumber }];
    });
    const paused: Interval[] = [];
    for (const [i, span] of options.spans.entries()) {
        if (span.stopReason === "paused" && span.to) {
            const next = options.spans[i + 1];
            paused.push([Date.parse(span.to), next ? Date.parse(next.from) : stoppedMs]);
        }
    }
    for (const source of AUDIO_SOURCES) {
        const excluded = [...paused, ...savedLoss[source]];
        let muted: number | undefined;
        for (const change of changes) {
            if (change.kind === "mute" && change.source === source) {
                if (change.muted) {
                    muted ??= change.atMs;
                } else if (muted !== undefined) {
                    excluded.push([muted, change.atMs]);
                    muted = undefined;
                }
            }
        }
        if (muted !== undefined) {
            excluded.push([muted, stoppedMs]);
        }
        for (const change of changes) {
            // The tap took over while nothing played: silence until its first file, unless it failed before that.
            if (change.kind === "handover" && change.source === source && change.quiet) {
                const ends = [
                    ...entries.flatMap((one) =>
                        one.row.source === source && one.from > change.untilMs ? [one.from] : []
                    ),
                    ...changes.flatMap((one) =>
                        one.kind === "failure" && (one.source ?? source) === source && one.atMs > change.untilMs
                            ? [one.atMs]
                            : []
                    ),
                ];
                excluded.push([change.atMs, Math.min(stoppedMs, ...ends)]);
            }
        }
        excluded.sort(([a], [b]) => a - b);
        const deviceReason = (from: number, to: number) => {
            for (const change of changes) {
                if (
                    change.kind === "device" &&
                    change.source === source &&
                    change.reason &&
                    change.atMs <= to &&
                    change.untilMs >= from
                ) {
                    return change.reason;
                }
            }

            return undefined;
        };
        const reasonFor = (from: number, to: number, fallback: string) => {
            for (const change of changes) {
                if (
                    change.kind === "device" &&
                    change.source === source &&
                    change.atMs <= to &&
                    change.untilMs >= from
                ) {
                    // The levels name a change too, a moment earlier or later and without its cause.
                    return (
                        deviceReason(from, to) ??
                        (source === "mic" ? "microphone input changed" : "system output changed")
                    );
                }
                if (
                    change.kind === "failure" &&
                    (change.source ?? source) === source &&
                    change.atMs >= from &&
                    change.atMs <= to
                ) {
                    return change.reason;
                }
            }
            return fallback;
        };
        const tracks = entries.filter(({ row }) => row.source === source).sort((a, b) => a.from - b.from);
        const addGap = (track: (typeof tracks)[number], from: number, to: number, fallback: string) => {
            const row = track.row;
            const accounted = [...excluded];
            for (const [a, b] of row.lostSpans ?? []) {
                accounted.push([track.from + a, track.from + b]);
            }
            accounted.sort(([a], [b]) => a - b);
            for (const [start, end] of uncovered(from, to, accounted)) {
                const span: Interval = [start - track.from, end - track.from];
                row.lostSpans ??= [];
                row.lostSpanReasons ??= [];
                row.lostSpans.push(span);
                row.lostSpanReasons.push(reasonFor(start, end, fallback));
                lines[track.lineNumber] = SafeJSON.stringify(row);
                dirty = true;
            }
        };
        let previous: (typeof tracks)[number] | undefined;
        let uncertain = false;
        for (const track of tracks) {
            const { row, from } = track;
            if (row.clockGuess || row.durationGuess) {
                // There is recovered media here, but its sample interval could not be established.
                uncertain = true;
                continue;
            }
            if (row.lostSpans?.length && !row.lostSpanReasons) {
                row.lostSpanReasons = row.lostSpans.map(([a, b]) =>
                    reasonFor(from + a, from + b, "missing capture samples")
                );
                lines[track.lineNumber] = SafeJSON.stringify(row);
                dirty = true;
            }
            if (previous && !uncertain && from > previous.end) {
                const reason =
                    interruptedFrom !== undefined && !files.has(previous.row.file) && files.has(row.file)
                        ? "recorder interrupted"
                        : previous.row.kept === undefined && row.kept === undefined
                          ? "screen piece restarted"
                          : "no samples between sound files";
                addGap(previous, previous.end, from, reason);
            }
            if (!previous || track.end > previous.end) {
                previous = track;
                uncertain = false;
            }
        }
        // With no next file, only a reported failure establishes loss. A normal stop can take
        // several seconds to finish after capture has already ended.
        if (!options.sources.includes(source)) {
            continue;
        }
        const reported = changes.flatMap((change) =>
            change.kind === "failure" && (change.source ?? source) === source ? [change] : []
        );
        const failures = reported.filter(
            (failure) =>
                failure.source === undefined ||
                // Another microphone took over: the sound went on.
                !changes.some(
                    (later) =>
                        later.kind === "device" &&
                        later.source === source &&
                        later.resumed !== false &&
                        later.untilMs > failure.atMs
                )
        );
        // Before the first file nothing else can say what is missing, and a later take-over does not undo it.
        const takenOver = changes.flatMap((change) =>
            change.kind === "device" && change.source === source && change.lost
                ? [{ atMs: change.atMs, reason: change.reason ?? "no sound from the microphone" }]
                : []
        );
        const first = [...reported, ...takenOver].sort((a, b) => a.atMs - b.atMs)[0];
        const last = failures.at(-1);
        if (
            first &&
            (!tracks[0] || (!tracks[0].row.clockGuess && !tracks[0].row.durationGuess && first.atMs < tracks[0].from))
        ) {
            // No preceding file owns these offsets. Media readers skip this explicitly fileless row.
            for (const [start, end] of uncovered(first.atMs, tracks[0]?.from ?? stoppedMs, excluded)) {
                lines.push(
                    SafeJSON.stringify({
                        event: "sound-loss",
                        source,
                        at: new Date(start).toISOString(),
                        lostSpans: [[0, end - start]],
                        lostSpanReasons: [first.reason],
                    })
                );
                dirty = true;
            }
        }
        if (previous && !uncertain && last && last.atMs >= previous.from) {
            addGap(previous, previous.end, stoppedMs, last.reason);
        }
    }
    if (dirty) {
        atomicWriteFileSync(index, `${lines.join("\n")}\n`);
    }
}
