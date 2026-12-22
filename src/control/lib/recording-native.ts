import { existsSync, readFileSync } from "node:fs";
import { readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { watchFileFeed } from "@genesiscz/utils/fs/file-feed-watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { NativeLiveCapture } from "@genesiscz/utils/screen-recorder/native";
import {
    audioStreamCount,
    type MediaFacts,
    NotMediaError,
    primaryVideo,
    readMediaFacts,
} from "@genesiscz/utils/video/media-facts";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { type CaptureSpec, NATIVE_MOVIE_MAX_SECONDS } from "./capture-plan";
import { CaptureRunError, runCapturePlanWithSignal } from "./capture-runner";
import { type CaptureSystemAudioScope, captureFromFlags, validateCaptureOptions } from "./native-record";
import {
    audioTitleArgs,
    concatCopyArgv,
    concatListLine,
    cursorTrackPath,
    type FinishedSegment,
    joinCursorTracks,
    joinSegmentsArgv,
    type MovieRates,
    type SegmentControl,
    type SegmentJoiner,
    type SegmentPlacement,
    type SegmentRecorder,
    type SegmentResult,
    type SegmentStart,
    segmentPlacements,
} from "./recording-session";
import type { RecordingTarget } from "./recording-targets";

const { log } = logger.scoped("control-recording-native");

/** The `[screen-recording-denied]` code GenesisKit's `WidgetCaptureError` already recognizes. */
export const SCREEN_RECORDING_DENIED = "screen-recording-denied";

/** ax-tool could not keep a requested window out after a display restart. */
export const EXCLUSION_UNRESOLVED = "exclusion-unresolved";

/**
 * Motion threshold for the recorder's frame-rate policy. A session keeps one PNG (`maxFrames: 1`), so the threshold
 * only decides when the stream drops to the idle rate; a low one keeps typing and small edits at the active rate.
 */
export const SESSION_MOTION_THRESHOLD = 0.5;

export interface NativeRecorderOptions {
    /** CG window ids no movie may show: the host's own recording controls. */
    excludeWindowIds?: number[];
    /** Keep the windows of screen dimmers (HazeOver and the like) in a display or area movie; they are left out by default. */
    keepOverlays?: boolean;
    /** The recorder's frame rate while something moves (0.5–120). */
    fps?: number;
    /** False hides the red border around what is recorded (it never shows in the movie either way). */
    indicator?: boolean;
    /** Audio tracks in each segment's movie, joined with the video, for every target. */
    audio?: ("system" | "mic")[];
    /** The microphone's input UID from `ax-tool audio-devices`; needs audio "mic". */
    micDevice?: string;
    /**
     * Whose sound the system track of a window or app segment keeps: everything the Mac plays (`all`, the default) or
     * only the recorded apps (`app`). A display or area segment always keeps everything.
     */
    systemAudioScope?: CaptureSystemAudioScope;
    /**
     * Each segment writes `<segment>.cursor.jsonl`; the joiner makes `<output>.cursor.jsonl` of them for every target.
     */
    cursorTrack?: boolean;
    /** Needs cursorTrack: the movie records without the system cursor and its images go here, for the editor to draw. */
    cursorShapes?: string;
    /** Needs cursorTrack: the ⌘/⌃ shortcuts pressed go into the track for the editor's keys overlay. */
    shortcuts?: boolean;
    /** The recorder's frame rate while nothing moves (0.1–5); by default a movie keeps the active rate. */
    idleFps?: number;
    /** The share of the picture that must change, in percent, before the stream leaves the idle rate (0–100). */
    threshold?: number;
    /** The movie's size and bit rate against standard (the native size): high, small (`CaptureSpec.movieQuality`). */
    movieQuality?: CaptureSpec["movieQuality"];
}

export { cursorTrackPath };

/** The capture spec one segment records: isolated windows or an app's windows, or a whole display. */
export function segmentCaptureSpec({
    target,
    output,
    maxSeconds,
    options,
}: {
    target: RecordingTarget;
    output: string;
    maxSeconds: number;
    options: NativeRecorderOptions;
}): CaptureSpec {
    const duration = String(Math.max(0.1, Math.min(NATIVE_MOVIE_MAX_SECONDS, maxSeconds)));
    const common = {
        codec: "h264",
        videoOut: output,
        duration,
        activeFps: options.fps === undefined ? undefined : String(options.fps),
        idleFps: options.idleFps === undefined ? undefined : String(options.idleFps),
        threshold: String(options.threshold ?? SESSION_MOTION_THRESHOLD),
    } as const;
    let spec: CaptureSpec;
    if (target.kind === "display") {
        spec = {
            mode: "screen",
            backend: "native",
            // A following recording picks its own start display (the pointer's) and switches live.
            ...(target.follow ? { followFocus: true } : { screenIndex: target.screenIndex }),
            duration: Number(duration),
            codec: "h264",
            videoOut: output,
            activeFps: options.fps,
            idleFps: options.idleFps,
            threshold: options.threshold ?? SESSION_MOTION_THRESHOLD,
        };
    } else if (target.kind === "region") {
        spec = {
            mode: "region",
            backend: "native",
            region: [target.x, target.y, target.width, target.height].map((value) => Math.round(value)).join(","),
            duration: Number(duration),
            codec: "h264",
            videoOut: output,
            activeFps: options.fps,
            idleFps: options.idleFps,
            threshold: options.threshold ?? SESSION_MOTION_THRESHOLD,
        };
    } else if (target.kind === "window") {
        spec = captureFromFlags({ ...common, windowIds: target.windowIds.join(",") });
    } else {
        spec = captureFromFlags({ ...common, includeApp: [target.app] });
    }

    spec.maxFrames = 1;
    if (options.movieQuality && options.movieQuality !== "standard") {
        spec.movieQuality = options.movieQuality;
    }

    if (options.indicator === false) {
        spec.indicator = false;
    }

    if (options.excludeWindowIds?.length) {
        spec.excludeWindowIds = options.excludeWindowIds;
    }

    if (options.keepOverlays && (target.kind === "display" || target.kind === "region")) {
        spec.keepOverlays = true;
    }

    if (options.audio?.length) {
        spec.audio = options.audio;

        if (options.micDevice) {
            spec.micDevice = options.micDevice;
        }

        // A take that switches between a window and a display keeps one scope for its window and app segments.
        if (spec.mode === "isolated" && options.systemAudioScope && options.audio.includes("system")) {
            spec.systemAudioScope = options.systemAudioScope;
        }
    }

    if (options.cursorTrack) {
        spec.cursorTrack = cursorTrackPath(output);

        if (options.cursorShapes) {
            spec.cursorShapes = options.cursorShapes;
        }

        if (options.shortcuts) {
            spec.shortcuts = true;
        }
    }

    validateCaptureOptions(spec);
    return spec;
}

/** A failure text that names a missing Screen Recording grant carries the code a host handles itself. */
export function refusalCode(message: string): string | undefined {
    return /Screen Recording is not granted/i.test(message) ? SCREEN_RECORDING_DENIED : undefined;
}

/**
 * The recorder's options with a session's rates on top. An idle rate equal to the active one is "keep one rate", which
 * ax-tool spells as no `--idle-fps` (it takes 0.1–5 there).
 */
function withRates(options: NativeRecorderOptions, rates: MovieRates | undefined): NativeRecorderOptions {
    if (!rates) {
        return options;
    }

    return {
        ...options,
        fps: rates.activeFps,
        idleFps: rates.idleFps < rates.activeFps ? rates.idleFps : undefined,
        threshold: rates.threshold,
    };
}

/** ax-tool writes this into its session folder at a movie's first frame: when it captured that frame. */
export const MOVIE_START_FILE = "movie-start.json";

const movieStartSchema = z.object({
    firstFrameEpochMs: z.number().positive(),
    display: z.object({ id: z.number().int().positive(), name: z.string() }).optional(),
});

/** The first frame's capture time from the recorder's folder; undefined when the ax-tool wrote none (an older one). */
function movieStartOf(sessionDir: string): SegmentStart | undefined {
    const path = join(sessionDir, MOVIE_START_FILE);

    if (!existsSync(path)) {
        return undefined;
    }

    try {
        const { firstFrameEpochMs, display } = movieStartSchema.parse(
            SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })
        );
        return { firstFrameAt: firstFrameEpochMs, ...(display ? { display } : {}) };
    } catch (error) {
        log.warn(
            { error, path },
            "the recorder's first-frame time is unreadable; the movie starts when the session saw it"
        );
        return undefined;
    }
}

