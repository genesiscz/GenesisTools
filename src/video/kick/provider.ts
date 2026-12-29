import { mapPool } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { chooseQuality } from "@genesiscz/utils/video/choose-quality";
import { readClipPlaylist, readStreamSpan, readVodPlayback, type StreamSpan } from "../clips/hls";
import type { Clip, ClipProvider, ClipSource, OffsetSource, PlacedClips, Vod, VodPlayback } from "../clips/types";
import {
    fetchKickClip,
    fetchKickText,
    fetchKickVod,
    isKickVodId,
    KICK_CLIP_SORTS,
    type KickClipSort,
    type KickVodInfo,
    kickChannelHead,
    kickClipPage,
    listKickClips,
    listKickVods,
    parseKickTarget,
} from "./api";
import { readKickChannel } from "./channel";
import { readVodStartByClock } from "./clock";

/** The 26 character ULID of a clip id (`clip_<ULID>`), which ends every Kick clip file name. */
const FILE_CLIP_ID = /-([0-9A-HJKMNP-TV-Z]{26})\.mp4$/i;

function isKickSort(value: string): value is KickClipSort {
    return KICK_CLIP_SORTS.some((sort) => sort === value);
}

function playlistOf(info: KickVodInfo): string {
    if (info.playlistUrl) {
        return info.playlistUrl;
    }

    const { vod } = info;
    throw new Error(
        `Kick VOD ${vod.pageUrl ?? vod.streamId} is ${vod.live ? "still live" : vod.access}; Kick serves no playlist for it without a login`
    );
}

/**
 * The VOD's first stream time, fitted from Kick's `vod_starts_at` of its clips. That value is the exact offset rounded
 * down to a whole second, so each clip puts the start inside a one-second window, and the clips of one VOD together
 * narrow it: measured 2026-11-21 on three public VODs (66, 97 and 146 clips), the window was 0.07 to 0.15 s and its
 * middle within 0.05 s of the playlist's own start. One clip alone is within 0.5 s. Null without a site offset; when
 * the windows do not meet, the median of their middles.
 */
