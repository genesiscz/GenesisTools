import { formatBytes } from "@genesiscz/utils/format";
import type { MeetingRecord, RecordingDisplaySpan } from "@genesiscz/utils/meetings/record";
import { localTime } from "@genesiscz/utils/transcribe/render";
import { z } from "zod";
import type { LineClock } from "./sound-clock";

/** One frame's line in a meeting's `ocr.jsonl`. */
export const ocrLineSchema = z.object({
    file: z.string(),
    at: z.string(),
    /** The display the frame shows; absent in recordings from before several displays. */
    displayId: z.number().optional(),
    focusedDisplayId: z.number().optional(),
    text: z.string(),
    /** A kept frame the OCR worker has not read yet: it has no text so far (`readScreenRows`). */
    pending: z.literal(true).optional(),
});
export type OcrLine = z.infer<typeof ocrLineSchema>;

/** A frame shown for a moment; `unchanged` marks the frame taken before the window that was still on the screen. */
export type ScreenFrame = OcrLine & { unchanged?: true };

export interface RecordedSpan {
    fromMs: number;
    toMs: number;
}

/**
 * When the recorder ran: the `recording.spans` it keeps (pauses end a span), and before them, for recordings from before
 * the spans, each `record start` in the history that reached the screen until its stop.
 */
export function recordedSpans(record: MeetingRecord, now = Date.now()): RecordedSpan[] {
    const saved = record.recording?.spans ?? [];
    const kept = saved.map((span) => {
        const fromMs = Date.parse(span.from);
        const open = record.recording?.status === "recording" ? now : fromMs;
        return { fromMs, toMs: span.to ? Date.parse(span.to) : open };
    });
    const firstKept = kept[0]?.fromMs ?? Number.POSITIVE_INFINITY;
    // An interrupted run without a kept frame ends where it began: it claims no captured time.
    const captured = kept.filter(
        (span, index) =>
            (saved[index]?.stopReason !== "interrupted" && saved[index]?.interrupted !== true) ||
            saved[index]?.to === undefined ||
            span.toMs !== span.fromMs
    );
    return [...historySpans(record, now).filter((span) => span.toMs <= firstKept), ...captured];
}

/**
 * When each display was captured, on the wall clock: the running recorder's own list when it records this meeting
 * (`live`), else the record's. Undefined for a recording from before display intervals were kept.
 */
export function recordedDisplaySpans(
    record: MeetingRecord,
    options: { live?: RecordingDisplaySpan[]; now?: number } = {}
): Array<RecordedSpan & { displayId: number }> | undefined {
    const now = options.now ?? Date.now();
    return (options.live ?? record.recording?.displaySpans)?.map((span) => ({
        displayId: span.displayId,
        fromMs: Date.parse(span.from),
        toMs: span.to ? Date.parse(span.to) : now,
    }));
}

export interface CaptureInterval {
    fromSec: number;
    toSec: number;
}

export interface ScreenCaptureCoverage {
    /** Omitted means unknown; [] means saved interval metadata confirms no captured time. */
    recordingSpans?: CaptureInterval[];
    /** Omitted when any recording interval lacks display evidence; [] means known no captured display time. */
    displaySpans?: Array<CaptureInterval & { displayId: number }>;
}

/**
 * Saved capture intervals on the transcript clock, independent of frame changes. `live` must come from a verified
 * running, unpaused recorder for this meeting; a persisted recording status alone cannot extend an open interval.
 */