/** The segment's live sound commands over the recorder's `--control-stdin` channel. */
export function segmentControlOf(channel: NativeLiveCapture): SegmentControl {
    return {
        mute: (source, muted) =>
            channel.mute?.(source, muted) ?? Promise.reject(new Error("the recorder cannot mute while it records")),
        setMic: (deviceId) =>
            channel.setMic?.(deviceId) ??
            Promise.reject(new Error("the recorder cannot switch the microphone while it records")),
    };
}

/**
 * One `tools control capture record` run per segment, on the ScreenCaptureKit recorder. A movie with sound starts each
 * run with a control channel, so its mutes and microphone change while it records.
 */
export function nativeSegmentRecorder(options: NativeRecorderOptions = {}): SegmentRecorder {
    return {
        async record({
            target,
            rates,
            output,
            maxSeconds,
            signal,
            onRecording,
            onDisplayChanged,
            onPreparing,
            onControl,
        }): Promise<SegmentResult> {
            const capture = segmentCaptureSpec({ target, output, maxSeconds, options: withRates(options, rates) });
            if (options.systemAudioScope === "app" && capture.audio?.includes("system") && !capture.systemAudioScope) {
                log.warn(
                    { target: target.kind },
                    "This part records a display or a region, so it keeps the sound of every app; app-only sound works for a window or an app"
                );
            }

            let sessionDir: string | undefined;
            const displayWatch = new AbortController();
            try {
                const result = await runCapturePlanWithSignal({
                    plan: { capture, actions: [] },
                    signal,
                    onRecording: (started) => {
                        if (started && target.kind === "display" && target.follow && onDisplayChanged) {
                            // The writer atomically replaces the file after ScreenCaptureKit accepts a switch.
                            // Watch its directory before reading it so a switch while arming cannot be missed.
                            let previousDisplay = movieStartOf(started.sessionDir)?.display?.id;
                            void watchFileFeed({
                                path: started.sessionDir,
                                signal: displayWatch.signal,
                                onChange: () => {
                                    const display = movieStartOf(started.sessionDir)?.display;
                                    if (display && display.id !== previousDisplay) {
                                        previousDisplay = display.id;
                                        onDisplayChanged(display);
                                    }
                                },
                            });
                        }
                        onRecording(started ? movieStartOf(started.sessionDir) : undefined);
                    },
                    onPreparing,
                    ...(onControl && options.audio?.length
                        ? { onControl: (channel: NativeLiveCapture) => onControl(segmentControlOf(channel)) }
                        : {}),
                });
                sessionDir = result.sessionDir;
                const envelope = result.capture as {
                    error?: unknown;
                    data?: {
                        stats?: { durationMs?: unknown; writtenFrames?: unknown; movieMs?: unknown };
                        warnings?: unknown;
                        endedEarly?: unknown;
                        endedEarlyReason?: unknown;
                    };
                } | null;
                const reported = envelope?.data?.stats?.durationMs;
                const durationMs = typeof reported === "number" && reported > 0 ? reported : undefined;
                // The movie's own length (first frame to its end); stats.durationMs is the run's wall time.
                const movie = envelope?.data?.stats?.movieMs;
                let movieMs = typeof movie === "number" && movie > 0 ? { movieMs: movie } : {};
                // The movie holds the frames its writer accepted (writtenFrames). capturedFrames also counts buffers
                // skipped while paused or while the encoder fell behind, and keptFrames and droppedFrames are the stills
                // of a frames recording. An ax-tool too old to report writtenFrames reports no movie frames at all.
                const written = envelope?.data?.stats?.writtenFrames;
                const frameStats = typeof written === "number" ? { frames: written } : {};
                const excluded = envelope?.data?.endedEarly === EXCLUSION_UNRESOLVED;
                const endedBy = signal.aborted ? "stop" : result.captureFailed || excluded ? "failure" : "deadline";
                const nativeWarnings = Array.isArray(envelope?.data?.warnings)
                    ? envelope.data.warnings.filter((warning): warning is string => typeof warning === "string")
                    : [];
                const error =
                    typeof envelope?.error === "string"
                        ? envelope.error
                        : nativeWarnings.join("; ") || result.warnings.at(-1) || undefined;
                // A stop can land on a recorder that already failed, or kill one that did not finish its movie in
                // time, so a failed run's movie is probed whatever ended it: an unfinished one would break every save.
                const ok = existsSync(output) && (!result.captureFailed || (await playable(output)));
                if (ok) {
                    try {
                        // The next segment's marks, camera spans and cursor rows must start at the same file boundary.
                        movieMs = { movieMs: await movieLengthMs(output) };
                    } catch (measureError) {
                        log.warn(
                            { error: measureError, output, reportedMovieMs: movie },
                            "using the recorder's movie length because the file could not be measured"
                        );
                    }
                }
                if (excluded && !result.captureFailed) {
                    const reason = envelope?.data?.endedEarlyReason;
                    const error =
                        typeof reason === "string" ? reason : "the recording could not leave the excluded windows out";
                    return { ok, endedBy, durationMs, ...movieMs, ...frameStats, error, code: EXCLUSION_UNRESOLVED };
                }

                if (!result.captureFailed) {
                    return { ok, endedBy, durationMs, ...movieMs, ...frameStats, ...(error ? { error } : {}) };
                }

                const code = error ? refusalCode(error) : undefined;
                return { ok, endedBy, durationMs, ...movieMs, error: code ? `[${code}] ${error}` : error, code };
            } catch (error) {
                const message =
                    error instanceof CaptureRunError || error instanceof Error ? error.message : String(error);
                const code = refusalCode(message);
                // A crashed writer can leave completed fragments. Keep readable media; an unreadable partial
                // must not reach RecordingSession, which deliberately retains any segment file it receives.
                const ok = existsSync(output) && (await playable(output));
                const movieMs = ok ? await movieLengthMs(output).catch(() => undefined) : undefined;
                return {
                    ok,
                    endedBy: signal.aborted ? "stop" : "failure",
                    ...(movieMs === undefined ? {} : { movieMs }),
                    error: code ? `[${code}] ${message}` : message,
                    code,
                };
            } finally {
                displayWatch.abort();
                // The recorder writes its PNG frames and metadata into a session folder of its own; the movie is
                // the product, so the folder goes with the run.
                if (sessionDir) {
                    await rm(sessionDir, { recursive: true, force: true });
                }
            }
        },
    };
}

