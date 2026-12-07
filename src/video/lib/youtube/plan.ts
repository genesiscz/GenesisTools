export type YoutubeLiveStatus = "not_live" | "is_live" | "is_upcoming" | "was_live" | "post_live" | "unknown";

export type TrackKind = "video" | "audio";

export interface YoutubeMeta {
    id: string;
    liveStatus: YoutubeLiveStatus;
    channel: string;
    title: string;
}

export interface TrackProgress {
    percent: number;
    /** Fragments finished and the total, when the download is made of fragments (a live stream or DASH). */
    fragments?: { done: number; total: number };
}

/** What `yt-dlp --print` is asked for; `parseMeta` reads it back. */
export const META_PRINT = "%(id)s\t%(live_status)s\t%(channel)s\t%(title)s";

const LIVE_STATUSES: readonly YoutubeLiveStatus[] = ["not_live", "is_live", "is_upcoming", "was_live", "post_live"];

export function parseMeta(line: string): YoutubeMeta {
    const [id, status, channel, ...title] = line.trim().split("\t");

    if (!id || title.length === 0) {
        throw new Error(`yt-dlp gave no video details: "${line.trim().slice(0, 200)}"`);
    }

    const liveStatus = LIVE_STATUSES.find((candidate) => candidate === status) ?? "unknown";
    return { id, liveStatus, channel: channel || "unknown channel", title: title.join("\t") };
}

/** A broadcast that is on air, or ended and still held by YouTube as a replay, can be taken from its first second. */
export function canStartFromBeginning(status: YoutubeLiveStatus): boolean {
    return status === "is_live" || status === "post_live";
}

/** The yt-dlp format selector for one track: `best`, or the best one not taller than a height such as `720`. */
export function formatSelector({ kind, quality }: { kind: TrackKind; quality: string }): string {
    if (kind === "audio") {
        return "ba";
    }

    if (quality === "best") {
        return "bv*";
    }

    const height = Number.parseInt(quality, 10);

    if (!Number.isInteger(height) || height <= 0 || String(height) !== quality) {
        throw new Error(`--quality must be "best" or a height such as 720, not "${quality}"`);
    }

    return `bv*[height<=${height}]/bv*`;
}

export function buildYtDlpArgs({
    kind,
    url,
    partsDir,
    quality,
    fragments,
    fromStart,
}: {
    kind: TrackKind;
    url: string;
    partsDir: string;
    quality: string;
    fragments: number;
    fromStart: boolean;
}): string[] {
    const args = [
        "yt-dlp",
        "--no-playlist",
        "--newline",
        "-f",
        formatSelector({ kind, quality }),
        "-N",
        String(fragments),
        "--fragment-retries",
        "10",
        "-o",
        `${partsDir}/${kind}.%(ext)s`,
    ];

    if (fromStart) {
        args.push("--live-from-start");
    }

    args.push(url);
    return args;
}

/** Reads one yt-dlp progress line: `[download]  62.8% of ~ 219.35MiB at ... (frag 4047/6443)`. */
export function parseProgress(line: string): TrackProgress | null {
    const percent = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);

    if (!percent) {
        return null;
    }

    const fragment = line.match(/\(frag (\d+)\/(\d+)\)/);
    return {
        percent: Number.parseFloat(percent[1]),
        fragments: fragment ? { done: Number(fragment[1]), total: Number(fragment[2]) } : undefined,
    };
}

const UNFINISHED = [".part", ".ytdl", ".temp", ".frag"];

/** The finished file of a track in the parts folder, never a `.part` or a bookkeeping file. */
export function finishedTrackFile({ names, kind }: { names: readonly string[]; kind: TrackKind }): string | undefined {
    return names.find((name) => name.startsWith(`${kind}.`) && !UNFINISHED.some((suffix) => name.includes(suffix)));
}

/** A file name safe on macOS and Windows: no path separators or reserved characters, at most 180 bytes. */
export function safeFileName(name: string): string {
    const visible = Array.from(name, (char) => (char.charCodeAt(0) < 32 ? " " : char)).join("");
    const cleaned = visible
        .replace(/[\\/:*?"<>|]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const encoder = new TextEncoder();
    let result = cleaned;

    while (encoder.encode(result).length > 180) {
        result = result.slice(0, -1);
    }

    return result.trim() || "video";
}

export function outputName(meta: YoutubeMeta): string {
    return `${safeFileName(`${meta.channel} - ${meta.title}`)} [${meta.id}].mp4`;
}

export function ffmpegMuxArgs({ video, audio, output }: { video: string; audio: string; output: string }): string[] {
    return [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        video,
        "-i",
        audio,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        output,
    ];
}