export function screenCaptureCoverage(options: {
    record: MeetingRecord;
    clock: LineClock;
    nowMs?: number;
    live?: { startedAt: string; displaySpans?: RecordingDisplaySpan[] };
}): ScreenCaptureCoverage {
    const { record, clock, live } = options;
    const now = options.nowMs ?? Date.now();
    const liveStart = live ? Date.parse(live.startedAt) : undefined;
    const running = liveStart !== undefined && Number.isFinite(liveStart) && record.recording?.status === "recording";
    const observed = running ? record : { ...record, recording: { ...record.recording, status: "stopped" as const } };
    const spans = recordedSpans(observed, now);
    const known = record.recording?.spans !== undefined || spans.length > 0;
    const valid = (span: RecordedSpan) =>
        Number.isFinite(span.fromMs) && Number.isFinite(span.toMs) && span.toMs > span.fromMs;

    if (
        !known ||
        !Number.isFinite(clock.zeroMs) ||
        spans.some((span) => !valid(span) || (running && span.toMs === now && span.fromMs < liveStart!))
    ) {
        return {};
    }

    // What a hole of the clock holds is on no line, so one span can become two intervals.
    const recordingSpans = spans.flatMap((span) => clock.placed(span.fromMs, span.toMs));
    const rawDisplays = live?.displaySpans ?? record.recording?.displaySpans;

    if (rawDisplays === undefined || (!running && rawDisplays.some((span) => !span.to))) {
        return { recordingSpans };
    }

    const displays = recordedDisplaySpans(record, { live: rawDisplays, now }) ?? [];

    if (displays.some((span) => !valid(span))) {
        return { recordingSpans };
    }

    const intersections = displays.flatMap((display) =>
        spans
            .map((span) => ({
                displayId: display.displayId,
                fromMs: Math.max(display.fromMs, span.fromMs),
                toMs: Math.min(display.toMs, span.toMs),
            }))
            .filter(valid)
    );
    const ordered = [...intersections].sort((a, b) => a.fromMs - b.fromMs);
    // Older session history can predate display tracking. A partial display log cannot prove absence elsewhere.
    const allCovered = spans.every((span) => {
        let through = span.fromMs;
        for (const display of ordered) {
            if (display.fromMs > through) {
                break;
            }
            through = Math.max(through, display.toMs);
        }
        return through >= span.toMs;
    });
    return {
        recordingSpans,
        ...(allCovered
            ? {
                  displaySpans: intersections.flatMap(({ displayId, fromMs, toMs }) =>
                      clock.placed(fromMs, toMs).map((part) => ({ displayId, ...part }))
                  ),
              }
            : {}),
    };
}

function historySpans(record: MeetingRecord, now: number): RecordedSpan[] {
    const spans: RecordedSpan[] = [];
    let open: number | undefined;

    for (const entry of record.history) {
        if (entry.command === "record start" && entry.change.startsWith("display ")) {
            open = Date.parse(entry.at);
        } else if (entry.command === "record stop" && open !== undefined) {
            spans.push({ fromMs: open, toMs: Date.parse(entry.at) });
            open = undefined;
        }
    }

    if (open !== undefined) {
        spans.push({ fromMs: open, toMs: record.recording?.status === "recording" ? now : open });
    }

    return spans;
}

/**
 * The frames for a moment: those within half the window of it and, since a frame is taken only when the screen
 * changes, the last frame before it in the same recorded span, which was still on the screen then.
 */
export function framesAt(options: {
    lines: OcrLine[];
    spans: RecordedSpan[];
    targetMs: number;
    windowMs: number;
    /** The near window when it is not half of `windowMs` on each side: a hole in the wall clock can lie inside it. */
    near?: RecordedSpan;
}): {
    frames: ScreenFrame[];
    recorded: boolean;
} {
    const { lines, targetMs } = options;
    const half = options.windowMs / 2;
    const window = options.near ?? { fromMs: targetMs - half, toMs: targetMs + half };
    const near: ScreenFrame[] = lines.filter((line) => {
        const at = Date.parse(line.at);
        return at >= window.fromMs && at <= window.toMs;
    });
    const span = options.spans.find((one) => targetMs >= one.fromMs && targetMs <= one.toMs);

    if (!span) {
        return { frames: near, recorded: false };
    }

    const onScreen = lines.findLast((line) => {
        const at = Date.parse(line.at);
        return at >= span.fromMs && at <= targetMs;
    });

    if (!onScreen || near.some((line) => line.file === onScreen.file)) {
        return { frames: near, recorded: true };
    }

    return { frames: [{ ...onScreen, unchanged: true }, ...near], recorded: true };
}

