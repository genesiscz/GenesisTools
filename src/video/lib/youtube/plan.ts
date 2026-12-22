import { escapeTerminalControls } from "@genesiscz/utils/string";

export type YoutubeLiveStatus = "not_live" | "is_live" | "is_upcoming" | "was_live" | "post_live" | "unknown";

export type TrackKind = "video" | "audio";

export interface YoutubeMeta {
    id: string;
    liveStatus: YoutubeLiveStatus;
    channel: string;
    title: string;
}

export interface TrackProgress {
    /** Null for a live track: yt-dlp prints no share of a total it does not know. */
    percent: number | null;
    /** Fragments finished, and the total when yt-dlp knows it, when the download is made of fragments (a live stream or DASH). */
    fragments?: { done: number; total: number | null };
}

/** What `yt-dlp --print` is asked for; `parseMeta` reads it back. */
export const META_PRINT = "%(id)s\t%(live_status)s\t%(channel)s\t%(title)s";

const LIVE_STATUSES: readonly YoutubeLiveStatus[] = ["not_live", "is_live", "is_upcoming", "was_live", "post_live"];

export function parseMeta(line: string): YoutubeMeta {
    const [id, status, channel, ...title] = line.trim().split("\t");

    if (!id || title.length === 0) {
        throw new Error(`yt-dlp gave no video details: "${line.trim().slice(0, 200)}"`);
    }

    // The id names the output file, the default folder and the parts folder that goes to the trash, and yt-dlp's
    // generic extractor takes it from the URL with its percent escapes decoded, so it can hold "../".
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
        throw new Error(`yt-dlp gave a video id that is no file name: "${escapeTerminalControls(id.slice(0, 80))}"`);
    }

    const liveStatus = LIVE_STATUSES.find((candidate) => candidate === status) ?? "unknown";
    return { id, liveStatus, channel: channel || "unknown channel", title: title.join("\t") };
}

/** A broadcast that is on air, or ended and still held by YouTube as a replay, can be taken from its first second. */
export function canStartFromBeginning(status: YoutubeLiveStatus): boolean {
    return status === "is_live" || status === "post_live";
}

/** The yt-dlp format selector for one track: `best`, or the best one not taller than a height such as `720` (none taller, ever). */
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

    return `bv*[height<=${height}]`;
}

export function buildYtDlpArgs({
    kind,
    url,
    partsDir,
    quality,
    fragments,
    fromStart,
    live,
}: {
    kind: TrackKind;
    url: string;
    partsDir: string;
    quality: string;
    fragments: number;
    fromStart: boolean;
    /** A broadcast still on air: its last fragment is asked for before it exists, so a missing fragment is skipped. */
    live: boolean;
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

    // Anything but a running broadcast fails on a fragment that never arrives, so a track with a hole in the middle
    // is never finished, joined and published.
    if (!live) {
        args.push("--abort-on-unavailable-fragments");
    }

    args.push(url);
    return args;
}

/** Reads one yt-dlp progress line: `[download]  62.8% of ~ 219.35MiB at ... (frag 4047/6443)`. */
export function parseProgress(line: string): TrackProgress | null {
    const percent = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
    // A live track's line has no share, only the count: "[download]  39.07MiB at 2.82MiB/s (00:00:20) (frag 500)".
    const fragment = line.startsWith("[download]") ? line.match(/\(frag (\d+)(?:\/(\d+))?\)/) : null;

    if (!percent && !fragment) {
        return null;
    }

    return {
        percent: percent ? Number.parseFloat(percent[1]) : null,
        fragments: fragment
            ? { done: Number(fragment[1]), total: fragment[2] === undefined ? null : Number(fragment[2]) }
            : undefined,
    };
}

/** The fragment a yt-dlp line says it skipped ("[download] fragment not found; Skipping fragment 4 ..."), or null. */
export function skippedFragment(line: string): number | null {
    const match = line.match(/Skipping fragment (\d+)/);
    return match ? Number(match[1]) : null;
}

/**
 * The fragments missing from the middle of a track. yt-dlp numbers a track's fragments from 1, appends them in that
 * order, and counts every finished one in "(frag N)", so the last fragment it handled is the finished count plus the
 * skipped ones. A skipped fragment with a finished one after it is a hole. The skipped ones at the very end are not:
 * a broadcast still on air asks for its newest fragment before it exists, and that only ends the file early.
 */
export function fragmentHoles({ finished, skipped }: { finished: number; skipped: readonly number[] }): number[] {
    const missing = new Set(skipped);
    let last = finished + missing.size;

    while (missing.has(last)) {
        last--;
    }

    return [...missing].filter((index) => index < last).sort((a, b) => a - b);
}

/** Follows one track's yt-dlp lines: the fragments finished so far and the ones it skipped. */
export class FragmentTally {
    private finished = 0;
    private readonly skipped: number[] = [];

    read(line: string): void {
        const done = parseProgress(line)?.fragments?.done;

        if (done !== undefined) {
            this.finished = Math.max(this.finished, done);
            return;
        }

        const skipped = skippedFragment(line);

        if (skipped !== null) {
            this.skipped.push(skipped);
        }
    }

    holes(): number[] {
        return fragmentHoles({ finished: this.finished, skipped: this.skipped });
    }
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

/**
 * What sets a capture apart from a default one: `720p`, `from-now` or `720p-from-now`; empty for the default. It is
 * part of the result's and the parts folder's name, so a run never takes the file or the parts of another choice.
 * Refuses a quality that `formatSelector` refuses.
 */
export function captureLabel({
    quality,
    fromStart,
    liveStatus,
}: {
    quality: string;
    /** As asked: it changes nothing for a video that is no live stream and no replay of one. */
    fromStart: boolean;
    liveStatus: YoutubeLiveStatus;
}): string {
    formatSelector({ kind: "video", quality });
    const height = quality === "best" ? "" : `${quality}p`;
    const start = !fromStart && canStartFromBeginning(liveStatus) ? "from-now" : "";
    return [height, start].filter(Boolean).join("-");
}

export function outputName(meta: YoutubeMeta, label = ""): string {
    const suffix = label ? `.${label}` : "";
    return `${safeFileName(`${meta.channel} - ${meta.title}`)} [${meta.id}]${suffix}.mp4`;
}

export function partsName(meta: YoutubeMeta, label = ""): string {
    return label ? `${meta.id}.${label}.parts` : `${meta.id}.parts`;
}
