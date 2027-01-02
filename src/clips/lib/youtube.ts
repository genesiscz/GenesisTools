import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { parseJson3, parseMarks } from "./captions";
import { readJsonFile, writeJsonFile } from "./json-file";

const metaSchema = z.object({
    id: z.string(),
    title: z.string().nullish(),
    channel: z.string().nullish(),
    duration: z.number().nullish(),
    language: z.string().nullish(),
    webpage_url: z.string().nullish(),
    section_start: z.number().nullish(),
    section_end: z.number().nullish(),
});
export type YoutubeInfo = z.infer<typeof metaSchema>;

const META_PRINT = "%(.{id,title,channel,duration,language,webpage_url,section_start,section_end})j";

export async function readYoutubeInfo(url: string, signal?: AbortSignal): Promise<YoutubeInfo> {
    const stdout = await runVideoCommand({
        command: [
            "yt-dlp",
            "--no-warnings",
            "--no-playlist",
            "--skip-download",
            "--ignore-no-formats-error",
            "--print",
            META_PRINT,
            url,
        ],
        signal,
    });
    const line = stdout.trim().split("\n")[0];
    return metaSchema.parse(SafeJSON.parse(line, { strict: true }));
}

/** Throws unless YouTube serves the video now. `readYoutubeInfo` also describes a video that has nothing to load. */
export async function askYoutubeVideo(url: string, signal?: AbortSignal): Promise<void> {
    await runVideoCommand({
        command: ["yt-dlp", "--no-warnings", "--no-playlist", "--simulate", "--print", "id", url],
        signal,
    });
}

const captionsSchema = z.object({ version: z.literal(1), file: z.string(), language: z.string() });

/** `<name>.<lang>.json3` files of a folder, the track of the spoken language first. */
function trackIn(dir: string): { file: string; language: string } | null {
    const names = readdirSync(dir).filter((name) => name.endsWith(".json3"));
    const rank = (name: string) => (name.includes("-orig.") ? 0 : /\.(cs|sk)\./.test(name) ? 1 : 2);
    const best = names.sort((a, b) => rank(a) - rank(b))[0];
    return best ? { file: join(dir, best), language: best.split(".").at(-2)?.replace("-orig", "") ?? "" } : null;
}

const markerIn = (dir: string) => join(dir, "captions.json");

/** The captions that were loaded before, or null. */
export function savedCaptions(dir: string): ReturnType<typeof tracked> | null {
    const saved = captionFile(dir);
    return saved ? tracked(saved.file, saved.language) : null;
}

/** The file of the captions that were loaded before, for whoever reads it in another way. */
export function captionFile(dir: string): { file: string; language: string } | null {
    const saved = readJsonFile(markerIn(dir), captionsSchema);
    return saved && existsSync(saved.file) ? saved : null;
}

/**
 * The captions of a video, saved in `dir`: the automatic track of the spoken language, which times every word, else
 * the uploader's own Czech, Slovak or English subtitles. A translated automatic track is never taken.
 */
export async function downloadCaptions({
    url,
    dir,
    signal,
}: {
    url: string;
    dir: string;
    signal?: AbortSignal;
}): Promise<{ lines: ReturnType<typeof parseJson3>; language: string; marks: number[] } | null> {
    mkdirSync(dir, { recursive: true });
    const saved = savedCaptions(dir);

    if (saved) {
        return saved;
    }

    const base = ["yt-dlp", "--no-warnings", "--no-playlist", "--skip-download", "--ignore-no-formats-error"];
    const output = ["--sub-format", "json3", "-o", join(dir, "captions")];
    const attempts = [
        ["--write-auto-subs", "--sub-langs", ".*-orig"],
        ["--write-subs", "--sub-langs", "cs,sk,en"],
    ];
    let track: { file: string; language: string } | null = null;

    for (const attempt of attempts) {
        try {
            await runVideoCommand({ command: [...base, ...attempt, ...output, url], signal });
        } catch (error) {
            signal?.throwIfAborted();
            // The other attempt can still find the uploader's own subtitles.
            logger.warn({ error, attempt }, "[clips] yt-dlp could not fetch captions");
            continue;
        }

        track = trackIn(dir);

        if (track) {
            break;
        }
    }

    // Nothing is remembered when there is none: a new upload gets its automatic captions later.
    if (!track) {
        return null;
    }

    writeJsonFile(markerIn(dir), captionsSchema, { version: 1, file: track.file, language: track.language });
    return tracked(track.file, track.language);
}

