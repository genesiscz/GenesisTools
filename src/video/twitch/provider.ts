import { mapPool } from "@genesiscz/utils/async";
import { formatTimecode } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { readVodPlayback } from "../clips/hls";
import type { Clip, ClipProvider, ClipSource, PlacedClips, Vod, VodPlayback } from "../clips/types";
import {
    fetchTwitchClip,
    fetchTwitchText,
    fetchTwitchVod,
    listTwitchClips,
    listTwitchVods,
    parseTwitchTarget,
    TWITCH_CLIP_SORTS,
    TwitchApiError,
    type TwitchClipSort,
    twitchChannelHead,
    twitchClipMedia,
    twitchClipPage,
    twitchVodPlaylistUrl,
} from "./api";
import { readTwitchChannel } from "./channel";

/** Twitch clip file names end with `-tw_<slug>.mp4`; slugify never writes `_`, so the title cannot fake it. */
const FILE_CLIP_SLUG = /-tw_([A-Za-z0-9_-]+)\.mp4$/;

function isTwitchSort(value: string): value is TwitchClipSort {
    return TWITCH_CLIP_SORTS.some((sort) => sort === value);
}

/** `1h2m3s`, the form of Twitch's `?t=` parameter. */
function twitchTime(sec: number): string {
    const [hours, minutes, seconds] = formatTimecode(sec).split(":").map(Number);
    return `${hours}h${minutes}m${seconds}s`;
}

function shiftIso(iso: string, sec: number): string {
    return new Date(Date.parse(iso) + sec * 1000).toISOString();
}

/** Twitch names each clip's VOD and its offset there, so placing a clip reads no playlist. */
function placeByOffset(clip: Clip, vod: Vod | null): ClipSource | null {
    if (!clip.streamId) {
        return null;
    }

    const offset = clip.vodOffsetSec;
    const end = offset === null ? null : offset + clip.durationSec;
    return {
        streamId: clip.streamId,
        vodId: clip.streamId,
        vodPageUrl: `https://www.twitch.tv/videos/${clip.streamId}`,
        vodUrlAtClip: offset === null ? null : `https://www.twitch.tv/videos/${clip.streamId}?t=${twitchTime(offset)}`,
        startAt: vod && offset !== null ? shiftIso(vod.startedAt, offset) : null,
        endAt: vod && end !== null ? shiftIso(vod.startedAt, end) : null,
        vodOffsetSec: offset,
        vodEndOffsetSec: end,
        offsetFrom: offset === null ? null : "site",
    };
}

async function placeTwitchClips({
    clips,
    jobs,
    signal,
    vod: known,
}: {
    clips: Clip[];
    jobs: number;
    signal?: AbortSignal;
    vod?: { vod: Vod; playback: VodPlayback };
}): Promise<PlacedClips> {
    const vodById = new Map<string, Vod>(known ? [[known.vod.id, known.vod]] : []);
    // Each clip names its VOD: only those are read, one request per distinct id, never the channel's whole archive.
    const missing = [...new Set(clips.map((clip) => clip.streamId))].filter(
        (id): id is string => id !== null && !vodById.has(id)
    );
    await mapPool({
        items: missing,
        jobs,
        signal,
        task: async (id) => {
            try {
                vodById.set(id, await fetchTwitchVod(id, signal));
            } catch (error) {
                signal?.throwIfAborted();
                logger.warn({ error, vod: id }, "Twitch VOD unreadable (deleted?)");
            }
        },
    });

    const sources = new Map(
        clips.map((clip) => [clip.id, placeByOffset(clip, clip.streamId ? (vodById.get(clip.streamId) ?? null) : null)])
    );
    const used = new Set(clips.map((clip) => clip.streamId));
    const vods = [...vodById.values()]
        .filter((vod) => used.has(vod.id))
        .map((vod) => ({ vod, playback: known?.vod.id === vod.id ? known.playback : null }));
    return { sources, vods };
}

export const twitchProvider: ClipProvider = {
    id: "twitch",
    label: "Twitch",
    sorts: TWITCH_CLIP_SORTS,
    defaultRange: "week",
    exampleClipsUrl: "https://www.twitch.tv/somechannel/clips?filter=clips&range=7d",
    parseTarget: parseTwitchTarget,
    listClips: ({ sort, ...options }) => {
        if (!isTwitchSort(sort)) {
            throw new Error(`Twitch has no clip sort "${sort}"; it has ${TWITCH_CLIP_SORTS.join(", ")}`);
        }

        return listTwitchClips({ ...options, sort });
    },
    channelHead: twitchChannelHead,
    clipPage: twitchClipPage,
    playsAsListed: false,
    fetchClip: fetchTwitchClip,
    clipQualities: true,
    clipTimesFromPlaylist: false,
    clipMedia: ({ clip, quality, signal }) => twitchClipMedia({ slug: clip.id, quality, signal }),
    clipFileId: (clip) => `tw_${clip.id}`,
    clipIdFromFileName: (name) => name.match(FILE_CLIP_SLUG)?.[1] ?? null,
    readChannel: readTwitchChannel,
    listVods: listTwitchVods,
    fetchVod: fetchTwitchVod,
    vodOfClip: async (clip, signal) => {
        if (!clip.streamId) {
            throw new Error(`Twitch names no VOD for clip ${clip.id}`);
        }

        // A Twitch clip names its VOD's own id.
        return fetchTwitchVod(clip.streamId, signal);
    },
    vodPlayback: async ({ vod, quality, signal }) => {
        const masterUrl = await twitchVodPlaylistUrl(vod.id, signal);
        return readVodPlayback({ masterUrl, quality, fetchText: fetchTwitchText, signal });
    },
    fetchPlaylist: fetchTwitchText,
    refusal: async (vod, signal) => {
        // Twitch's VOD record says nothing about access; its CDN refuses the playlist of a subscriber-only one.
        try {
            await fetchTwitchText(await twitchVodPlaylistUrl(vod.id, signal), signal);
            return null;
        } catch (error) {
            if (error instanceof TwitchApiError && error.status === 403) {
                return "This recording is for subscribers only, so it is left alone.";
            }

            throw error;
        }
    },
    placeClips: placeTwitchClips,
};
