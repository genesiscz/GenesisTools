import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    boxesHolding,
    changedLines,
    foldText,
    frameBoxes,
    imageSize,
    matchingBoxes,
    type OcrBox,
    type OcrBoxLevel,
    type PixelBox,
    padBox,
} from "@genesiscz/utils/macos/ocr-boxes";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { z } from "zod";
import { CallTimeline } from "./call-timeline";
import { frameKey, hasFrameIndex, readIndexRows } from "./frame-index";
import { readRecorderState } from "./recorder-shared";
import {
    type DisplayFrames,
    framesAtPerDisplay,
    type OcrLine,
    ocrLineSchema,
    type RecordedSpan,
    recordedDisplaySpans,
    recordedSpans,
    type ScreenFrame,
    screenCaptureCoverage,
} from "./screen";
import { LineClock } from "./sound-clock";

const { log } = logger.scoped("meetings-screen-boxes");

const numeric = z.union([z.number(), z.string()]);

/** A full row of a meeting's `ocr.jsonl`: the frame, its change, and Vision's blocks (normalized bounds). */
export const ocrRowSchema = ocrLineSchema.extend({
    changePercent: z.number().optional(),
    reason: z.string().optional(),
    blocks: z
        .array(
            z.object({
                text: z.string(),
                confidence: z.number(),
                bounds: z.object({ x: numeric, y: numeric, width: numeric, height: numeric }),
            })
        )
        .default([]),
});
export type OcrRow = z.infer<typeof ocrRowSchema>;

/** Every row of `ocr.jsonl`, in the order the recorder wrote them; a row that does not parse is skipped. */
export function readOcrRows(path: string): OcrRow[] {
    const rows: OcrRow[] = [];

    for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) {
            continue;
        }

        let value: unknown;
        try {
            value = SafeJSON.parse(line, { strict: true });
        } catch (error) {
            log.debug({ path, error }, "an ocr.jsonl row is malformed");
            continue;
        }
        const parsed = ocrRowSchema.safeParse(value);

        if (parsed.success) {
            rows.push(parsed.data);
        } else {
            log.debug({ path, error: parsed.error.message }, "an ocr.jsonl row does not parse");
        }
    }

    return rows;
}

/**
 * A meeting's screen rows: every `ocr.jsonl` row, and each frame of the index that has none yet as a `pending` row
 * with no text, oldest first; `pending` counts those. A meeting whose OCR is behind still shows every kept frame.
 */