export interface DisplayFrames {
    /** Absent for frames of a recording from before several displays. */
    displayId?: number;
    frames: ScreenFrame[];
}

/** `framesAt` for each display on its own: the frame still on each screen, not the last frame of any screen. */
export function framesAtPerDisplay(options: {
    lines: OcrLine[];
    spans: RecordedSpan[];
    /** When each display was captured; absent for a recording made before display intervals were kept. */
    displaySpans?: Array<RecordedSpan & { displayId: number }>;
    targetMs: number;
    windowMs: number;
    near?: RecordedSpan;
}): {
    displays: DisplayFrames[];
    recorded: boolean;
} {
    const groups = new Map<number | undefined, OcrLine[]>();

    for (const line of options.lines) {
        let group = groups.get(line.displayId);

        if (!group) {
            group = [];
            groups.set(line.displayId, group);
        }

        group.push(line);
    }

    let recorded = false;
    const displays: DisplayFrames[] = [];

    const trackedFrom =
        options.displaySpans?.reduce((first, span) => Math.min(first, span.fromMs), Infinity) ?? Infinity;

    for (const [displayId, lines] of [...groups].sort(([a], [b]) => (a ?? -1) - (b ?? -1))) {
        const displaySpans = options.displaySpans?.filter((span) => span.displayId === displayId);
        // A display interval and the session's unpaused interval must both cover the moment.
        const spans =
            displaySpans === undefined || options.targetMs < trackedFrom
                ? options.spans
                : displaySpans.flatMap((display) =>
                      options.spans
                          .map((session) => ({
                              fromMs: Math.max(display.fromMs, session.fromMs),
                              toMs: Math.min(display.toMs, session.toMs),
                          }))
                          .filter((span) => span.fromMs <= span.toMs)
                  );
        const one = framesAt({ ...options, lines, spans });
        recorded ||= one.recorded;

        if (one.frames.length > 0) {
            displays.push({ ...(displayId !== undefined ? { displayId } : {}), frames: one.frames });
        }
    }

    if (groups.size === 0) {
        recorded = framesAt({ ...options, lines: [] }).recorded;
    }

    return { displays, recorded };
}

/** The facts `show` lists about the screen recording: its state, frames per display, the spans, and its warning. */
export function recordingSummary(record: MeetingRecord, now = Date.now()): string[] {
    const recording = record.recording;

    if (!recording) {
        return [];
    }

    const frames = recording.frames ?? 0;
    const state = `${recording.status ?? "unknown"}${recording.stopReason ? ` (${recording.stopReason})` : ""}`;
    const size = recording.bytes !== undefined ? `, ${formatBytes(recording.bytes)}` : "";
    const lines = [
        `recording: ${state}, ${frames === 0 ? "no frames" : `${frames} frames`}${size}${recording.backend ? `, ${recording.backend}` : ""}`,
    ];
    const displays = recording.displays ?? [];

    if (displays.length > 0) {
        lines.push(
            `displays: ${displays.map((display) => `${display.name} (${display.id}) ${display.frames}`).join(", ")}`
        );
    }

    const spans = recordedSpans(record, now);

    if (spans.length > 0) {
        const clock = (ms: number) => localTime(new Date(ms).toISOString()).slice(11);
        lines.push(`recorded: ${spans.map((span) => `${clock(span.fromMs)}–${clock(span.toMs)}`).join(", ")}`);
    }

    if (recording.warning) {
        lines.push(`recording warning: ${recording.warning}`);
    }

    if (recording.ocrWarning) {
        lines.push(`OCR warning: ${recording.ocrWarning}`);
    }

    return lines;
}
