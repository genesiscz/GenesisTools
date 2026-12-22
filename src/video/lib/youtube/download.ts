import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { allOrAbort } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { joinTracks } from "@genesiscz/utils/video/join-tracks";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { discardParts } from "../../stream/download";
import {
    buildYtDlpArgs,
    canStartFromBeginning,
    captureLabel,
    FragmentTally,
    finishedTrackFile,
    META_PRINT,
    outputName,
    parseMeta,
    parseProgress,
    partsName,
    type TrackKind,
    type TrackProgress,
    type YoutubeMeta,
} from "./plan";

const HOUR_MS = 3_600_000;
/** The tools a download needs, each with the command that installs it. */
const REQUIRED_TOOLS = [
    { name: "yt-dlp", install: "brew install yt-dlp" },
    { name: "ffmpeg", install: "brew install ffmpeg" },
] as const;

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
    /** How often a "progress" event reports both tracks. */
    progressEveryMs: number;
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
    /** Fragments this run's yt-dlp skipped in the middle of each track (only a live broadcast can have them). */
    holes: Record<TrackKind, number[]>;
    /** The parts folder, kept because a track has a hole; null when the parts went to the trash. */
    keptParts: string | null;
}

/** One finished track: its file and the fragments missing from its middle. */
interface TrackFile {
    file: string;
    holes: number[];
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
}): Promise<TrackFile> {
    logger.info({ kind, args }, "yt-dlp track started");
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", signal });
    const tail: string[] = [];
    const seen = new Set<string>();
    const tally = new FragmentTally();
    const onLine = (line: string) => {
        tally.read(line);
        const progress = parseProgress(line);

        if (progress) {
            onProgress(kind, progress);
            return;
        }

        tail.push(line);

        if (tail.length > 30) {
            tail.shift();
        }

        // A live track skips a fragment that never arrived (yt-dlp's default); the log says which, as a hole in the file.
        if ((/^(WARNING|ERROR)/.test(line) || /Skipping fragment \d+/.test(line)) && !seen.has(line)) {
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

    return { file: join(partsDir, file), holes: tally.holes() };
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
    const missing = REQUIRED_TOOLS.filter((tool) => !Bun.which(tool.name));

    if (missing.length > 0) {
        const names = missing.map((tool) => tool.name).join(" and ");
        const install = missing.map((tool) => tool.install).join(" && ");
        throw new Error(`${names} ${missing.length === 1 ? "is" : "are"} not installed. Install with: ${install}`);
    }

    const fragments = Math.max(1, options.fragments);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, options.maxHours) * HOUR_MS)]);
    const meta = await readMeta(url, deadline);
    const fromStart = options.fromStart && canStartFromBeginning(meta.liveStatus);
    const outDir = resolve(
        (options.outDir ?? join(homedir(), "Downloads", `yt-${meta.id}`)).replace(/^~(?=\/|$)/, homedir())
    );
    const label = captureLabel({ quality: options.quality, fromStart: options.fromStart, liveStatus: meta.liveStatus });
    const final = join(outDir, outputName(meta, label));
    const partsDir = join(outDir, partsName(meta, label));
    onEvent({ kind: "started", meta, fromStart, file: final });

    if (existsSync(final) && statSync(final).size > 0) {
        onEvent({ kind: "already-downloaded", file: final });
        return {
            id: meta.id,
            title: meta.title,
            file: final,
            bytes: statSync(final).size,
            durationSec: (await readMediaFacts({ input: final, signal: deadline })).durationSec,
            liveStatus: meta.liveStatus,
            fromStart,
            partsTrashBatch: null,
            holes: { video: [], audio: [] },
            keptParts: null,
        };
    }

    mkdirSync(partsDir, { recursive: true });
    const latest = new Map<TrackKind, TrackProgress>();
    const timer = setInterval(
        () => {
            onEvent({ kind: "progress", video: latest.get("video"), audio: latest.get("audio") });
        },
        Math.max(100, options.progressEveryMs)
    );

    let tracks: TrackFile[];

    try {
        const kinds: TrackKind[] = ["video", "audio"];
        const live = meta.liveStatus === "is_live";
        // A failed track stops the other one, and both have ended before the error comes back.
        tracks = await allOrAbort({
            signal: deadline,
            tasks: kinds.map(
                (kind) => (trackSignal: AbortSignal) =>
                    downloadTrack({
                        kind,
                        args: buildYtDlpArgs({
                            kind,
                            url,
                            partsDir,
                            quality: options.quality,
                            fragments,
                            fromStart,
                            live,
                        }),
                        partsDir,
                        onProgress: (trackKind, progress) => latest.set(trackKind, progress),
                        signal: trackSignal,
                    })
            ),
        });
    } finally {
        clearInterval(timer);
    }

    const [video, audio] = tracks;
    onEvent({ kind: "joining" });
    const durationSec = await joinTracks({ video: video.file, audio: audio.file, output: final, signal: deadline });
    const holes = { video: video.holes, audio: audio.holes };
    // A broadcast cannot be fetched again, so a track with a hole is still joined, but its parts stay and the result
    // names the missing fragments.
    const holed = holes.video.length > 0 || holes.audio.length > 0;

    if (holed) {
        logger.warn({ holes, partsDir }, "yt-dlp skipped fragments in the middle of a track; the parts stay");
    }

    const partsTrashBatch = holed ? null : discardParts(partsDir);

    return {
        id: meta.id,
        title: meta.title,
        file: final,
        bytes: statSync(final).size,
        durationSec,
        liveStatus: meta.liveStatus,
        fromStart,
        partsTrashBatch,
        holes,
        keptParts: holed ? partsDir : null,
    };
}