export function readScreenRows(folder: string, verifyCapture = false): { rows: OcrRow[]; pending: number } {
    const path = join(folder, "ocr.jsonl");
    const indexed = readIndexRows(folder);
    const captures = verifyCapture ? Map.groupBy(indexed, (row) => frameKey(row.file)) : undefined;
    const focused = new Map(
        indexed
            .filter((row) => row.focusedDisplayId !== undefined)
            .map((row) => [frameKey(row.file), row.focusedDisplayId!])
    );
    // A still-running older OCR worker may omit this capture metadata; the frame index is authoritative.
    const rows = (existsSync(path) ? readOcrRows(path) : []).map((row): OcrRow => {
        const matches = captures?.get(frameKey(row.file));
        if (verifyCapture && matches?.length !== 1) {
            return { ...row, text: "", blocks: [], pending: true };
        }
        const capture = matches?.[0];
        if (capture) {
            const agrees =
                Date.parse(row.at) === Date.parse(capture.at) &&
                (row.displayId === undefined || row.displayId === capture.displayId);
            return {
                ...row,
                at: capture.at,
                displayId: capture.displayId,
                focusedDisplayId: capture.focusedDisplayId,
                ...(!agrees ? { text: "", blocks: [], pending: true as const } : {}),
            };
        }

        const key = frameKey(row.file);
        return focused.has(key) ? { ...row, focusedDisplayId: focused.get(key) } : row;
    });
    const done = new Set(rows.map((row) => frameKey(row.file)));
    const waiting = indexed.filter((entry) => !done.has(frameKey(entry.file)));

    if (waiting.length === 0) {
        return { rows, pending: 0 };
    }

    const pendingRows: OcrRow[] = waiting.map((entry) => ({
        file: entry.file,
        at: entry.at,
        displayId: entry.displayId,
        ...(entry.focusedDisplayId !== undefined ? { focusedDisplayId: entry.focusedDisplayId } : {}),
        changePercent: entry.changePercent,
        reason: entry.reason,
        text: "",
        blocks: [],
        pending: true,
    }));
    const all = [...rows, ...pendingRows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    return { rows: all, pending: waiting.length };
}

export interface ScreenTextRegion {
    text: string;
    confidence: number;
    /** Normalized Vision bounds, origin at the bottom left of the frame. */
    bounds: PixelBox;
}

/** Spatial evidence from stored OCR alone. It never opens the referenced picture. */
export function screenTextRegions(row: OcrRow): ScreenTextRegion[] {
    const regions = new Map<string, ScreenTextRegion>();
    for (const block of row.blocks) {
        const text = block.text.trim();
        const x = Number(block.bounds.x);
        const y = Number(block.bounds.y);
        const width = Number(block.bounds.width);
        const height = Number(block.bounds.height);
        if (
            !text ||
            ![x, y, width, height].every(Number.isFinite) ||
            Object.values(block.bounds).some((part) => typeof part === "string" && !part.trim()) ||
            x < 0 ||
            y < 0 ||
            width <= 0 ||
            height <= 0 ||
            x + width > 1.00001 ||
            y + height > 1.00001 ||
            block.confidence < 0 ||
            block.confidence > 1
        ) {
            continue;
        }

        const key = SafeJSON.stringify([text, x, y, width, height]);
        const same = regions.get(key);
        if (!same || same.confidence < block.confidence) {
            regions.set(key, { text, confidence: block.confidence, bounds: { x, y, width, height } });
        }
    }

    return [...regions.values()];
}

/** The frames whose text holds `query` (without case and diacritics), oldest first, at most `limit`. */
export function framesMatching(rows: OcrRow[], query: string, limit: number): OcrRow[] {
    const wanted = foldText(query);
    return rows.filter((row) => wanted && foldText(row.text).includes(wanted)).slice(0, limit);
}

export interface ScreenBoxesRequest {
    /** The meeting folder (frames are `<folder>/<row.file>`). */
    folder: string;
    /** Every row of the meeting's `ocr.jsonl`: the earlier frame of a display comes from them. */
    rows: OcrRow[];
    /** The frames to draw, by their `file`. */
    files: string[];
    /** Boxes whose text holds this; without it, the boxes whose text the display's earlier frame did not show. */
    match?: string;
    level: OcrBoxLevel;
    outDir: string;
    /** Pixels around each crop. Default 12. */
    pad?: number;
    /** At most this many crops per frame, largest first. Default 24. */
    maxCrops?: number;
}

export interface ScreenBoxFrame {
    file: string;
    at: string;
    displayId?: number;
    selection: "match" | "changed";
    width: number;
    height: number;
    /** The selected boxes in frame pixels (top-left origin), numbered as drawn. */
    boxes: OcrBox[];
    /** The frame with the numbered boxes drawn; null when no box was selected. */
    annotated: string | null;
    /** One PNG per box (`<frame>.<n>.png`), in the order of `boxes`, up to `maxCrops`. */
    crops: string[];
}

function previousRow(rows: OcrRow[], row: OcrRow): OcrRow | undefined {
    const at = rows.findIndex((one) => one.file === row.file);
    return rows.slice(0, Math.max(0, at)).findLast((one) => one.displayId === row.displayId);
}

/**
 * For each frame: picks its line or block boxes (the match, or what changed since the display's earlier frame), draws
 * them numbered on the frame, and writes a crop of each, so a note can show only the part of the screen that matters.
 */
export async function renderScreenBoxes(request: ScreenBoxesRequest): Promise<ScreenBoxFrame[]> {
    // lazy: saves 101 ms of every meetings command that reads OCR rows (tools ts imports lazy, 2026-11-06): @napi-rs/canvas loads the system fonts at import, and only drawn boxes need it
    const { renderAnnotationPlan } = await import("@genesiscz/utils/image/render-plan");
    const pad = request.pad ?? 12;
    const maxCrops = request.maxCrops ?? 24;
    mkdirSync(request.outDir, { recursive: true });
    const results: ScreenBoxFrame[] = [];

    for (const file of request.files) {
        const row = request.rows.find((one) => one.file === file);
        const image = join(request.folder, file);

        if (!row || !existsSync(image)) {
            log.warn({ file, image }, "a frame for boxes is missing");
            continue;
        }

        const size = imageSize(image);
        const current = frameBoxes(row.blocks, size);
        const before = previousRow(request.rows, row);
        const lines = request.match
            ? matchingBoxes(current.lines, request.match)
            : changedLines(before ? frameBoxes(before.blocks, size).lines : undefined, current.lines);
        const boxes = request.level === "line" ? lines : boxesHolding(current.blocks, lines);
        const stem = basename(file, extname(file));
        const result: ScreenBoxFrame = {
            file,
            at: row.at,
            ...(row.displayId !== undefined ? { displayId: row.displayId } : {}),
            selection: request.match ? "match" : "changed",
            width: size.width,
            height: size.height,
            boxes,
            annotated: null,
            crops: [],
        };

        if (boxes.length > 0) {
            const drawn = await renderAnnotationPlan({
                input: image,
                annotations: boxes.map((box, index) => ({
                    kind: "box" as const,
                    rect: { x: box.x, y: box.y, w: box.width, h: box.height },
                    style: { strokeWidth: 3, radius: 4 },
                    label: { text: String(index + 1), position: "top-left" as const, style: { fontSize: 16 } },
                })),
            });
            result.annotated = join(request.outDir, `${stem}.boxes.png`);
            writeFileSync(result.annotated, drawn.png);
            const largest = boxes
                .map((box, index) => ({ box, index }))
                .sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)
                .slice(0, maxCrops)
                .sort((a, b) => a.index - b.index);

            for (const { box, index } of largest) {
                const rect = padBox(box, pad, size);
                const crop = await renderAnnotationPlan({
                    input: image,
                    annotations: [{ kind: "crop", rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } }],
                });
                const path = join(request.outDir, `${stem}.${index + 1}.png`);
                writeFileSync(path, crop.png);
                result.crops.push(path);
            }
        }

        results.push(result);
    }

    log.debug(
        { frames: results.length, boxes: results.reduce((sum, one) => sum + one.boxes.length, 0), out: request.outDir },
        "screen boxes written"
    );
    return results;
}

