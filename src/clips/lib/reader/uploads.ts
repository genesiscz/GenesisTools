import { join } from "node:path";
import { listYoutubeVideos, type YoutubeListedVideo } from "@app/video/lib/youtube/list";
import { logger, out } from "@genesiscz/utils/logger";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { channelsOf, profileNamed } from "../prepare/source";
import { vodKey, youtubeVideoId } from "../sites";
import { readStreamerMemory } from "../streamer-memory";
import { readYoutubeInfo } from "../youtube";
import { youtubeSoundLevels } from "../youtube-sound";
import { oneShift, placeOnce, type TwinPart, twinParts } from "./twin";

/** Many streamers put their Twitch and Kick evenings on YouTube, whole or in parts, and YouTube writes the words. */

const DAY_MS = 86_400_000;
/** An upload comes up to so long after its stream. The dates of a list are rough, so a day before counts too. */
const AFTER_DAYS = 14;
const LISTED = 60;
const SHORTEST_SEC = 8 * 60;
/** So many uploads are heard for one recording. Each one costs a few MB before it is known to fit. */
const MOST_TRIED = 10;
const MOST_MISSES = 3;
/** A piece from the middle says whether an upload is of this evening, and two more whether anything was cut out of it. */
const PROBE_SEC = 240;
const PROBES = [0.45, 0.04, 0.93];
const LOOK_AGAIN_MS = 12 * 3600_000;
/** From here on there is nothing left to look for. */
const ENOUGH = 0.95;

const partSchema = z.object({ fromSec: z.number(), toSec: z.number(), shiftSec: z.number(), score: z.number() });
const uploadSchema = z.object({
    id: z.string(),
    url: z.string(),
    title: z.string(),
    durationSec: z.number(),
    /** Empty: it was heard, and it is of another evening. */
    parts: z.array(partSchema),
});
const twinsSchema = z.object({ version: z.literal(1), lookedAt: z.string(), uploads: z.array(uploadSchema) });
export type Upload = z.infer<typeof uploadSchema>;
export type Twins = z.infer<typeof twinsSchema>;

const twinsPath = (vodId: string) => join(clipsDir("vods", vodId), "twins.json");
export const readTwins = (vodId: string): Twins | undefined => readJsonFile(twinsPath(vodId), twinsSchema);

/** The folder of an upload below `vods/`, the same one that it has as a recording of its own. */
export const uploadKey = (id: string) => vodKey({ site: "youtube", id });
/** The YouTube pages of a streamer: from his profile, and what a person added. */
export async function youtubePages(streamer: string): Promise<string[]> {
    const profile = await profileNamed(streamer);
    const own = readStreamerMemory(streamer).pages.filter(({ site }) => site === "youtube");
    return [
        ...new Set([
            ...(profile ? channelsOf(profile) : [])
                .filter(({ site }) => site === "youtube")
                .map((item) => item.channel),
            ...own.map(({ url }) => url),
        ]),
    ];
}

/** "23.12.2026", "23. 12. 2026" or "2026-12-23" in a title. */
function dayInTitle(title: string): string | null {
    const czech = /(?<!\d)(\d{1,2})\. ?(\d{1,2})\. ?(20\d\d)(?!\d)/u.exec(title);
    const iso = /(?<!\d)(20\d\d)[- ](\d\d)[- ](\d\d)(?!\d)/u.exec(title);
    const [year, month, day] = czech ? [czech[3], czech[2], czech[1]] : (iso?.slice(1) ?? []);
    return year ? `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}` : null;
}

const pragueDay = (date: Date) => date.toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" });

/** The uploads that can be of this evening, the most likely first. */
export function likelyUploads(
    videos: readonly YoutubeListedVideo[],
    { startedAt, durationSec }: { startedAt: string; durationSec: number }
): YoutubeListedVideo[] {
    const start = Date.parse(startedAt);
    // An evening that runs over midnight has two days, and its uploads mostly name the first one.
    const evening = [start, start + durationSec * 1000].map((at) => pragueDay(new Date(at)));
    return videos
        .filter((video) => (video.durationSec ?? 0) >= SHORTEST_SEC && (video.durationSec ?? 0) <= durationSec * 1.05)
        .flatMap((video) => {
            const day = dayInTitle(video.title);
            const daysAfter = video.publishedAt ? (Date.parse(video.publishedAt) - start) / DAY_MS : 1;

            if (day ? !evening.includes(day) : daysAfter < -1 || daysAfter > AFTER_DAYS) {
                return [];
            }

            return [{ video, rank: day ? evening.indexOf(day) - 2 : Math.abs(daysAfter - 0.5) }];
        })
        .sort((a, b) => a.rank - b.rank || (b.video.durationSec ?? 0) - (a.video.durationSec ?? 0))
        .map(({ video }) => video);
}

