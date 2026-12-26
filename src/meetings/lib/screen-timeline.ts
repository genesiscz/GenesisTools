import { existsSync } from "node:fs";
import { join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli";
import { logger } from "@genesiscz/utils/logger";
import { boxOverlap, changedLines, frameBoxes, imageSize, type OcrBox } from "@genesiscz/utils/macos/ocr-boxes";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { CallTimeline } from "./call-timeline";
import { hasFrameIndex } from "./frame-index";
import { readRecorderState } from "./recorder-shared";
import { type ScreenCaptureCoverage, screenCaptureCoverage } from "./screen";
import {
    type OcrRow,
    readScreenRows,
    type ScreenRecordRead,
    type ScreenTextRegion,
    screenTextRegions,
} from "./screen-boxes";
import type { LineClock } from "./sound-clock";

const { log } = logger.scoped("meetings-screen-timeline");

/** A stored screen reading. Every block from one frame shares that frame's origin. */
export interface TimedScreenText extends ScreenTextRegion {
    frame: string;
    capturedAt: string;
    displayId: number;
    layoutEpoch: number;
    atSec: number;
    /** Null when the recorder kept an origin but did not measure drift or clock error. */
    clockUncertaintySec: number | null;
    frameOrigin: string;
    /** Screen and platform readings can come from the same UI. They grant no identity votes. */
    observationGroup: string;
}

interface ContextFrame {
    atSec: number;
    captureEndSec: number;
    observations: TimedScreenText[];
}

export interface ScreenContextTimeline {
    frames: number;
    pending: number;
    duplicates: number;
    unbound: number;
    observations: TimedScreenText[];
    near(window: { fromSec: number; toSec: number }): TimedScreenText[];
}

// A change-triggered frame proves its capture moment alone. Limit text corroboration to a short look-back.
const FRAME_TEXT_FRESH_SEC = 2;
const UNMEASURED_CLOCK_MARGIN_SEC = 0.25;
const MOVED_REGION_OVERLAP = 0.2;
const CONTEXT_FRAME_FILE = /^frames\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:jpe?g|png|webp)$/iu;

function movedRegion(before: readonly ScreenTextRegion[], after: readonly ScreenTextRegion[]): boolean {
    const previous = Map.groupBy(before, (region) => region.text);
    const current = Map.groupBy(after, (region) => region.text);
    for (const [text, positions] of current) {
        const old = previous.get(text);
        if (
            positions.length === 1 &&
            old?.length === 1 &&
            boxOverlap(old[0]!.bounds, positions[0]!.bounds) < MOVED_REGION_OVERLAP
        ) {
            return true;
        }
    }

    return false;
}

function latestFrame(frames: readonly ContextFrame[], atSec: number): number {
    let low = 0;
    let high = frames.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (frames[mid]!.atSec <= atSec) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }

    return low - 1;
}