export interface MeetingScreenRequest {
    store: MeetingStore;
    record: MeetingRecord;
    /** A transcript time in seconds; without it, the frames that show `match`. */
    atSec?: number;
    /** How wide a window around `atSec`. Default 30. */
    windowSec?: number;
    match?: string;
    /** Without `atSec`: at most this many matching frames. Default 5. */
    limit?: number;
    /** Draw the boxes and write the crops (`renderScreenBoxes`). */
    boxes?: { level?: OcrBoxLevel; outDir: string; pad?: number; maxCrops?: number };
    /** Also return the OCR blocks of the picked frames (`frameBlocks`), from the rows this lookup reads anyway. */
    blocks?: true;
}

export interface MeetingScreen {
    /** The transcript's zero on the wall clock (ms). */
    zeroMs: number;
    spans: RecordedSpan[];
    /** False when the screen was not recorded at `atSec`. */
    recorded: boolean;
    displays: DisplayFrames[];
    /** A frame from inside a hole of the clock has no `meetingSec`: no second of the transcript is its time. */
    frames: Array<ScreenFrame & { meetingSec?: number }>;
    boxes?: ScreenBoxFrame[];
    /** Kept frames the OCR worker has not read yet; they are among the frames, as `pending` with no text. */
    pending: number;
    /** With `blocks`: each picked frame's OCR blocks, by its file. */
    frameBlocks?: Record<string, OcrRow["blocks"]>;
}

/** The running recorder's display intervals when it records this meeting; they are newer than the record's. */
function liveDisplaySpans(store: MeetingStore, meetingId: string) {
    const live = readRecorderState(store);
    return live.running && live.state?.meetingId === meetingId ? live.state.displaySpans : undefined;
}

/** A meeting's kept frames and when the recorder covered the screen, read once for many moments. */
export interface ScreenRecordRead {
    folder: string;
    /** The transcript's lines on the wall clock. */
    clock: LineClock;
    /** A measured upper bound for wall-clock alignment, when the upstream reader has one. */
    clockUncertaintySec?: number;
    /** Same meeting whose transcript the caller supplies, when bound by the recorder reader. */
    meetingId?: string;
    rows: OcrRow[];
    /** The rows as frames, without their OCR blocks. */
    lines: OcrLine[];
    /** Kept frames the OCR worker has not read yet. */
    pending: number;
    spans: RecordedSpan[];
    displaySpans?: Array<RecordedSpan & { displayId: number }>;
}