/** Inspect recorded media without the short evidence-upload limits. A probe failure is not proof of corruption. */
async function playable(path: string): Promise<boolean> {
    try {
        const facts = await readMediaFacts({ input: path });
        if (primaryVideo(facts) && facts.durationSec !== null && facts.durationSec > 0) {
            return true;
        }
        log.warn({ path }, "a failed recording left no playable video track");
    } catch (error) {
        if (!(error instanceof NotMediaError)) {
            log.warn({ error, path }, "could not inspect the partial movie; keeping it for recovery");
            return false;
        }
        log.warn({ error, path }, "a failed recording left an unreadable movie; dropping it");
    }
    try {
        await unlink(path);
    } catch (cleanupError) {
        log.debug({ error: cleanupError, path }, "unreadable movie already gone");
    }
    return false;
}

/**
 * Joins the segments into one MP4. Segments of one size and codec with the same audio tracks (one display, no
 * window switch) are copied as they are, audio included: no decode, no quality loss, seconds for an hour. Anything
 * else is re-encoded at the first segment's size, keeping the audio when every segment has a track. The segments'
 * cursor tracks become `<output>.cursor.jsonl`.
 */
const AUDIO_TRACK_TITLES: Record<"system" | "mic", string> = { system: "System audio", mic: "Microphone" };