export function fitVodStart(clips: Array<{ startAt: string; siteOffsetSec: number }>): string | null {
    const latest = clips
        .map((clip) => Date.parse(clip.startAt) / 1000 - clip.siteOffsetSec)
        .filter((value) => Number.isFinite(value));

    if (latest.length === 0) {
        return null;
    }

    // A loop, not Math.min(...latest): a backfill of every clip can pass more values than a call takes arguments.
    let high = Number.POSITIVE_INFINITY;
    let low = Number.NEGATIVE_INFINITY;

    for (const value of latest) {
        high = Math.min(high, value);
        low = Math.max(low, value - 1);
    }

    const start =
        low <= high
            ? (low + high) / 2
            : latest.map((value) => value - 0.5).sort((a, b) => a - b)[Math.floor(latest.length / 2)];
    const at = new Date(Math.round(start * 1000));
    return Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

/** A clip whose playlist carries no stream time keeps Kick's whole-second offset, with no stream time (`site`). */
function placeBySiteOffset({
    clip,
    streamId,
    vod,
}: {
    clip: Clip;
    streamId: string;
    vod: Vod | null;
}): ClipSource | null {
    if (clip.vodOffsetSec === null) {
        return null;
    }

    return {
        streamId,
        vodId: vod?.id ?? null,
        vodPageUrl: vod?.pageUrl ?? null,
        vodUrlAtClip: null,
        startAt: null,
        endAt: null,
        vodOffsetSec: clip.vodOffsetSec,
        vodEndOffsetSec: clip.vodOffsetSec + clip.durationSec,
        offsetFrom: "site",
    };
}

/**
 * Clip and VOD playlists both carry the stream time of every segment, also for a clip cut from the VOD later, so the
 * offset is their difference (`vod-playlist`). A subscriber-only VOD closes its playlist; then the start fitted from
 * Kick's `vod_starts_at` stands in (`site`, see `fitVodStart`), and without site offsets the clock of the stream does
 * (`stream-clock`, see `clock.ts`). Without any of them, the stream start does (`stream-start`),
 * which put 80 clips 3.6 to 4.8 s early.
 */
export function placeBySpan({
    streamId,
    span,
    fittedStartAt,
    clockStartAt,
    vod,
    playback,
}: {
    streamId: string;
    span: StreamSpan;
    fittedStartAt: string | null;
    clockStartAt: string | null;
    vod: Vod | null;
    playback: VodPlayback | null;
}): ClipSource {
    const [origin, offsetFrom]: [string | null, OffsetSource | null] = playback?.startAt
        ? [playback.startAt, "vod-playlist"]
        : fittedStartAt
          ? [fittedStartAt, "site"]
          : clockStartAt
            ? [clockStartAt, "stream-clock"]
            : vod
              ? [vod.startedAt, "stream-start"]
              : [null, null];
    const offset = origin ? (Date.parse(span.startAt) - Date.parse(origin)) / 1000 : null;
    return {
        streamId,
        vodId: vod?.id ?? null,
        vodPageUrl: vod?.pageUrl ?? null,
        vodUrlAtClip: null,
        startAt: span.startAt,
        endAt: span.endAt,
        vodOffsetSec: offset === null ? null : Math.round(offset * 1000) / 1000,
        vodEndOffsetSec: offset === null ? null : Math.round((offset + span.durationSec) * 1000) / 1000,
        offsetFrom,
    };
}

/** The VODs of the clips, each with its default variant when Kick serves it. A clip whose VOD is gone names none. */
async function readKickVods({
    clips,
    jobs,
    signal,
}: {
    clips: Clip[];
    jobs: number;
    signal?: AbortSignal;
}): Promise<Array<{ vod: Vod; playback: VodPlayback | null }>> {
    const ids = new Set(clips.flatMap(({ streamId }) => (streamId && isKickVodId(streamId) ? [streamId] : [])));
    const read = await mapPool({
        items: [...ids],
        jobs,
        signal,
        task: async (id) => {
            let info: KickVodInfo;

            try {
                info = await fetchKickVod(id, signal);
            } catch (error) {
                signal?.throwIfAborted();
                logger.warn({ error, vod: id }, "Kick VOD unreadable; its clips get stream times only");
                return null;
            }

            if (!info.playlistUrl) {
                return { vod: info.vod, playback: null };
            }

            try {
                const playback = await readVodPlayback({
                    masterUrl: info.playlistUrl,
                    fetchText: fetchKickText,
                    signal,
                });
                return { vod: info.vod, playback };
            } catch (error) {
                signal?.throwIfAborted();
                logger.warn({ error, vod: id }, "Kick VOD playlist unreadable; offsets count from the stream start");
                return { vod: info.vod, playback: null };
            }
        },
    });
    return read.filter((entry) => entry !== null);
}

/** Fills what the clip list leaves out (the VOD of a clip older than the VOD list, every offset) from the clip detail. */
async function completeClips({
    clips,
    incomplete,
    jobs,
    signal,
    details,
}: {
    clips: Clip[];
    incomplete: (clip: Clip) => boolean;
    jobs: number;
    signal?: AbortSignal;
    /** The details that were already read, by clip id: one placement asks for each clip once. */
    details: Map<string, Awaited<ReturnType<typeof fetchKickClip>>>;
}): Promise<Clip[]> {
    return mapPool({
        items: clips,
        jobs,
        signal,
        task: async (clip) => {
            if (!incomplete(clip)) {
                return clip;
            }

            try {
                const detail = details.get(clip.id) ?? (await fetchKickClip(clip.id, signal));
                details.set(clip.id, detail);
                return {
                    ...clip,
                    streamId: clip.streamId ?? detail.streamId,
                    vodOffsetSec: clip.vodOffsetSec ?? detail.vodOffsetSec,
                };
            } catch (error) {
                signal?.throwIfAborted();
                logger.warn(
                    { error, clip: clip.id },
                    "Kick clip detail unreadable; placing it with what the list says"
                );
                return clip;
            }
        },
    });
}

/** The start of each recording that neither its playlist nor the site's offsets give: one clip tells it for all. */
async function readClockStarts({
    clips,
    spans,
    vodByStream,
    fittedByStream,
    jobs,
    signal,
}: {
    clips: Clip[];
    spans: ReadonlyMap<string, StreamSpan | null>;
    vodByStream: ReadonlyMap<string, { vod: Vod; playback: VodPlayback | null }>;
    fittedByStream: ReadonlyMap<string, string | null>;
    jobs: number;
    signal?: AbortSignal;
}): Promise<Map<string, string>> {
    const starts = new Map<string, string>();
    const closed = [...fittedByStream].flatMap(([streamId, fitted]) => (fitted === null ? [streamId] : []));
    await mapPool({
        items: closed,
        jobs,
        signal,
        task: async (streamId) => {
            const vod = vodByStream.get(streamId)?.vod;
            const clip = clips.find((item) => item.streamId === streamId && item.mediaUrl && spans.get(item.id));
            const span = clip && spans.get(clip.id);

            if (!vod || !clip?.mediaUrl || !span) {
                return;
            }

            try {
                const start = await readVodStartByClock({
                    clipUrl: clip.mediaUrl,
                    clipStartAt: span.startAt,
                    siteStartAt: vod.startedAt,
                    signal,
                });

                if (start) {
                    starts.set(streamId, start);
                }
            } catch (error) {
                signal?.throwIfAborted();
                logger.debug(
                    { error, clip: clip.id },
                    "The clock of a Kick clip is unreadable; its VOD keeps the site's start"
                );
            }
        },
    });
    return starts;
}

async function placeKickClips({
    clips: listed,
    jobs,
    signal,
    vod: known,
}: {
    clips: Clip[];
    jobs: number;
    signal?: AbortSignal;
    vod?: { vod: Vod; playback: VodPlayback };
}): Promise<PlacedClips> {
    const details = new Map<string, Awaited<ReturnType<typeof fetchKickClip>>>();
    const withVod = await completeClips({
        clips: listed,
        incomplete: (clip) => clip.streamId === null,
        jobs,
        signal,
        details,
    });
    // A cut already read its VOD and the variant it cuts: that variant's start is the origin of the cut's offsets.
    const vods = known ? [known] : await readKickVods({ clips: withVod, jobs, signal });
    const vodByStream = new Map(vods.map((entry) => [entry.vod.streamId, entry]));
    // Only a clip whose VOD playlist gives no start needs the site's offset.
    const clips = await completeClips({
        clips: withVod,
        incomplete: ({ streamId, vodOffsetSec }) =>
            streamId !== null && vodOffsetSec === null && !vodByStream.get(streamId)?.playback?.startAt,
        jobs,
        signal,
        details,
    });
    const spans = new Map<string, StreamSpan | null>();

    await mapPool({
        items: clips.filter((clip) => clip.streamId !== null),
        jobs,
        signal,
        task: async (clip) => {
            try {
                if (!clip.mediaUrl) {
                    throw new Error(`Kick names no playlist for clip ${clip.id}`);
                }

                spans.set(clip.id, await readStreamSpan({ url: clip.mediaUrl, fetchText: fetchKickText, signal }));
            } catch (error) {
                signal?.throwIfAborted();
                spans.set(clip.id, null);
                logger.warn({ error, clip: clip.id }, "Kick clip playlist unreadable; keeping the site offset");
            }
        },
    });

    const fittedByStream = new Map<string, string | null>();

    for (const [streamId, group] of Map.groupBy(clips, (clip) => clip.streamId)) {
        // A stream whose VOD playlist gave its start is placed from that; no fit is needed.
        if (streamId && !vodByStream.get(streamId)?.playback?.startAt) {
            const fitted = group.flatMap((clip) => {
                const span = spans.get(clip.id);
                return span && clip.vodOffsetSec !== null
                    ? [{ startAt: span.startAt, siteOffsetSec: clip.vodOffsetSec }]
                    : [];
            });
            fittedByStream.set(streamId, fitVodStart(fitted));
        }
    }

    const clockByStream = await readClockStarts({ clips, spans, vodByStream, fittedByStream, jobs, signal });
    const sources = new Map<string, ClipSource | null>();

    for (const clip of clips) {
        const streamId = clip.streamId;
        const span = spans.get(clip.id);

        if (!streamId) {
            sources.set(clip.id, null);
        } else if (span === null) {
            sources.set(clip.id, placeBySiteOffset({ clip, streamId, vod: vodByStream.get(streamId)?.vod ?? null }));
        } else if (span) {
            sources.set(
                clip.id,
                placeBySpan({
                    streamId,
                    span,
                    fittedStartAt: fittedByStream.get(streamId) ?? null,
                    clockStartAt: clockByStream.get(streamId) ?? null,
                    vod: vodByStream.get(streamId)?.vod ?? null,
                    playback: vodByStream.get(streamId)?.playback ?? null,
                })
            );
        }
    }

    return { sources, vods };
}

export const kickProvider: ClipProvider = {
    id: "kick",
    label: "Kick",
    sorts: KICK_CLIP_SORTS,
    defaultRange: "all",
    exampleClipsUrl: "https://kick.com/somechannel/clips?sort=date&range=day",
    parseTarget: parseKickTarget,
    listClips: ({ sort, ...options }) => {
        if (!isKickSort(sort)) {
            throw new Error(`Kick has no clip sort "${sort}"; it has ${KICK_CLIP_SORTS.join(", ")}`);
        }

        return listKickClips({ ...options, sort });
    },
    channelHead: kickChannelHead,
    clipPage: kickClipPage,
    playsAsListed: true,
    fetchClip: fetchKickClip,
    clipQualities: false,
    clipTimesFromPlaylist: true,
    // Kick serves a clip in the stream's own quality only, also when a master playlist adds subtitles to it.
    clipMedia: async ({ clip, quality, signal }) => {
        chooseQuality({ options: ["source"], quality, names: (name) => [name], height: () => null });

        if (!clip.mediaUrl) {
            throw new Error(`Kick names no playlist for clip ${clip.id}`);
        }

        // The address the checked fetch ended at, the one whose playlist was validated.
        const { url } = await readClipPlaylist({ url: clip.mediaUrl, fetchText: fetchKickText, signal });
        return { url, quality: "source", best: true };
    },
    clipFileId: (clip) => clip.id.replace(/^clip_/, ""),
    clipIdFromFileName: (name) => {
        const ulid = name.match(FILE_CLIP_ID)?.[1];
        return ulid ? `clip_${ulid.toUpperCase()}` : null;
    },
    readChannel: readKickChannel,
    listVods: listKickVods,
    fetchVod: async (id, signal) => (await fetchKickVod(id, signal)).vod,
    vodOfClip: async (clip, signal) => {
        if (!clip.streamId || !isKickVodId(clip.streamId)) {
            throw new Error(`Kick names no VOD for clip ${clip.id}: the VOD expired or was removed`);
        }

        return (await fetchKickVod(clip.streamId, signal)).vod;
    },
    vodPlayback: async ({ vod, quality, signal }) => {
        // A VOD the caller already knows is closed stays closed.
        const info = vod.access === "public" ? await fetchKickVod(vod.id, signal) : { vod, playlistUrl: null };
        return readVodPlayback({ masterUrl: playlistOf(info), quality, fetchText: fetchKickText, signal });
    },
    fetchPlaylist: fetchKickText,
    refusal: async (vod) =>
        vod.access === "public" ? null : "This recording is for subscribers only, so it is left alone.",
    placeClips: placeKickClips,
};