/** Binds retained OCR to verified display intervals and layout epochs without reading pixels. */
export function alignScreenContext(options: {
    read: ScreenRecordRead;
    observationGroup: string;
}): ScreenContextTimeline {
    const { read, observationGroup } = options;
    const physical = Map.groupBy(read.rows, (row) => row.file);
    const rows = [...physical.values()].flatMap((copies): OcrRow[] => {
        const first = copies[0]!;
        return copies.every((copy) => Bun.deepEquals(first, copy))
            ? [first]
            : copies.map((copy) => ({ ...copy, text: "", blocks: [], pending: true }));
    });
    const captureByDisplay = Map.groupBy(read.displaySpans ?? [], (span) => span.displayId);
    const timed = rows.map((row) => {
        const atMs = Date.parse(row.at);
        const meetingSec = read.clock.secAt(atMs);
        return { row, atMs, meetingSec, focusedDisplayId: row.focusedDisplayId };
    });
    const ordered = timed
        .filter(({ meetingSec }) => Number.isFinite(meetingSec))
        .sort((a, b) => a.meetingSec - b.meetingSec);
    const focus = displayFocusSpans(ordered);
    const clockMargin = read.clockUncertaintySec ?? UNMEASURED_CLOCK_MARGIN_SEC;
    const framesByDisplay = new Map<number, ContextFrame[]>();
    const lastByDisplay = new Map<
        number,
        {
            captureStart: number;
            layoutEpoch: number;
            focus: number | undefined;
            focusEpoch: number | undefined;
            regions: ScreenTextRegion[];
        }
    >();
    const observed: TimedScreenText[] = [];
    const incomplete = new Set(
        timed.filter(({ meetingSec }) => !Number.isFinite(meetingSec)).map(({ row }) => row.file)
    );
    const waiting = new Set(rows.filter((row) => row.pending).map((row) => row.file));

    for (const { row, atMs, meetingSec: atSec } of ordered) {
        const displayId = row.displayId;
        if (displayId === undefined || !CONTEXT_FRAME_FILE.test(row.file)) {
            incomplete.add(row.file);
            continue;
        }

        const focusSpan = focus.find(
            (span) =>
                span.displayId === row.focusedDisplayId && span.fromSec <= atSec && atSec < (span.toSec ?? Infinity)
        );
        // A picture from inside a hole of the source's recording is beside no line.
        const onLines = read.clock.holds(atMs);
        const display = onLines
            ? captureByDisplay.get(displayId)?.find((span) => span.fromMs <= atMs && atMs < span.toMs)
            : undefined;
        const captured = onLines ? read.spans.find((span) => span.fromMs <= atMs && atMs < span.toMs) : undefined;
        const regions = row.pending ? [] : screenTextRegions(row);
        if (!regions.length || !display || !captured) {
            incomplete.add(row.file);
        }

        const frames = framesByDisplay.get(displayId) ?? [];
        const previous = lastByDisplay.get(displayId);
        const captureStart = Math.max(display?.fromMs ?? Infinity, captured?.fromMs ?? Infinity);
        const moved =
            previous &&
            (captureStart !== previous.captureStart ||
                row.focusedDisplayId !== previous.focus ||
                focusSpan?.fromSec !== previous.focusEpoch ||
                !previous.regions.length ||
                movedRegion(previous.regions, regions));
        const layoutEpoch = (previous?.layoutEpoch ?? 0) + Number(Boolean(moved));
        lastByDisplay.set(displayId, {
            captureStart,
            layoutEpoch,
            focus: row.focusedDisplayId,
            focusEpoch: focusSpan?.fromSec,
            regions,
        });
        const observations =
            display && captured
                ? regions.map(
                      (region): TimedScreenText => ({
                          ...region,
                          frame: row.file,
                          capturedAt: row.at,
                          displayId,
                          layoutEpoch,
                          atSec,
                          clockUncertaintySec: read.clockUncertaintySec ?? null,
                          frameOrigin: `${observationGroup}:frame:${row.file}`,
                          observationGroup,
                      })
                  )
                : [];
        // A picture proves nothing past a hole, and one from inside a hole is no capture of the second it maps to.
        const recordedEndSec =
            display && captured
                ? read.clock.secAt(Math.min(display.toMs, captured.toMs, read.clock.holeAfter(atMs)))
                : Number.NEGATIVE_INFINITY;
        const captureEndSec = Math.min(recordedEndSec, focusSpan?.toSec ?? Infinity);

        if (onLines) {
            frames.push({ atSec, captureEndSec, observations });
            framesByDisplay.set(displayId, frames);
        }

        observed.push(...observations);
    }

    return {
        frames: physical.size,
        pending: waiting.size,
        duplicates: read.rows.length - physical.size,
        unbound: incomplete.size,
        observations: observed,
        near({ fromSec, toSec }) {
            if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || fromSec > toSec) {
                return [];
            }

            const earliest = fromSec - clockMargin;
            const latest = toSec + clockMargin;
            return [...framesByDisplay.values()].flatMap((frames) => {
                const index = latestFrame(frames, earliest);
                const frame = frames[index];
                if (
                    !frame ||
                    latest - frame.atSec > FRAME_TEXT_FRESH_SEC ||
                    latest >= frame.captureEndSec ||
                    frames[index - 1]?.atSec === frame.atSec ||
                    (frames[index + 1]?.atSec ?? Infinity) <= latest
                ) {
                    return [];
                }

                return frame.observations;
            });
        },
    };
}

export interface TimelineFrame {
    /** The frame's file, relative to the meeting folder (`frames/16-32-42-232-d4.jpg`). */
    file: string;
    /** Its absolute path. */
    path: string;
    at: string;
    /** Seconds on the transcript clock; with `inPause`, only the place of the frame between the others. */
    meetingSec: number;
    /** Taken while the source had stopped: no second of the transcript is its time, `meetingSec` is where the lines go on. */
    inPause?: true;
    displayId?: number;
    /** The focused display when this frame was captured; absent in older recordings. */
    focusedDisplayId?: number;
    width: number;
    height: number;
    /** Every OCR line of the frame. */
    lineCount: number;
    /** The lines the display's earlier frame did not show, in frame pixels (top-left origin). */
    changed: OcrBox[];
    /** Every line, only with `all`. */
    lines?: OcrBox[];
    /** The OCR worker has not read this frame yet: it has no lines so far. */
    pending?: true;
}

/** Where a picture stands on the transcript clock, and whether it was taken while the source had stopped. */
export function framePlace(clock: LineClock, at: string): Pick<TimelineFrame, "meetingSec" | "inPause"> {
    const atMs = Date.parse(at);
    return {
        meetingSec: Math.round(clock.secAt(atMs) * 10) / 10,
        ...(clock.holds(atMs) ? {} : { inPause: true }),
    };
}

export interface DisplayFocusSpan {
    displayId: number;
    fromSec: number;
    /** Absent for the final span, which continues until the recording ends. */
    toSec?: number;
}