export function readScreenRecord(options: {
    store: MeetingStore;
    record: MeetingRecord;
    zeroMs: number;
    /** Use bounded saved coverage only. No live recorder lookup or indefinite frame carry. */
    savedOnly?: boolean;
}): ScreenRecordRead {
    const { store, record } = options;
    const folder = store.folder(record.id);
    const clock = LineClock.of(folder, options.zeroMs);
    const { rows, pending } = readScreenRows(folder, options.savedOnly);
    const saved = options.savedOnly ? screenCaptureCoverage({ record, clock, nowMs: options.zeroMs }) : undefined;
    const wall = ({ fromSec, toSec }: { fromSec: number; toSec: number }) => ({
        fromMs: clock.msAt(fromSec),
        toMs: clock.msAt(toSec),
    });
    return {
        folder,
        clock,
        ...(saved ? { meetingId: record.id } : {}),
        rows,
        lines: rows.map((row) => ocrLineSchema.parse(row)),
        pending,
        spans: saved ? (saved.recordingSpans ?? []).map(wall) : recordedSpans(record),
        // Full timeline coverage is required to prove a missing display. A positive
        // frame only needs both closed spans at its own instant. The timeline
        // intersects these with recording spans and never carries text across a gap.
        displaySpans: saved
            ? recordedDisplaySpans(record, { live: record.recording?.displaySpans?.filter((span) => !!span.to) ?? [] })
            : recordedDisplaySpans(record, { live: liveDisplaySpans(store, record.id) }),
    };
}

/** The frames on each display at a transcript second: those within half the window of it, and the one still shown. */
export function screenFramesAt(read: ScreenRecordRead, atSec: number, windowSec: number) {
    return framesAtPerDisplay({
        lines: read.lines,
        spans: read.spans,
        displaySpans: read.displaySpans,
        targetMs: read.clock.msAt(atSec),
        windowMs: windowSec * 1000,
        near: { fromMs: read.clock.msAt(atSec - windowSec / 2), toMs: read.clock.msAt(atSec + windowSec / 2) },
    });
}

/** The frames of a meeting at a transcript moment or for a search text, with their boxes when asked. */
export async function meetingScreen(request: MeetingScreenRequest): Promise<MeetingScreen> {
    const { store, record } = request;
    const folder = store.folder(record.id);
    if (!hasFrameIndex(folder)) {
        throw new Error(`${record.id} has no screen recording (no frames.jsonl or ocr.jsonl)`);
    }

    if (request.atSec === undefined && !request.match) {
        throw new Error("give a transcript time (atSec) or a text to match");
    }

    const read = readScreenRecord({ store, record, zeroMs: (await CallTimeline.forRecord(record, store)).zeroMs });
    const { clock, rows, pending, spans } = read;
    const picked =
        request.atSec === undefined
            ? {
                  recorded: true,
                  displays: [
                      {
                          frames: framesMatching(rows, request.match ?? "", request.limit ?? 5).map((row) =>
                              ocrLineSchema.parse(row)
                          ),
                      },
                  ],
              }
            : screenFramesAt(read, request.atSec, request.windowSec ?? 30);
    const frames = picked.displays
        .flatMap((display) => display.frames)
        .map((frame) => {
            const atMs = Date.parse(frame.at);
            return clock.holds(atMs) ? { ...frame, meetingSec: clock.secAt(atMs) } : frame;
        });
    const screen: MeetingScreen = {
        zeroMs: clock.zeroMs,
        spans,
        recorded: picked.recorded,
        displays: picked.displays,
        frames,
        pending,
    };

    if (request.blocks) {
        const files = new Set(frames.map((frame) => frame.file));
        screen.frameBlocks = Object.fromEntries(
            rows.filter((row) => files.has(row.file)).map((row) => [row.file, row.blocks])
        );
    }

    if (request.boxes) {
        screen.boxes = await renderScreenBoxes({
            folder,
            rows,
            files: [...new Set(frames.map((frame) => frame.file))],
            ...(request.match ? { match: request.match } : {}),
            level: request.boxes.level ?? "block",
            outDir: request.boxes.outDir,
            ...(request.boxes.pad !== undefined ? { pad: request.boxes.pad } : {}),
            ...(request.boxes.maxCrops !== undefined ? { maxCrops: request.boxes.maxCrops } : {}),
        });
    }

    return screen;
}