/**
 * The title of each audio track: ax-tool writes one track per `--audio` source, in the order given; the recorder
 * always passes the system sound first, then the mic.
 */
export function audioTrackTitles(sources: ("system" | "mic")[] = []): string[] {
    return sources.map((source) => AUDIO_TRACK_TITLES[source]);
}

/** One stream copy of `input` into `output` with the audio tracks titled; nothing is decoded. */
export function audioTitlesArgv({
    input,
    output,
    titles,
}: {
    input: string;
    output: string;
    titles: string[];
}): string[] {
    return [
        "ffmpeg",
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-y",
        "-i",
        input,
        "-map",
        "0",
        "-c",
        "copy",
        ...audioTitleArgs(titles),
        "-movflags",
        "+faststart",
        output,
    ];
}

/**
 * Titles the audio tracks of a movie of one segment, which the session moves instead of joining, so the joiner's
 * titles never reach it (ax-tool writes "Core Media Audio" on each track).
 */
export async function titleAudioTracks(movie: string, titles: string[]): Promise<void> {
    if (titles.length === 0) {
        return;
    }

    const temporary = `${movie}.titled.mp4`;

    try {
        await runVideoCommand({
            command: audioTitlesArgv({ input: movie, output: temporary, titles }),
            timeoutMs: 120_000,
        });
        await rename(temporary, movie);
    } finally {
        await rm(temporary, { force: true });
    }
}