/** Consecutive focused-display markers as ranges on the meeting clock. Older captures have none. */
export function displayFocusSpans(
    frames: readonly Pick<TimelineFrame, "meetingSec" | "focusedDisplayId">[]
): DisplayFocusSpan[] {
    const spans: DisplayFocusSpan[] = [];
    for (const frame of [...frames].sort((a, b) => a.meetingSec - b.meetingSec)) {
        const id = frame.focusedDisplayId;
        const previous = spans.at(-1);
        if (id === undefined) {
            if (previous && previous.toSec === undefined) {
                previous.toSec = frame.meetingSec;
            }
            continue;
        }
        if (previous?.displayId === id && previous.toSec === undefined) {
            continue;
        }
        if (previous && previous.toSec === undefined) {
            previous.toSec = frame.meetingSec;
        }
        spans.push({ displayId: id, fromSec: frame.meetingSec });
    }
    return spans.filter((span) => span.toSec === undefined || span.toSec > span.fromSec);
}

export interface ScreenTimeline extends ScreenCaptureCoverage {
    meeting: string;
    folder: string;
    displays: Array<{ id?: number; name?: string; frames: number }>;
    frames: TimelineFrame[];
    focusSpans?: DisplayFocusSpan[];
    /** Kept frames the OCR worker has not read yet; they are among the frames, as `pending`. */
    pending: number;
}

/**
 * Every frame of a meeting's screen recording in time order, each with the OCR lines that changed since the same
 * display's earlier frame. A frame's size is read once per display (every frame of one display has its size). Reads
 * only. `all` adds every line of each frame. `frame` keeps only the frame with that file (its changed lines still
 * compare with the display's earlier frame) and adds its every line.
 */
export async function screenTimeline(options: {
    store: MeetingStore;
    record: MeetingRecord;
    all?: boolean;
    frame?: string;
}): Promise<ScreenTimeline> {
    const { store, record } = options;
    const folder = store.folder(record.id);
    if (!hasFrameIndex(folder)) {
        throw new Error(`${record.id} has no screen recording (no frames.jsonl or ocr.jsonl)`);
    }

    const { lines: clock } = await CallTimeline.forRecord(record, store);
    const recorder = readRecorderState(store);
    const live =
        recorder.running && recorder.state?.meetingId === record.id && !recorder.state.paused
            ? recorder.state
            : undefined;
    const coverage = screenCaptureCoverage({ record, clock, live });
    const screenRows = readScreenRows(folder);
    const rows = screenRows.rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const sizes = new Map<number | undefined, { width: number; height: number }>();
    const previous = new Map<number | undefined, OcrBox[]>();
    const frames: TimelineFrame[] = [];
    const noFrame = () =>
        new Error(
            `No frame "${options.frame}" in ${record.id}. List the frames: ${toolCommand("meetings", "screen", record.id, "--timeline")}`
        );
    const wantedIndex = options.frame ? rows.findIndex((row) => row.file === options.frame) : -1;
    const wanted = rows[wantedIndex];

    if (options.frame && !wanted) {
        throw noFrame();
    }

    const earlier = wanted
        ? rows.slice(0, wantedIndex).findLastIndex((row) => row.displayId === wanted.displayId && !row.pending)
        : -1;

    for (const [index, row] of rows.entries()) {
        if (wanted && index > wantedIndex) {
            break;
        }

        if (wanted && row.displayId !== wanted.displayId) {
            continue;
        }
        const path = join(folder, row.file);
        let size = sizes.get(row.displayId);

        if (!size) {
            if (!existsSync(path)) {
                log.debug({ path }, "a frame file is gone (retention); its row is skipped");
                continue;
            }

            size = imageSize(path);
            sizes.set(row.displayId, size);
        }

        if (wanted && index !== wantedIndex && index !== earlier) {
            continue;
        }

        // A frame OCR has not read yet shows no lines and leaves its display's earlier lines as they were.
        const boxes = row.pending ? [] : frameBoxes(row.blocks, size).lines;
        const changed = row.pending ? [] : changedLines(previous.get(row.displayId), boxes);

        if (!row.pending) {
            previous.set(row.displayId, boxes);
        }

        if (wanted && index !== wantedIndex) {
            continue;
        }

        frames.push({
            file: row.file,
            path,
            at: row.at,
            ...framePlace(clock, row.at),
            ...(row.displayId !== undefined ? { displayId: row.displayId } : {}),
            ...(row.focusedDisplayId !== undefined ? { focusedDisplayId: row.focusedDisplayId } : {}),
            width: size.width,
            height: size.height,
            lineCount: boxes.length,
            changed,
            ...(options.all || options.frame ? { lines: boxes } : {}),
            ...(row.pending ? { pending: true } : {}),
        });
    }

    if (options.frame && frames.length === 0) {
        throw noFrame();
    }

    const names = new Map((record.recording?.displays ?? []).map((display) => [display.id, display.name]));
    const counts = new Map<number | undefined, number>();

    for (const frame of frames) {
        counts.set(frame.displayId, (counts.get(frame.displayId) ?? 0) + 1);
    }

    const focusSpans = displayFocusSpans(frames);
    return {
        meeting: record.id,
        folder,
        ...coverage,
        ...(focusSpans.length ? { focusSpans } : {}),
        displays: [...counts].map(([id, count]) => ({
            ...(id !== undefined ? { id } : {}),
            ...(id !== undefined && names.get(id) ? { name: names.get(id) } : {}),
            frames: count,
        })),
        frames,
        pending: screenRows.pending,
    };
}