/** The video that a person names as the same evening. */
export async function namedUpload(url: string, signal?: AbortSignal): Promise<YoutubeListedVideo> {
    const id = youtubeVideoId(url);

    if (!id) {
        throw new Error(`"${url}" is not the address of a YouTube video`);
    }

    const info = await readYoutubeInfo(url, signal);
    return {
        id,
        url,
        title: info.title ?? id,
        publishedAt: null,
        views: null,
        durationSec: info.duration ?? null,
        liveStatus: null,
    };
}
export interface TwinSearch {
    vod: { id: string; streamer: string | null; startedAt: string | null; durationSec: number };
    /** The level of each second of the recording from its start. */
    levels: readonly number[];
    /** One video that a person names, in place of a search. */
    named?: YoutubeListedVideo;
    signal?: AbortSignal;
}

export interface TwinDeps {
    pages(streamer: string): Promise<string[]>;
    list(channel: string, signal?: AbortSignal): Promise<YoutubeListedVideo[]>;
    hear: typeof youtubeSoundLevels;
}

export const LIVE_TWINS: TwinDeps = {
    pages: youtubePages,
    async list(channel, signal) {
        const lists = await Promise.all(
            (["videos", "streams"] as const).map((tab) =>
                listYoutubeVideos({ channel, tab, limit: LISTED, exact: false, signal })
            )
        );
        return lists.flatMap(({ videos }) => videos);
    },
    hear: youtubeSoundLevels,
};

const coveredSec = (uploads: readonly Upload[]) =>
    uploads.flatMap(({ parts }) => parts).reduce((sum, part) => sum + part.toSec - part.fromSec, 0);

/** Hears one upload: three pieces, and all of it only when they stand in the recording at different shifts. */
async function heardIn(
    video: YoutubeListedVideo,
    { levels, signal, named }: TwinSearch,
    { hear }: TwinDeps
): Promise<TwinPart[]> {
    const durationSec = video.durationSec ?? 0;
    const places: Array<{ atSec: number; foundSec: number | null }> = [];

    if (durationSec > PROBES.length * PROBE_SEC) {
        for (const share of PROBES) {
            const atSec = Math.floor((durationSec - PROBE_SEC) * share);
            const piece = await hear({ url: video.url, fromSec: atSec, toSec: atSec + PROBE_SEC, signal });
            places.push({ atSec, foundSec: placeOnce(piece, levels) });

            if (places[0].foundSec === null && !named) {
                return [];
            }
        }

        const shiftSec = oneShift(places);

        if (shiftSec !== null) {
            return [{ fromSec: 0, toSec: Math.floor(durationSec), shiftSec, score: 1 }];
        }

        out.log.info(`"${video.title}" is of this evening and was cut; loading its sound to place its words`);
    }

    return twinParts(await hear({ url: video.url, signal }), levels);
}

/** The uploads that show this recording, each with the shift of its parts. Saved, also when there is none. */
export async function findTwins(search: TwinSearch, deps: TwinDeps = LIVE_TWINS): Promise<Twins> {
    const { vod, named, signal } = search;
    const saved = readTwins(vod.id);
    const known = saved?.uploads ?? [];

    if (!named && saved && Date.now() - Date.parse(saved.lookedAt) < LOOK_AGAIN_MS) {
        return saved;
    }

    const videos = named ? [named] : await listed(search, deps);
    const open = videos.filter((video) => named || !known.some((upload) => upload.id === video.id));
    const uploads = [...known];

    let misses = 0;

    for (const video of open.slice(0, MOST_TRIED)) {
        const isDone = coveredSec(uploads) >= ENOUGH * vod.durationSec;

        // The likely ones come first, so behind a row of strangers there is no friend.
        // An upload that a person names is always heard, and its old entry stays until the new one is there.
        if (!named && (isDone || (misses >= MOST_MISSES && coveredSec(uploads) > 0))) {
            break;
        }

        try {
            const parts = await heardIn(video, search, deps);
            misses = parts.length > 0 ? 0 : misses + 1;
            const old = uploads.findIndex((upload) => upload.id === video.id);

            if (old >= 0) {
                uploads.splice(old, 1);
            }

            uploads.push({
                id: video.id,
                url: video.url,
                title: video.title,
                durationSec: video.durationSec ?? 0,
                parts,
            });
        } catch (error) {
            signal?.throwIfAborted();
            logger.warn({ error, video: video.id }, "[clips] an upload could not be heard");
        }
    }

    // A probe of one named upload listed no channel, so the time of the last automatic look stays.
    const lookedAt = named ? (saved?.lookedAt ?? new Date(0).toISOString()) : new Date().toISOString();
    return writeJsonFile(twinsPath(vod.id), twinsSchema, { version: 1, lookedAt, uploads });
}

async function listed({ vod, signal }: TwinSearch, deps: TwinDeps): Promise<YoutubeListedVideo[]> {
    const { streamer, startedAt, durationSec } = vod;

    if (!streamer || !startedAt) {
        return [];
    }

    const videos: YoutubeListedVideo[] = [];

    for (const page of await deps.pages(streamer)) {
        try {
            videos.push(...(await deps.list(page, signal)));
        } catch (error) {
            signal?.throwIfAborted();
            logger.warn({ error, page }, "[clips] a YouTube page gave no list");
        }
    }

    return likelyUploads(videos, { startedAt, durationSec });
}