/** The joiner of a recording whose tracks are `audioTitles` (`audioTrackTitles(options.audio)`). */
export function segmentJoiner(audioTitles: string[] = []): SegmentJoiner {
    return (input) => joinSegments({ ...input, audioTitles });
}

const joinSegments = async ({
    segments,
    output,
    audioTitles,
}: Parameters<SegmentJoiner>[0] & { audioTitles: string[] }): ReturnType<SegmentJoiner> => {
    const facts = await Promise.all(segments.map((segment) => readMediaFacts({ input: segment.path })));
    const videos = facts.map(primaryVideo);
    const first = videos[0];
    const audioCounts = facts.map(audioStreamCount);

    if (!audioCounts.every((count) => count === audioCounts[0])) {
        throw new Error("recording segments have different audio track counts; kept the source segments");
    }
    const sameShape =
        first !== null &&
        videos.every(
            (video) => video?.codec === first.codec && video.width === first.width && video.height === first.height
        ) &&
        audioCounts.every((count) => count === audioCounts[0]);
    const totalMs = segments.reduce((sum, segment) => sum + segment.durationMs, 0);
    const timeoutMs = Math.max(120_000, totalMs * 2);
    // A stream copy keeps every picture as it is; a re-encode letterboxes each one, and its cursor rows move with it.
    let placements: SegmentPlacement[] | undefined;

    if (sameShape) {
        const list = `${output}.concat.txt`;
        await writeFile(list, `${segments.map((segment) => concatListLine(segment.path)).join("\n")}\n`);
        try {
            const titles = audioTitles.length === audioCounts[0] ? audioTitles : [];
            await runVideoCommand({ command: concatCopyArgv({ list, output, audioTitles: titles }), timeoutMs });
        } finally {
            await rm(list, { force: true });
        }
    } else {
        // These are local recorder outputs, not bounded evidence uploads. This read obtains geometry only.
        const probes = await Promise.all(
            segments.map((segment) =>
                probeVideo({
                    input: segment.path,
                    limits: {
                        maxBytes: Number.MAX_SAFE_INTEGER,
                        maxDurationUs: Number.MAX_SAFE_INTEGER,
                        maxPixels: Number.MAX_SAFE_INTEGER,
                    },
                })
            )
        );
        const inputs = segments.map((segment, index) => ({
            path: segment.path,
            width: probes[index].displayWidth,
            height: probes[index].displayHeight,
        }));
        const frame = { width: probes[0].displayWidth, height: probes[0].displayHeight };
        placements = segmentPlacements({ sizes: inputs, ...frame });
        const argv = joinSegmentsArgv({
            inputs,
            ...frame,
            output,
            audioTracks: audioCounts[0] ?? 0,
            audioTitles: audioTitles.length === audioCounts[0] ? audioTitles : [],
        });
        await runVideoCommand({ command: argv, timeoutMs });
    }

    log.debug(
        { segments: segments.length, output, copied: sameShape, audioTracks: audioCounts[0] ?? 0, placements },
        sameShape ? "segments joined by stream copy" : "segments joined by re-encoding"
    );
    const lengthsMs = segments.map((segment, index) => joinedLengthMs(segment, facts[index]));
    await joinSegmentCursorTracks({ segments, lengthsMs, placements, output });
    return { durationMs: await movieLengthMs(output), lengthsMs };
};

