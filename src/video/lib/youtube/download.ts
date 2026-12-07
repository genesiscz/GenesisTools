import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { hasAudio, primaryVideo, readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { discardParts } from "../../stream/download";
import {
    buildYtDlpArgs,
    canStartFromBeginning,
    ffmpegMuxArgs,
    finishedTrackFile,
    META_PRINT,
    outputName,
    parseMeta,
    parseProgress,
    type TrackKind,
    type TrackProgress,
    type YoutubeMeta,
} from "./plan";

const PROGRESS_EVERY_MS = 10_000;
const HOUR_MS = 3_600_000;
const MUX_TIMEOUT_MS = 30 * 60_000;
/** The video and the audio may differ a little in length; more than this means one of them is cut. */
const MAX_LENGTH_GAP_SEC = 3;

export interface YoutubeDownloadOptions {
    /** Folder for the result; default `~/Downloads/yt-<id>`. */
    outDir?: string;
    /** `best` or a height such as `720`. */
    quality: string;
    /** Fragments each track fetches at once. */
    fragments: number;
    /** Take a live stream or its replay from its first second (a plain video always starts at its start). */
    fromStart: boolean;
    /** The whole download is stopped after this long, so a stream that never ends cannot run forever. */
    maxHours: number;
}

/** What the download tells its caller while it runs; the caller decides how to show it. */
export type YoutubeDownloadEvent =
    | { kind: "started"; meta: YoutubeMeta; fromStart: boolean; file: string }
    | { kind: "already-downloaded"; file: string }
    | { kind: "progress"; video?: TrackProgress; audio?: TrackProgress }
    | { kind: "joining" };

export interface YoutubeDownloadResult {
    id: string;
    title: string;
    file: string;
    bytes: number;
    durationSec: number | null;
    liveStatus: string;
    fromStart: boolean;
    partsTrashBatch: string | null;
}

async function readMeta(url: string, signal: AbortSignal): Promise<YoutubeMeta> {
    const proc = Bun.spawn(["yt-dlp", "--no-playlist", "--skip-download", "--print", META_PRINT, url], {
        stdout: "pipe",
        stderr: "pipe",
        signal,
    });
    const [stdout, stderr, status] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);

    if (status !== 0) {
        throw new Error(`yt-dlp could not read ${url}: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
    }

    return parseMeta(stdout.split("\n").find((line) => line.includes("\t")) ?? "");
}

async function pumpLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    let rest = "";

    for await (const chunk of stream) {
        rest += decoder.decode(chunk, { stream: true });
        const lines = rest.split(/\r|\n/);
        rest = lines.pop() ?? "";

        for (const line of lines) {
            if (line) {
                onLine(line);
            }
        }
    }

    if (rest) {
        onLine(rest);
    }
}

/**
 * Runs one yt-dlp for one track. yt-dlp ends a live download with exit 1 when it asks for a fragment past the end of
 * the stream, so the exit code alone says nothing: the track is done when its finished file exists.
 */
async function downloadTrack({
    kind,
    args,
    partsDir,
    onProgress,
    signal,
}: {
    kind: TrackKind;
    args: string[];
    partsDir: string;
    onProgress: (kind: TrackKind, progress: TrackProgress) => void;
    signal: AbortSignal;
}): Promise<string> {
    logger.info({ kind, args }, "yt-dlp track started");
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", signal });
    const tail: string[] = [];
    const seen = new Set<string>();
    const onLine = (line: string) => {
        const progress = parseProgress(line);

        if (progress) {
            onProgress(kind, progress);
            return;
        }

        tail.push(line);

        if (tail.length > 30) {
            tail.shift();
        }

        if (/^(WARNING|ERROR)/.test(line) && !seen.has(line)) {
            seen.add(line);
            logger.warn({ kind }, line.slice(0, 300));
        }
    };

    try {
        await Promise.all([pumpLines(proc.stdout, onLine), pumpLines(proc.stderr, onLine)]);
    } catch (error) {
        proc.kill();
        throw error;
    }

    const status = await proc.exited;
    const file = finishedTrackFile({ names: readdirSync(partsDir), kind });

    if (!file) {
        throw new Error(`yt-dlp ${kind} download failed (exit ${status}): ${tail.slice(-6).join(" | ")}`);
    }

    if (status !== 0) {
        logger.warn(
            { kind, status },
            "yt-dlp exited non-zero but the track file is complete, as it does at the end of a live stream"
        );
    }

    return join(partsDir, file);
}

async function muxTracks({ video, audio, output }: { video: string; audio: string; output: string }): Promise<void> {
    const proc = Bun.spawn(ffmpegMuxArgs({ video, audio, output }), {
        stdout: "ignore",
        stderr: "pipe",
        signal: AbortSignal.timeout(MUX_TIMEOUT_MS),
    });
    const [stderr, status] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

    if (status !== 0) {
        throw new Error(`ffmpeg could not join the video and the audio (exit ${status}): ${stderr.trim().slice(-400)}`);
    }
}

/** The joined file must hold a video and an audio track, last as long as its input, and not be cut short. */
async function verifyJoined({
    output,
    video,
    audio,
    signal,
}: {
    output: string;
    video: string;
    audio: string;
    signal: AbortSignal;
}): Promise<number | null> {
    const [joined, videoFacts, audioFacts] = await Promise.all([
        readMediaFacts({ input: output, signal }),
        readMediaFacts({ input: video, signal }),
        readMediaFacts({ input: audio, signal }),
    ]);

    if (!primaryVideo(joined) || !hasAudio(joined)) {
        throw new Error("The joined file lacks a video or an audio track");
    }

    const expected = Math.min(
        videoFacts.durationSec ?? Number.POSITIVE_INFINITY,
        audioFacts.durationSec ?? Number.POSITIVE_INFINITY
    );

    if (
        Number.isFinite(expected) &&
        joined.durationSec !== null &&
        joined.durationSec < expected - MAX_LENGTH_GAP_SEC
    ) {
        throw new Error(
            `The joined file is ${joined.durationSec.toFixed(1)} s but its input is ${expected.toFixed(1)} s`
        );
    }

    if (
        videoFacts.durationSec !== null &&
        audioFacts.durationSec !== null &&
        Math.abs(videoFacts.durationSec - audioFacts.durationSec) > MAX_LENGTH_GAP_SEC
    ) {
        logger.warn(
            { video: videoFacts.durationSec, audio: audioFacts.durationSec },
            "The video and the audio differ in length by more than a few seconds"
        );
    }

    return joined.durationSec;
}

/**
 * Downloads a YouTube video, a live stream or the replay of one into one verified mp4. Video and audio download at
 * the same time in two yt-dlp processes, then ffmpeg joins them without re-encoding. A rerun with the same folder
 * resumes the tracks, and returns at once when the result is already there.
 */
export async function downloadYoutube({
    url,
    options,
    signal,
    onEvent = () => {},
}: {
    url: string;
    options: YoutubeDownloadOptions;
    signal: AbortSignal;
    onEvent?: (event: YoutubeDownloadEvent) => void;
}): Promise<YoutubeDownloadResult> {
    if (!Bun.which("yt-dlp") || !Bun.which("ffmpeg")) {
        throw new Error("yt-dlp and ffmpeg are needed (brew install yt-dlp ffmpeg)");
    }

    const fragments = Math.max(1, options.fragments);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, options.maxHours) * HOUR_MS)]);
    const meta = await readMeta(url, deadline);
    const fromStart = options.fromStart && canStartFromBeginning(meta.liveStatus);
    const outDir = resolve(
        (options.outDir ?? join(homedir(), "Downloads", `yt-${meta.id}`)).replace(/^~(?=\/|$)/, homedir())
    );
    const final = join(outDir, outputName(meta));
    const partsDir = join(outDir, `${meta.id}.parts`);
    onEvent({ kind: "started", meta, fromStart, file: final });

    if (existsSync(final) && statSync(final).size > 0) {
        onEvent({ kind: "already-downloaded", file: final });
        return {
            id: meta.id,
            title: meta.title,
            file: final,
            bytes: statSync(final).size,
            durationSec: (await readMediaFacts({ input: final, signal })).durationSec,
            liveStatus: meta.liveStatus,
            fromStart,
            partsTrashBatch: null,
        };
    }

    mkdirSync(partsDir, { recursive: true });
    const latest = new Map<TrackKind, TrackProgress>();
    const timer = setInterval(() => {
        onEvent({ kind: "progress", video: latest.get("video"), audio: latest.get("audio") });
    }, PROGRESS_EVERY_MS);

    let tracks: string[];

    try {
        const kinds: TrackKind[] = ["video", "audio"];
        tracks = await Promise.all(
            kinds.map((kind) =>
                downloadTrack({
                    kind,
                    args: buildYtDlpArgs({ kind, url, partsDir, quality: options.quality, fragments, fromStart }),
                    partsDir,
                    onProgress: (trackKind, progress) => latest.set(trackKind, progress),
                    signal: deadline,
                })
            )
        );
    } finally {
        clearInterval(timer);
    }

    const [video, audio] = tracks;
    const partial = join(outDir, `${meta.id}.partial.mp4`);
    onEvent({ kind: "joining" });
    await muxTracks({ video, audio, output: partial });
    const durationSec = await verifyJoined({ output: partial, video, audio, signal });
    renameSync(partial, final);
    const partsTrashBatch = discardParts(partsDir);

    return {
        id: meta.id,
        title: meta.title,
        file: final,
        bytes: statSync(final).size,
        durationSec,
        liveStatus: meta.liveStatus,
        fromStart,
        partsTrashBatch,
    };
}