const ownMarkerSchema = z.object({
    version: z.literal(1),
    lookedAt: z.string(),
    language: z.string(),
    file: z.string().nullable(),
});
const OWN_AGAIN_MS = 24 * 3600_000;

/** The path of the uploader's own subtitles in the language that is spoken, or null: he wrote none. A translation never counts. */
export async function ownSubtitles({
    url,
    dir,
    language,
    signal,
}: {
    url: string;
    dir: string;
    /** The spoken language, as YouTube names it. */
    language: string;
    signal?: AbortSignal;
}): Promise<string | null> {
    const own = join(dir, "own");
    const marker = join(own, "own.json");
    const saved = readJsonFile(marker, ownMarkerSchema);

    if (saved && (saved.file ? existsSync(saved.file) : Date.now() - Date.parse(saved.lookedAt) < OWN_AGAIN_MS)) {
        return saved.file;
    }

    mkdirSync(own, { recursive: true });
    await runVideoCommand({
        command: [
            ...["yt-dlp", "--no-warnings", "--no-playlist", "--skip-download", "--ignore-no-formats-error"],
            ...["--write-subs", "--sub-langs", `${language.slice(0, 2)}.*`, "--sub-format", "json3"],
            ...["-o", join(own, "own"), url],
        ],
        signal,
    });
    const name = readdirSync(own).find((item) => item.endsWith(".json3"));
    const file = name ? join(own, name) : null;
    writeJsonFile(marker, ownMarkerSchema, { version: 1, lookedAt: new Date().toISOString(), language, file });
    return file;
}
function tracked(file: string, language: string) {
    const content = readFileSync(file, "utf8");
    return { lines: parseJson3(content), language, marks: parseMarks(content) };
}

/** What the video chip gets for a picture of this height: more than the source has, so that a second encode costs nothing. */
const chipRate = (height: number): string => (height > 720 ? "12M" : height > 480 ? "6M" : "2M");

/**
 * The part of a video. Its ends are cut exactly, so ffmpeg encodes the part again. Without a word about how, it takes every
 * core of the Mac for that: 20 seconds cost 64 s of CPU, and 7 s on the video chip (2026-12-28, 1080p60, the same wait).
 */
export function sectionArgs({
    fromSec,
    toSec,
    maxHeight,
}: {
    fromSec: number;
    toSec: number;
    maxHeight: number;
}): string[] {
    if (toSec <= fromSec) {
        return [];
    }

    const section = ["--download-sections", `*${fromSec}-${toSec}`, "--force-keyframes-at-cuts"];

    if (process.platform !== "darwin") {
        return section;
    }

    const rate = chipRate(maxHeight);
    const encode = `-c:v h264_videotoolbox -allow_sw 1 -b:v ${rate} -profile:v high -c:a aac -b:a 192k`;
    return [...section, "--downloader-args", `ffmpeg_o:${encode}`];
}

/** Saves `fromSec`..`toSec` of a video to `output`; keyframes are forced at the ends so the times stay exact. */
export async function downloadYoutubeSection({
    url,
    fromSec,
    toSec,
    output,
    maxHeight = 1080,
    signal,
}: {
    url: string;
    fromSec: number;
    toSec: number;
    output: string;
    maxHeight?: number;
    signal?: AbortSignal;
}): Promise<void> {
    const download = () =>
        runVideoCommand({
            command: [
                "yt-dlp",
                "--no-warnings",
                "--no-playlist",
                "-f",
                `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]`,
                "--merge-output-format",
                "mp4",
                ...sectionArgs({ fromSec, toSec, maxHeight }),
                "-o",
                output,
                url,
            ],
            signal,
            timeoutMs: 20 * 60_000,
        });

    // A cut out of a YouTube video is encoded again on this Mac, so it takes the turn of heavy work.
    await heavyTurn("Clips cuts a moment out of a YouTube video", download, { signal });
}