/**
 * A saved movie's length as ffprobe reads it (ms), the length the editor opens it with. A one-segment recording and a
 * joined one are both measured this way, because ax-tool's wall `durationMs` also counts the wait for the first frame
 * and the stop and differed from the file by up to 100 ms.
 */
export async function movieLengthMs(path: string): Promise<number> {
    const facts = await readMediaFacts({ input: path });
    if (!primaryVideo(facts) || facts.durationSec === null || facts.durationSec <= 0) {
        throw new Error(`The recorded movie has no video duration: ${path}`);
    }
    return Math.round(facts.durationSec * 1000);
}

/**
 * How long a segment lasts in the joined movie: its file's duration as ffprobe reads it, which is where both the concat
 * demuxer and the concat filter start the next file. ax-tool's wall `durationMs` and its `movieMs` differed from it by
 * 13 to 48 ms per segment, so a cursor track shifted by them drifted further from the picture after every segment.
 */
function joinedLengthMs(segment: FinishedSegment, facts: MediaFacts): number {
    if (facts.durationSec !== null && facts.durationSec > 0) {
        return Math.round(facts.durationSec * 1000);
    }

    return segment.movieMs ?? segment.durationMs;
}

/** Where each segment starts in the joined movie (ms): the sum of the lengths of the segments before it. */
export function cursorTrackOffsets(lengthsMs: number[]): number[] {
    let offsetMs = 0;
    return lengthsMs.map((lengthMs) => {
        const start = offsetMs;
        offsetMs += lengthMs;
        return start;
    });
}

async function joinSegmentCursorTracks({
    segments,
    lengthsMs,
    placements,
    output,
}: {
    segments: FinishedSegment[];
    lengthsMs: number[];
    /** Each segment's picture in a re-encoded join; none for a stream copy. */
    placements?: SegmentPlacement[];
    output: string;
}): Promise<void> {
    const offsets = cursorTrackOffsets(lengthsMs);
    const parts: Parameters<typeof joinCursorTracks>[0] = [];

    for (const [index, segment] of segments.entries()) {
        const path = cursorTrackPath(segment.path);

        if (existsSync(path)) {
            parts.push({
                text: await readFile(path, "utf8"),
                offsetMs: offsets[index] ?? 0,
                placement: placements?.[index],
            });
        }
    }

    if (parts.length > 0) {
        await writeFile(cursorTrackPath(output), joinCursorTracks(parts));
    }
}
