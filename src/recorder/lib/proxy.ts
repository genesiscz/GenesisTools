import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { concurrentMap } from "@genesiscz/utils/async";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { isInsideDir } from "@genesiscz/utils/fs/canonical";
import { FileIdentityCache, fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { imageSize } from "@genesiscz/utils/macos/ocr-boxes";
import type { AudioFacts } from "@genesiscz/utils/recording-editor/audio-lanes";
import type { EditIssue } from "@genesiscz/utils/recording-editor/check";
import { concatList } from "@genesiscz/utils/recording-editor/ffmpeg";
import { framesMovieEndUs, readFrameFolder, type SourceFrame } from "@genesiscz/utils/recording-editor/source";
import { audioFileDurationUs } from "@genesiscz/utils/recording-editor/voiceovers";
import type { AudioSource } from "@genesiscz/utils/screen-recorder/control";
import {
    type RecordingManifest,
    readRecordingManifest,
    readRecordingManifestSafe,
} from "@genesiscz/utils/screen-recorder/library";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { RECORDING_MOVIES } from "./library";

const { log } = logger.scoped("recorder-proxy");

/** An audio piece of a frames recording: `audio/<epoch ms>-d<display>-audio-<source>.m4a`. */
const AUDIO_PIECE = /^(\d+(?:\.\d+)?)-d(\d+)-audio-(mic|system)\.m4a$/;
/** H.264 needs even sides; frames of a display with an odd size lose one pixel. */
const EVEN_SIZE = "scale=trunc(iw/2)*2:trunc(ih/2)*2";

/**
 * The video filter for the frame sizes of a recording's displays: one size keeps the frames as they are (even sides);
 * several sizes (displays of different shapes) fit each frame into the largest width and height with black bars,
 * because one H.264 stream cannot change its size and ffmpeg would stretch every later frame to the first one's.
 */
export function proxyVideoFilter(sizes: ReadonlyArray<{ width: number; height: number }>): string {
    const canvas = proxyCanvas(sizes);

    if (!canvas.letterboxed) {
        return EVEN_SIZE;
    }

    const { width, height } = canvas;
    return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;
}

/**
 * The proxy's picture for the frame sizes of a recording's displays, as proxyVideoFilter makes it: one size fills the
 * picture; several are each fitted into the largest width and height (even sides) and centred with black bars.
 */
export function proxyCanvas(sizes: ReadonlyArray<{ width: number; height: number }>): {
    width: number;
    height: number;
    letterboxed: boolean;
} {
    const distinct = new Set(sizes.map((size) => `${size.width}x${size.height}`));

    if (distinct.size <= 1) {
        return { width: sizes[0]?.width ?? 0, height: sizes[0]?.height ?? 0, letterboxed: false };
    }

    const even = (value: number) => Math.ceil(value / 2) * 2;
    return {
        width: even(Math.max(...sizes.map((size) => size.width))),
        height: even(Math.max(...sizes.map((size) => size.height))),
        letterboxed: true,
    };
}

/**
 * A box of a frame (fractions of it, from its top left) as fractions of the proxy's picture, so it covers the same
 * text in the movie: the frame's own fractions when one size fills the picture, else moved and scaled by its bars.
 */
export function boxInProxy(
    box: { x: number; y: number; width: number; height: number },
    frame: { width: number; height: number },
    canvas: { width: number; height: number; letterboxed: boolean }
): { x: number; y: number; width: number; height: number } {
    if (!canvas.letterboxed) {
        return { ...box };
    }

    const scale = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    const shown = { width: frame.width * scale, height: frame.height * scale };
    const left = (canvas.width - shown.width) / 2;
    const top = (canvas.height - shown.height) / 2;
    return {
        x: (left + box.x * shown.width) / canvas.width,
        y: (top + box.y * shown.height) / canvas.height,
        width: (box.width * shown.width) / canvas.width,
        height: (box.height * shown.height) / canvas.height,
    };
}

/**
 * A box of the proxy's picture (fractions of it, from its top left) as fractions of a frame shown in it: the inverse of
 * boxInProxy, so a box made over one picture can be placed in another. A box over the bars falls outside 0...1.
 */
export function boxInFrame(
    box: { x: number; y: number; width: number; height: number },
    frame: { width: number; height: number },
    canvas: { width: number; height: number; letterboxed: boolean }
): { x: number; y: number; width: number; height: number } {
    if (!canvas.letterboxed) {
        return { ...box };
    }

    const scale = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    const shown = { width: frame.width * scale, height: frame.height * scale };
    const left = (canvas.width - shown.width) / 2;
    const top = (canvas.height - shown.height) / 2;
    return {
        x: (box.x * canvas.width - left) / shown.width,
        y: (box.y * canvas.height - top) / shown.height,
        width: (box.width * canvas.width) / shown.width,
        height: (box.height * canvas.height) / shown.height,
    };
}

/** The pixel size of each display's first frame (frames of one display share a size); a missing file is left out. */
export function frameSizesOf(
    frames: readonly SourceFrame[]
): Map<number | undefined, { width: number; height: number }> {
    const firstOf = new Map<number | undefined, string>();

    for (const frame of frames) {
        if (!firstOf.has(frame.displayId)) {
            firstOf.set(frame.displayId, frame.path);
        }
    }

    return new Map(
        [...firstOf].filter(([, path]) => existsSync(path)).map(([id, path]) => [id, imageSize(path)] as const)
    );
}

export interface ProxyResult {
    path: string;
    frames: number;
    /** The sound parts the movie mixes, each source once at each moment (`audioOncePerSource`). */
    audioPieces: number;
    /** The display of the whole movie, when one display is shown throughout. */
    displayId?: number;
    /** Which display the movie shows when (`proxy.json`). */
    plan: DisplayPlan;
}

/** Which display a frames recording of several displays shows: one display, or per window the one that changed most. */
export const PROXY_DISPLAY_POLICIES = ["most-change"] as const;
export type ProxyDisplay = number | (typeof PROXY_DISPLAY_POLICIES)[number];

export interface DisplayRange {
    fromUs: number;
    /** Exclusive; the last range ends at Infinity on read and at the last frame's time in `proxy.json`. */
    toUs: number;
    displayId: number;
}

export const displayPlanSchema = z.object({
    version: z.literal(1),
    policy: z.enum(["most-change", "display"]),
    windowSec: z.number(),
    ranges: z.array(z.object({ fromUs: z.number(), toUs: z.number(), displayId: z.number() })),
});
export type DisplayPlan = z.infer<typeof displayPlanSchema>;
const audioRowSchema = z.object({ file: z.string(), at: z.string() });
/** A closed segment of the continuous sound: it names its source, so it shares the timeline with the piece tracks. */
const soundSegmentRowSchema = audioRowSchema.extend({
    source: z.enum(["mic", "system"]),
    zeroAt: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
});

export const PROXY_PLAN_FILE = "proxy.json";
const DEFAULT_WINDOW_SEC = 10;

/**
 * Per window of `windowUs`, the display whose frames changed most: the sum of their change percents (a frame without
 * one counts 1, since a frame is kept only when the screen changed). A window without frames, or a tie, keeps the
 * display before it, so the movie does not flicker between screens. Consecutive windows of one display merge.
 */
export function planMostChange(frames: readonly SourceFrame[], windowUs: number): DisplayRange[] {
    if (!Number.isSafeInteger(windowUs) || windowUs <= 0) {
        throw new Error("proxy window must round to a positive number of microseconds");
    }

    const displays = [...new Set(frames.map((frame) => frame.displayId).filter((id) => id !== undefined))];

    if (displays.length === 0) {
        return [];
    }

    const endUs = Math.max(...frames.map((frame) => frame.atUs)) + 1;
    const ranges: DisplayRange[] = [];
    let current = frames.find((frame) => frame.displayId !== undefined)?.displayId ?? displays[0];

    const windows = new Map<number, Map<number, number>>();

    for (const frame of frames) {
        if (frame.displayId === undefined) {
            continue;
        }

        const fromUs = Math.floor(frame.atUs / windowUs) * windowUs;
        const score = windows.get(fromUs) ?? new Map<number, number>();
        const weight = frame.changePercent && frame.changePercent > 0 ? frame.changePercent : 1;
        score.set(frame.displayId, (score.get(frame.displayId) ?? 0) + weight);
        windows.set(fromUs, score);
    }

    for (const [fromUs, score] of [...windows].sort(([a], [b]) => a - b)) {
        const previous = ranges.at(-1);

        if (previous) {
            previous.toUs = fromUs;
        } else if (fromUs > 0) {
            ranges.push({ fromUs: 0, toUs: fromUs, displayId: current });
        }

        const best = Math.max(0, ...score.values());

        if (best > 0 && (score.get(current) ?? 0) < best) {
            current = [...score].find(([, value]) => value === best)?.[0] ?? current;
        }

        const last = ranges.at(-1);

        if (last && last.displayId === current) {
            last.toUs = fromUs + windowUs;
        } else {
            ranges.push({ fromUs, toUs: fromUs + windowUs, displayId: current });
        }
    }

    const last = ranges.at(-1);

    if (last) {
        last.toUs = Math.ceil(endUs / windowUs) * windowUs;
    }

    return ranges;
}

/** `ranges` with each override laid over them: inside an override its display wins. */
export function overrideRanges(ranges: readonly DisplayRange[], overrides: readonly DisplayRange[]): DisplayRange[] {
    let result = [...ranges];

    for (const over of overrides) {
        const cut: DisplayRange[] = [];

        for (const range of result) {
            if (range.toUs <= over.fromUs || range.fromUs >= over.toUs) {
                cut.push(range);
                continue;
            }

            if (range.fromUs < over.fromUs) {
                cut.push({ ...range, toUs: over.fromUs });
            }

            if (range.toUs > over.toUs) {
                cut.push({ ...range, fromUs: over.toUs });
            }
        }

        result = [...cut, over].sort((a, b) => a.fromUs - b.fromUs);
    }

    return result.reduce<DisplayRange[]>((merged, range) => {
        const last = merged.at(-1);

        if (last && last.displayId === range.displayId && last.toUs >= range.fromUs) {
            last.toUs = Math.max(last.toUs, range.toUs);
        } else {
            merged.push({ ...range });
        }

        return merged;
    }, []);
}

/**
 * The frames the movie shows for a plan: in each range the frames of its display, led by the frame of that display that
 * was still on its screen when the range starts. The first frame is moved to 0, so movie time is recording time. An
 * empty range (a plan saved with a switch past the last frame) shows nothing, so it never pulls in a frame at its start.
 */
export function framesForPlan(frames: readonly SourceFrame[], ranges: readonly DisplayRange[]): SourceFrame[] {
    const shown: SourceFrame[] = [];
    const live = ranges.filter((range) => range.toUs > range.fromUs);

    for (const [index, range] of live.entries()) {
        const toUs = index === live.length - 1 ? Number.POSITIVE_INFINITY : range.toUs;
        const own = frames.filter((frame) => frame.displayId === range.displayId);
        const lead = own.findLast((frame) => frame.atUs <= range.fromUs) ?? own.find((frame) => frame.atUs < toUs);

        if (lead) {
            shown.push({ ...lead, atUs: range.fromUs });
        }

        shown.push(...own.filter((frame) => frame !== lead && frame.atUs > range.fromUs && frame.atUs < toUs));
    }

    const ordered = shown.sort((a, b) => a.atUs - b.atUs);
    return ordered.length > 0 ? [{ ...ordered[0], atUs: 0 }, ...ordered.slice(1)] : ordered;
}

/** What a proxy shows: a display policy with overrides, or exactly a saved plan. */
export interface ProxyOptions {
    /** One display, or `most-change` (default): per window the display whose frames changed most. */
    display?: ProxyDisplay;
    /** The window of `most-change`, in seconds. Default 10. */
    windowSec?: number;
    /** Ranges that show a given display whatever the policy picks. */
    overrides?: DisplayRange[];
    /** Exactly this plan (a copy of an earlier proxy.json, to put it back): no policy pick and no overrides. */
    plan?: Pick<DisplayPlan, "policy" | "windowSec" | "ranges">;
}

/** A display plan from untrusted JSON (a copy of proxy.json), or a readable error. */
export function parseDisplayPlan(raw: unknown): DisplayPlan {
    return displayPlanSchema.parse(raw);
}

/**
 * The display ranges a proxy shows and the plan it saves: the policy's pick (one display, or the most change per
 * window) with the overrides laid over it, or exactly `options.plan`, whose displays must all have frames.
 */
export function chosenPlan(frames: readonly SourceFrame[], options: ProxyOptions): DisplayPlan {
    const displays = new Set(frames.map((frame) => frame.displayId).filter((id) => id !== undefined));
    const endUs = frames.length > 0 ? frames[frames.length - 1].atUs + 1 : 1;

    if (options.plan) {
        const windowUs = Math.round(options.plan.windowSec * 1_000_000);
        if (!Number.isSafeInteger(windowUs) || windowUs <= 0) {
            throw new Error("proxy plan window must round to positive microseconds");
        }

        if (options.display !== undefined || (options.overrides?.length ?? 0) > 0) {
            throw new Error("a plan is the whole display plan; give it without a display or switches");
        }

        const missing = options.plan.ranges.find((range) => !displays.has(range.displayId));

        if (missing) {
            throw new Error(
                `the plan shows display ${missing.displayId}, which has no frames; there are ${[...displays].join(", ") || "none"}`
            );
        }

        return { version: 1, ...options.plan, ranges: options.plan.ranges.map((range) => ({ ...range })) };
    }

    const windowSec = options.windowSec ?? DEFAULT_WINDOW_SEC;
    const windowUs = Math.round(windowSec * 1_000_000);

    if (!Number.isSafeInteger(windowUs) || windowUs <= 0) {
        throw new Error("proxy window must round to a positive number of microseconds");
    }

    const single = typeof options.display === "number" ? options.display : undefined;

    if (single !== undefined && !displays.has(single)) {
        throw new Error(`there are no frames of display ${single}; there are ${[...displays].join(", ") || "none"}`);
    }

    const base =
        single !== undefined ? [{ fromUs: 0, toUs: endUs, displayId: single }] : planMostChange(frames, windowUs);
    const ranges = overrideRanges(base, options.overrides ?? []);
    return {
        version: 1,
        policy: single !== undefined ? "display" : "most-change",
        windowSec,
        // A switch past the last frame leaves a piece of the plan after the end: clamped, it would start after it ends.
        ranges: ranges
            .map((range) => ({ ...range, toUs: Math.min(range.toUs, endUs) }))
            .filter((range) => range.toUs > range.fromUs),
    };
}

/** The display plan a proxy was made with, or undefined for a proxy from before plans (or none). */
export function readDisplayPlan(folder: string): DisplayPlan | undefined {
    const path = join(folder, PROXY_PLAN_FILE);

    if (!existsSync(path)) {
        return undefined;
    }

    const parsed = displayPlanSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    return parsed.success ? parsed.data : undefined;
}

/**
 * An audio file of a meeting: `audio.jsonl` rows `{ file, at }` (wall time of the piece's start). A file outside the
 * folder (by its path or through a symlink) is not mixed.
 */
function meetingAudioPieces(folder: string, startedMs: number): Array<{ path: string; delayMs: number }> {
    return audioIndexRows(folder, audioRowSchema)
        .map((row) => ({ path: join(folder, row.file), delayMs: Math.max(0, Date.parse(row.at) - startedMs) }))
        .filter((piece) => existsSync(piece.path) && isInsideDir(folder, piece.path));
}

/** The rows of `audio.jsonl` that `schema` reads; a row that is not JSON is skipped with a warning. */
function audioIndexRows<T>(folder: string, schema: z.ZodType<T>): T[] {
    const index = join(folder, "audio.jsonl");

    if (!existsSync(index)) {
        return [];
    }

    return readFileSync(index, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .flatMap((line) => {
            try {
                const row = schema.safeParse(SafeJSON.parse(line, { strict: true }));
                return row.success ? [row.data] : [];
            } catch (err) {
                log.warn({ err, index }, "skipping malformed audio index row");
                return [];
            }
        });
}

/** The segments of the continuous sound, which recording.json does not list. */
function soundSegmentPieces(folder: string, origin: number) {
    return audioIndexRows(folder, soundSegmentRowSchema)
        .map((row) => ({
            path: join(folder, row.file),
            source: row.source,
            durationMs: row.durationMs,
            delayMs: Math.round(Date.parse(row.zeroAt ?? row.at) - origin),
        }))
        .filter((piece) => existsSync(piece.path) && isInsideDir(folder, piece.path));
}

/** A sound file the proxy can mix, placed `delayMs` after the recording's start. */
export interface ProxyAudioPiece {
    path: string;
    delayMs: number;
    /** What a frames recording's piece recorded; a meeting's pieces have none and play as they are. */
    source?: AudioSource;
    displayId?: number;
    /** The file's length; absent when neither recording.json nor ffprobe knew it, and then the piece hides nothing. */
    durationMs?: number;
    /** A screen piece beside the continuous sound: its file may run past `durationMs`, and that part never plays. */
    trimmed?: boolean;
}

/** What the proxy mixes of one piece: the whole file, or its `part` (ms of the file), placed at `delayMs`. */
export interface ProxyAudioSegment {
    path: string;
    delayMs: number;
    part?: { fromMs: number; toMs: number };
}

/**
 * A part of a duplicate piece this short is the start and stop jitter of the captures of one run (30 ms in a recording
 * of two displays), not sound the kept piece missed.
 */
const AUDIO_JITTER_MS = 50;

/**
 * The parts of the audio pieces that play each source once at each moment. Every display capture of a frames
 * recording records the same sound, so the pieces of one source overlap: the longest keeps its whole span (then the
 * earliest, then the lowest display id), and a shorter piece adds only what no piece before it covers, such as the
 * run-on of a capture whose twin lost its display. Pieces of different sources (mic and system) and pieces in sequence
 * all play. The choice does not follow the display plan, so a display switch remakes the proxy with the same sound.
 */
export function audioOncePerSource(pieces: readonly ProxyAudioPiece[]): ProxyAudioSegment[] {
    const segments: ProxyAudioSegment[] = [];
    const bySource = new Map<AudioSource, Array<ProxyAudioPiece & { durationMs: number }>>();

    for (const piece of pieces) {
        const { source, durationMs } = piece;

        if (source === undefined || durationMs === undefined) {
            segments.push({ path: piece.path, delayMs: piece.delayMs });
            continue;
        }

        bySource.set(source, [...(bySource.get(source) ?? []), { ...piece, durationMs }]);
    }

    for (const same of bySource.values()) {
        const covered: Array<[number, number]> = [];
        const ranked = same.sort(
            (a, b) => b.durationMs - a.durationMs || a.delayMs - b.delayMs || (a.displayId ?? 0) - (b.displayId ?? 0)
        );

        for (const piece of ranked) {
            const fromMs = piece.delayMs;
            const toMs = piece.delayMs + piece.durationMs;

            for (const [partFrom, partTo] of uncoveredParts(fromMs, toMs, covered)) {
                if (partFrom === fromMs && partTo === toMs && !piece.trimmed) {
                    segments.push({ path: piece.path, delayMs: fromMs });
                } else if (partTo - partFrom >= AUDIO_JITTER_MS) {
                    segments.push({
                        path: piece.path,
                        delayMs: partFrom,
                        part: { fromMs: partFrom - fromMs, toMs: partTo - fromMs },
                    });
                }
            }

            covered.push([fromMs, toMs]);
        }
    }

    return segments.sort((a, b) => a.delayMs - b.delayMs);
}

/** The parts of `[fromMs, toMs)` that no span of `covered` holds. */
function uncoveredParts(
    fromMs: number,
    toMs: number,
    covered: ReadonlyArray<readonly [number, number]>
): Array<[number, number]> {
    const parts: Array<[number, number]> = [];
    let atMs = fromMs;

    for (const [coverFrom, coverTo] of [...covered].sort((a, b) => a[0] - b[0])) {
        if (coverFrom >= toMs) {
            break;
        }

        if (coverFrom > atMs) {
            parts.push([atMs, coverFrom]);
        }

        atMs = Math.max(atMs, coverTo);
    }

    if (atMs < toMs) {
        parts.push([atMs, toMs]);
    }

    return parts;
}

const frameSoundTrack = z.object({
    source: z.enum(["mic", "system"]),
    path: z.string().min(1).optional(),
    startedAtMs: z.number().optional(),
    startOffsetMs: z.number().optional(),
    displayId: z.number().optional(),
    durationMs: z.number().nonnegative().optional(),
    warnings: z.array(z.string()).optional(),
});

function frameSoundTracks(manifest: RecordingManifest | undefined) {
    const tracks = manifest?.settings.kind === "video" ? undefined : manifest?.settings.tracks;
    return Array.isArray(tracks)
        ? tracks.flatMap((track) => {
              const parsed = frameSoundTrack.safeParse(track);
              return parsed.success ? [parsed.data] : [];
          })
        : [];
}

const pieceLengths = new FileIdentityCache<Promise<number | undefined>>({ limit: 2048 });

/** A piece's length by ffprobe, coalesced until the file changes. Failed probes can be retried. */
async function probedLengthMs(path: string): Promise<number | undefined> {
    const identity = fileIdentity(path);
    if (!identity) {
        return undefined;
    }
    const cached = pieceLengths.get(path, identity);
    if (cached) {
        return cached;
    }
    const reading = audioFileDurationUs(path)
        .then((us) => us / 1000)
        .catch((err: unknown) => {
            if (pieceLengths.get(path, identity) === reading) {
                pieceLengths.delete(path);
            }
            log.warn({ err, path }, "audio piece of unknown length; it is mixed whole");
            return undefined;
        });
    pieceLengths.set(path, identity, reading);
    return reading;
}

function existingTrackPath(folder: string, path: string): string | undefined {
    const local = localTrackFile(folder, path);
    const resolved = local && join(folder, local);
    return resolved && existsSync(resolved) ? resolved : undefined;
}

function legacyAudioNames(folder: string): string[] {
    const dir = join(folder, "audio");
    return existsSync(dir) ? readdirSync(dir) : [];
}

/** Every source piece a proxy may read, even before it has prepared a per-source mix. */
export function proxyAudioInputPaths(movie: string): string[] {
    if (basename(movie) !== PROXY_FILE) {
        return [];
    }
    const folder = dirname(movie);
    const manifest = readRecordingManifestSafe(folder)?.manifest;
    if (!manifest || manifest.settings.kind === "video") {
        return [];
    }
    const declared = frameSoundTracks(manifest).flatMap(({ path }) => {
        const local = path && existingTrackPath(folder, path);
        return local ? [local] : [];
    });
    return [
        ...new Set([
            ...declared,
            ...legacyAudioNames(folder)
                .filter((name) => AUDIO_PIECE.test(name))
                .map((name) => join(folder, "audio", name)),
            ...soundSegmentPieces(folder, Date.parse(manifest.startedAt)).map((piece) => piece.path),
        ]),
    ];
}

/** Both mixes use the same pieces and clock, including files from captures before the manifest listed tracks. */
async function libraryAudioPieces(folder: string, manifest?: RecordingManifest) {
    const pieces = new Map<string, ProxyAudioPiece & { source: AudioSource }>();
    const origin = manifest ? Date.parse(manifest.startedAt) : NaN;
    let complete = true;
    if (!Number.isFinite(origin) || manifest?.settings.kind === "video") {
        return { pieces: [], complete };
    }

    const audioDir = join(folder, "audio");
    for (const name of legacyAudioNames(folder)) {
        const match = AUDIO_PIECE.exec(name);
        if (match) {
            const path = join(audioDir, name);
            pieces.set(path, {
                path,
                source: match[3] === "mic" ? "mic" : "system",
                displayId: Number(match[2]),
                delayMs: Math.round(Number(match[1]) - origin),
            });
        }
    }

    for (const track of frameSoundTracks(manifest)) {
        if (!track.path) {
            continue;
        }
        const path = existingTrackPath(folder, track.path);
        if (!path) {
            complete = false;
            continue;
        }
        const named = pieces.get(path);
        const start = track.startedAtMs !== undefined ? track.startedAtMs - origin : (named?.delayMs ?? 0);
        pieces.set(path, {
            path,
            source: track.source,
            durationMs: track.durationMs,
            displayId: track.displayId ?? named?.displayId,
            delayMs: Math.round(start + (track.startOffsetMs ?? 0)),
        });
    }

    // A recording with no piece sound left plays its whole index (`meetingAudioPieces`).
    if (pieces.size > 0) {
        const segments = soundSegmentPieces(folder, origin);
        for (const piece of pieces.values()) {
            // Its length was cut where the continuous sound took over; the file still holds what follows.
            piece.trimmed =
                piece.durationMs !== undefined && segments.some((segment) => segment.source === piece.source);
        }
        for (const segment of segments) {
            pieces.set(segment.path, segment);
        }
    }

    const result = [...pieces.values()];
    // Duration only breaks ties between overlapping pieces of the same source.
    const counts = { mic: 0, system: 0 };
    for (const piece of result) {
        counts[piece.source]++;
    }
    const probes = await concurrentMap({
        items: result.filter((piece) => counts[piece.source] > 1 && piece.durationMs === undefined),
        concurrency: 4,
        fn: (piece) => probedLengthMs(piece.path),
    });
    for (const [piece, duration] of probes) {
        piece.durationMs = duration;
    }
    return { pieces: result, complete };
}

/** The ffmpeg filter that places one segment (input `index + 1`) at its time, as `[a<index>]`. */
function audioSegmentFilter(segment: ProxyAudioSegment, index: number, firstInput: number): string {
    const start = (segment.part?.fromMs ?? 0) + Math.max(0, -segment.delayMs);
    const end = segment.part ? `:end=${(segment.part.toMs / 1000).toFixed(3)}` : "";
    const trim = start || end ? `atrim=start=${(start / 1000).toFixed(3)}${end},asetpts=PTS-STARTPTS,` : "";
    return `[${index + firstInput}:a]${trim}adelay=${Math.max(0, Math.round(segment.delayMs))}:all=1[a${index}]`;
}

function audioMix(segments: readonly ProxyAudioSegment[], firstInput: number): string {
    return (
        segments.map((segment, i) => audioSegmentFilter(segment, i, firstInput)).join(";") +
        ";" +
        segments.map((_, i) => `[a${i}]`).join("") +
        `amix=inputs=${segments.length}:normalize=0[aout]`
    );
}

/** The editor's proxy movie in a frames recording's folder. */
export const PROXY_FILE = "proxy.mp4";

/** A track path in a copied recording may still point to the original capture's audio folder. */
function localTrackFile(folder: string, path: string): string | undefined {
    const local = relative(folder, resolve(folder, path));
    if (local && local !== ".." && !local.startsWith("../")) {
        return local;
    }

    return isAbsolute(path) ? join("audio", basename(path)) : undefined;
}

/** Recording warnings for Movie.check(), including a source for which the recorder produced no file. */
export function recordingAudioIssues(movie: string): EditIssue[] {
    if (basename(movie) !== PROXY_FILE) {
        return [];
    }

    const manifest = readRecordingManifestSafe(dirname(movie))?.manifest;
    return frameSoundTracks(manifest).flatMap((track) => {
        const name = track.source === "mic" ? "Microphone" : "System sound";
        const messages = track.warnings?.filter(Boolean) ?? [];
        if (!track.path || !existingTrackPath(dirname(movie), track.path)) {
            const issue = track.path ? `${name} file is missing: ${track.path}.` : `${name} recorded no file.`;
            return [
                {
                    severity: "check" as const,
                    kind: "recording-audio-warning",
                    item: `audio source ${track.source}`,
                    message: [issue, ...messages].join(" "),
                },
            ];
        }

        return messages.map((message) => ({
            severity: "check" as const,
            kind: "recording-audio-warning",
            item: `audio source ${track.source}`,
            message: `${name}: ${message}`,
        }));
    });
}

/**
 * A lane has one file. For piecewise captures the proxy writer keeps a per-source mix of the same non-overlapping
 * segments as the proxy. A read of an older proxy still plays the entire movie mix until the editor prepares them.
 */
async function soundSources(options: {
    folder: string;
    pieces: ProxyAudioPiece[];
    prepare: boolean;
}): Promise<AudioFacts["mixedFrom"]> {
    const { folder, pieces, prepare } = options;
    const mixedFrom: AudioFacts["mixedFrom"] = [];
    for (const source of ["mic", "system"] as const) {
        const parts = audioOncePerSource(pieces.filter((piece) => piece.source === source));
        const first = parts[0];
        if (!first) {
            continue;
        }
        if (parts.length === 1 && !first.part && Math.abs(first.delayMs) <= 600_000) {
            mixedFrom.push({ source, file: relative(folder, first.path), offsetMs: first.delayMs });
            continue;
        }

        const inputs = parts.map((part) => {
            const stat = statSync(part.path);
            return { ...part, path: relative(folder, part.path), bytes: stat.size, mtime: stat.mtimeMs };
        });
        const digest = createHash("sha256").update(SafeJSON.stringify(inputs)).digest("hex").slice(0, 16);
        const file = `proxy-${source}-${digest}.m4a`;
        const target = join(folder, file);
        if (!existsSync(target)) {
            if (!prepare) {
                return [];
            }

            const partial = join(folder, `.${randomUUID()}.partial.m4a`);
            try {
                await runVideoCommand({
                    command: [
                        "ffmpeg",
                        "-nostdin",
                        "-v",
                        "error",
                        ...parts.flatMap((part) => ["-i", part.path]),
                        "-filter_complex",
                        audioMix(parts, 0),
                        "-map",
                        "[aout]",
                        "-c:a",
                        "aac",
                        "-b:a",
                        "160k",
                        partial,
                    ],
                    timeoutMs: 10 * 60_000,
                });
                await rename(partial, target);
            } finally {
                await rm(partial, { force: true });
            }
        }

        mixedFrom.push({ source, file, offsetMs: 0 });
    }

    return mixedFrom;
}

export async function proxySoundSources(options: {
    folder: string;
    manifest?: RecordingManifest;
    prepare: boolean;
}): Promise<AudioFacts["mixedFrom"]> {
    const { pieces, complete } = await libraryAudioPieces(options.folder, options.manifest);
    // If an original piece went away, only the proxy still has the complete recording.
    return complete ? soundSources({ ...options, pieces }) : [];
}

/**
 * Makes `proxy.mp4` for a frames recording so the editor can open it: each kept frame of one display shown until the
 * next one (the recording's own timing), with the audio pieces placed at their start times and mixed. The frames and
 * the audio files stay; the proxy is only what the editor plays and cuts.
 */
export async function makeProxy(folder: string, options: ProxyOptions = {}): Promise<ProxyResult> {
    const manifest = readRecordingManifest(folder);
    const frames = readFrameFolder(folder);

    if (frames.length === 0) {
        const movie = RECORDING_MOVIES.find((name) => name !== PROXY_FILE && existsSync(join(folder, name)));

        if (movie) {
            throw new Error(
                `${folder} has its movie (${movie}); a proxy is only for a frames recording, and the editor opens this one as it is (${toolCommand("recorder edit", folder)})`
            );
        }

        throw new Error(`${folder} has no frames to make a movie of`);
    }

    const plan = (() => {
        try {
            return chosenPlan(frames, options);
        } catch (error) {
            throw new Error(`${folder}: ${error instanceof Error ? error.message : String(error)}`);
        }
    })();
    const ranges = plan.ranges;
    const chosen = ranges.length > 0 ? framesForPlan(frames, ranges) : frames;
    const shownDisplays = [...new Set(ranges.map((range) => range.displayId))];
    const display = shownDisplays.length === 1 ? shownDisplays[0] : undefined;
    // The picture holds every display that has frames, whichever the plan shows, and the movie runs to the last frame
    // of any display: a display switch then changes neither, so an edit's fractions (hidden parts, shapes, a zoom's
    // focus) and its source size stay true. find-screen places its boxes in this same picture.
    const videoFilter = proxyVideoFilter([...frameSizesOf(frames).values()]);
    const list = join(folder, ".proxy-frames.txt");
    const lastUs = chosen.at(-1)?.atUs ?? 0;
    const durationUs = framesMovieEndUs({
        frames,
        schedule: chosen,
        startedAt: manifest?.startedAt,
        endedAt: manifest?.endedAt,
    });
    await writeFile(
        list,
        concatList(
            chosen.map((frame) => ({ path: frame.path, atUs: frame.atUs })),
            durationUs - lastUs
        )
    );
    const startedMs = manifest ? Date.parse(manifest.startedAt) : Number.NaN;
    const { pieces: libraryPieces, complete } = await libraryAudioPieces(folder, manifest);
    const audioFiles =
        libraryPieces.length > 0 || !Number.isFinite(startedMs) ? libraryPieces : meetingAudioPieces(folder, startedMs);
    // Every display capture of a frames recording records the same sound: each source plays once.
    const pieces = audioOncePerSource(audioFiles);
    const output = join(folder, PROXY_FILE);
    const partial = join(folder, ".proxy.partial.mp4");
    const audioInputs = pieces.flatMap((piece) => ["-i", piece.path]);
    const audioGraph = pieces.length
        ? [
              "-filter_complex",
              `[0:v]${videoFilter}[vout];${audioMix(pieces, 1)}`,
              "-map",
              "[vout]",
              "-map",
              "[aout]",
              "-c:a",
              "aac",
              "-b:a",
              "160k",
          ]
        : ["-vf", videoFilter];
    const argv = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        list,
        ...audioInputs,
        ...audioGraph,
        "-fps_mode",
        "vfr",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        partial,
    ];
    log.info(
        {
            folder,
            frames: chosen.length,
            ranges: ranges.length,
            policy: plan.policy,
            audioFiles: audioFiles.length,
            audioPieces: pieces.length,
        },
        "making the proxy movie"
    );

    try {
        await runVideoCommand({ command: argv, timeoutMs: 10 * 60_000 });
    } finally {
        await rm(list, { force: true });
    }

    if (complete) {
        await soundSources({ folder, pieces: libraryPieces, prepare: true });
    }
    await rename(partial, output);
    atomicWriteFileSync(join(folder, PROXY_PLAN_FILE), SafeJSON.stringify(plan, null, 2));
    return {
        path: output,
        frames: chosen.length,
        audioPieces: pieces.length,
        ...(display !== undefined ? { displayId: display } : {}),
        plan,
    };
}
