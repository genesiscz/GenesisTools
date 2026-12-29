import { SafeJSON } from "@genesiscz/utils/json";
import { runVideoCommand, VideoCommandExitError } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { youtubeChannelUrl } from "./channel";

export const YOUTUBE_TABS = ["videos", "streams", "shorts"] as const;
export type YoutubeTab = (typeof YOUTUBE_TABS)[number];

export interface YoutubeListedVideo {
    id: string;
    title: string;
    url: string;
    /** From "2 days ago" in the list, so days to months off for an old video; the exact time with `exact`. */
    publishedAt: string | null;
    views: number | null;
    durationSec: number | null;
    /** yt-dlp's word (`was_live`, `is_live`, `is_upcoming`, …); null when the list does not say. */
    liveStatus: string | null;
}

export interface YoutubeList {
    channelUrl: string;
    tab: YoutubeTab;
    /** False when the channel has no such tab, which is how YouTube shows a channel that has no such videos. */
    hasTab: boolean;
    exact: boolean;
    videos: YoutubeListedVideo[];
}

export interface HeatmapSpan {
    startSec: number;
    endSec: number;
    /** 0 to 1, where 1 is the video's most replayed span. */
    value: number;
}

export interface YoutubeHeatmap {
    id: string;
    title: string;
    url: string;
    durationSec: number | null;
    /** Null when YouTube has none, as for a new video or one with few views. */
    heatmap: HeatmapSpan[] | null;
}

const number = z.number().nullish();
const listedSchema = z.object({
    id: z.string(),
    title: z.string().nullish(),
    timestamp: number,
    release_timestamp: number,
    view_count: number,
    duration: number,
    live_status: z.string().nullish(),
});
const heatmapSchema = z.object({
    id: z.string(),
    title: z.string().nullish(),
    duration: number,
    heatmap: z.array(z.object({ start_time: z.number(), end_time: z.number(), value: z.number() })).nullish(),
});

function parseLines<T>(stdout: string, schema: z.ZodType<T>): T[] {
    return stdout
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => schema.parse(SafeJSON.parse(line, { strict: true })));
}

/** The newest `limit` entries of a channel tab (0 for all). `exact` opens each video, about 2 s each. */
export async function listYoutubeVideos({
    channel,
    tab,
    limit,
    exact,
    signal,
}: {
    channel: string;
    tab: YoutubeTab;
    limit: number;
    exact: boolean;
    signal?: AbortSignal;
}): Promise<YoutubeList> {
    const channelUrl = youtubeChannelUrl(channel);
    const base = { channelUrl, tab, exact };
    const command = [
        "yt-dlp",
        "--no-warnings",
        "--skip-download",
        ...(exact
            ? ["--ignore-no-formats-error"]
            : ["--flat-playlist", "--extractor-args", "youtubetab:approximate_date"]),
        ...(limit > 0 ? ["--playlist-end", String(limit)] : []),
        "--print",
        "%(.{id,title,timestamp,release_timestamp,view_count,duration,live_status})j",
        `${channelUrl}/${tab}`,
    ];
    let stdout: string;

    try {
        stdout = await runVideoCommand({ command, signal, timeoutMs: exact ? 60 * 60_000 : 10 * 60_000 });
    } catch (error) {
        if (error instanceof VideoCommandExitError && error.message.includes(`does not have a ${tab} tab`)) {
            return { ...base, hasTab: false, videos: [] };
        }

        throw error;
    }

    const videos = parseLines(stdout, listedSchema).map((raw) => {
        const at = raw.release_timestamp ?? raw.timestamp;
        return {
            id: raw.id,
            title: raw.title ?? "",
            url:
                tab === "shorts"
                    ? `https://www.youtube.com/shorts/${raw.id}`
                    : `https://www.youtube.com/watch?v=${raw.id}`,
            publishedAt: at ? new Date(at * 1000).toISOString() : null,
            views: raw.view_count ?? null,
            durationSec: raw.duration ?? null,
            liveStatus: raw.live_status ?? null,
        };
    });
    return { ...base, hasTab: true, videos };
}

/** The "most replayed" curve of a video: about 100 spans of equal length. */
export async function readYoutubeHeatmap(input: string, signal?: AbortSignal): Promise<YoutubeHeatmap> {
    const url = /^[\w-]{11}$/.test(input) ? `https://www.youtube.com/watch?v=${input}` : new URL(input).href;
    const stdout = await runVideoCommand({
        command: [
            "yt-dlp",
            "--no-warnings",
            "--no-playlist",
            "--skip-download",
            "--ignore-no-formats-error",
            "--print",
            "%(.{id,title,duration,heatmap})j",
            url,
        ],
        signal,
    });
    const [raw] = parseLines(stdout, heatmapSchema);

    if (!raw) {
        throw new Error(`yt-dlp gave no video details for ${url}`);
    }

    const spans = (raw.heatmap ?? []).map((span) => ({
        startSec: span.start_time,
        endSec: span.end_time,
        value: span.value,
    }));
    return {
        id: raw.id,
        title: raw.title ?? "",
        url,
        durationSec: raw.duration ?? null,
        heatmap: spans.length > 0 ? spans : null,
    };
}
