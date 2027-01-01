import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { KickApiError } from "@app/video/kick/api";
import { listYoutubeVideos } from "@app/video/lib/youtube/list";
import { TwitchApiError } from "@app/video/twitch/api";
import { logger } from "@genesiscz/utils/logger";
import { recordRunningStream } from "./chat-load";
import { slugOf } from "./find";
import { type Channel, channelsOf, profileNamed } from "./prepare/source";
import {
    accessOf,
    noteRecording,
    type Recording,
    readRecording,
    recordingRows,
    type SeenRecording,
    seenVod,
} from "./recording";
import { vodKey, vodSourceOf } from "./sites";
import { readStreamerMemory } from "./streamer-memory";
import { keepPicture } from "./streamer-picture";

const { log } = logger.scoped("clips-tick");

/** What the clock needs of the sites. A test has its own. */
export interface SiteDeps {
    /** The recordings that a channel shows now, also one that runs, and its picture when the same answer names it. */
    list(
        channel: Channel,
        streamer: string,
        signal?: AbortSignal
    ): Promise<{ recordings: SeenRecording[]; picture: string | null }>;
    /** Whether anybody can watch a recording. Asked only when the list does not say it. */
    isOpen(recording: Recording, signal?: AbortSignal): Promise<boolean>;
    /** Loads the picture of a streamer from its address. */
    picture(streamer: string, url: string | null, signal?: AbortSignal): Promise<void>;
    /** The site says that there is no such recording any more. Any other failure throws. */
    isGone(recording: Recording, signal?: AbortSignal): Promise<boolean>;
    /** Writes the chat of a running stream down, so it is there when the stream ends. */
    recordChat(url: string): void;
}

const VOD_PAGE = {
    kick: (channel: string) => `https://kick.com/${channel}/videos/`,
    twitch: () => "https://www.twitch.tv/videos/",
};
/** One look at YouTube costs seconds, and nobody ends more streams than this between two looks. */
const YOUTUBE_NEWEST = 5;

export const LIVE_SITES: SiteDeps = {
    async list({ site, channel }, streamer, signal) {
        if (site === "youtube") {
            const { videos } = await listYoutubeVideos({
                ...{ channel, tab: "streams", limit: YOUTUBE_NEWEST, exact: false },
                signal,
            });
            const recordings = videos
                .filter(({ liveStatus }) => liveStatus !== "is_upcoming")
                .map(({ url, title, durationSec, publishedAt, liveStatus }) => ({
                    ...{
                        id: vodKey(vodSourceOf(url)),
                        site,
                        url,
                        title,
                        streamer,
                        durationSec,
                        startedAt: publishedAt,
                    },
                    live: liveStatus === "is_live" || liveStatus === "post_live",
                    access: "open" as const,
                }));
            // YouTube names the picture of a channel only on its page, and one more request is not worth it.
            return { recordings, picture: null };
        }

        const vods = await CLIP_PROVIDERS[site].listVods(channel, signal);
        const recordings = vods.map((vod) => {
            const url = vod.pageUrl ?? `${VOD_PAGE[site](channel)}${vod.id}`;
            return seenVod(vod, { id: vodKey(vodSourceOf(url)), url, streamer });
        });
        return { recordings, picture: vods[0]?.channelPicture ?? null };
    },
    picture: (streamer, url, signal) => keepPicture(streamer, url, { signal }),
    async isGone({ site, url }, signal) {
        if (site !== "kick" && site !== "twitch") {
            return false;
        }

        try {
            await CLIP_PROVIDERS[site].fetchVod(vodSourceOf(url).id, signal);
            return false;
        } catch (error) {
            if ((error instanceof TwitchApiError || error instanceof KickApiError) && error.status === 404) {
                return true;
            }

            throw error;
        }
    },
    async isOpen({ site, url }, signal) {
        if (site !== "kick" && site !== "twitch") {
            return true;
        }

        const provider = CLIP_PROVIDERS[site];
        return (await provider.refusal(await provider.fetchVod(vodSourceOf(url).id, signal), signal)) === null;
    },
    recordChat: (url) => {
        recordRunningStream(url);
    },
};

/** Where somebody streams: his profile says it, else what a person wrote down, else his name as a channel. */
export async function channelsNamed(streamer: string): Promise<{ channels: Channel[]; hasMain: boolean }> {
    const profile = await profileNamed(streamer);

    if (profile) {
        return { channels: channelsOf(profile), hasMain: Boolean(profile.mainPlatform) };
    }

    const { pages } = readStreamerMemory(streamer);
    return pages.length > 0
        ? { channels: pages.map(({ site, handle }) => ({ site, channel: handle })), hasMain: true }
        : {
              channels: [
                  { site: "kick", channel: slugOf(streamer) },
                  { site: "twitch", channel: slugOf(streamer) },
              ],
              hasMain: false,
          };
}

const SAME_FOR_MS = 6 * 3600_000;
/** A header is written when something of it is new, because each write wakes every window. */
function isNews(seen: SeenRecording, saved: Recording | undefined, now: Date): boolean {
    if (!saved || seen.live || saved.goneAt || now.getTime() - Date.parse(saved.seenAt) > SAME_FOR_MS) {
        return true;
    }

    const known: Partial<Record<string, unknown>> = saved;
    return Object.entries({ ...seen, access: accessOf(seen, saved) }).some(
        ([key, value]) => !Bun.deepEquals(known[key], value)
    );
}

/** The usual age at which this channel loses a recording, from the ones that went. Null: none went yet, so nobody knows. */
function usualAgeMs(rows: readonly Recording[]): number | null {
    const ages = rows
        .flatMap(({ goneAt, startedAt }) => (goneAt && startedAt ? [Date.parse(goneAt) - Date.parse(startedAt)] : []))
        .sort((a, b) => a - b);
    return ages.length > 0 ? ages[Math.floor(ages.length / 2)] : null;
}

const MOST_GONE_ASKS = 2;

export interface StreamerLook {
    /** The recordings of the first of his channels that has a finished one, the newest first. */
    recordings: Recording[];
    /** Why nobody could look, or null. */
    failed: string | null;
}

/** Asks the sites what a streamer has now, and writes the headers. `saves: false` only answers. */
export async function lookAtStreamer(
    streamer: string,
    deps: SiteDeps,
    { saves = true, signal, now = new Date() }: { saves?: boolean; signal?: AbortSignal; now?: Date } = {}
): Promise<StreamerLook> {
    const { channels, hasMain } = await channelsNamed(streamer);
    const known = recordingRows().flatMap((row) => (row.ok && row.value.streamer === streamer ? [row.value] : []));
    const failed: string[] = [];
    let chosen: Recording[] = [];
    let hasPicture = false;

    for (const channel of channels) {
        // A look at YouTube costs seconds, so only somebody who has nothing somewhere else is looked for there.
        if (channel.site === "youtube" && chosen.length > 0) {
            continue;
        }

        const ofSite = known.filter(({ site }) => site === channel.site);
        let seen: SeenRecording[];

        try {
            const { recordings, picture } = await deps.list(channel, streamer, signal);
            seen = recordings;

            // His main channel comes first, and its picture is the one that people know.
            if (saves && picture && !hasPicture) {
                hasPicture = true;
                await deps.picture(streamer, picture, signal);
            }
        } catch (error) {
            signal?.throwIfAborted();
            log.debug({ error, streamer, channel }, "a channel did not answer");
            failed.push(`${channel.site}: ${error instanceof Error ? error.message : String(error)}`);

            // What he shows somewhere else is not what the person meant.
            if (hasMain && channel === channels[0]) {
                break;
            }

            continue;
        }

        const age = usualAgeMs(ofSite);
        const rows = seen.map((item): Recording => {
            const goesAt =
                age !== null && item.startedAt && !item.live && !item.goesAt
                    ? { at: new Date(Date.parse(item.startedAt) + age).toISOString(), sure: false }
                    : undefined;
            const saved = readRecording(item.id);

            if (saves && isNews(item, saved, now)) {
                return noteRecording({ ...item, ...(goesAt ? { goesAt } : {}) }, now);
            }

            return {
                ...{
                    version: 1,
                    startedAt: null,
                    durationSec: null,
                    live: false,
                    access: "unknown",
                    games: [],
                    chapters: [],
                    chat: [],
                },
                ...{ goesAt: null, goneAt: null, seenAt: now.toISOString(), streamer },
                ...saved,
                ...item,
                access: accessOf(item, saved),
            };
        });

        if (saves) {
            await noteGone(ofSite, seen, deps, signal);
        }

        if (chosen.length === 0 && rows.some(({ live, access }) => !live && access !== "subscribers")) {
            chosen = rows;
        }
    }

    const sorted = chosen.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
    return {
        recordings: await whoMayWatch(sorted, deps, { saves, signal, now }),
        failed: chosen.length === 0 && failed.length > 0 ? failed.join("; ") : null,
    };
}

/** A stream of three weeks ago is not the newest one that a person has in mind. */
export const NEW_FOR_MS = 14 * 24 * 3600_000;
export const isRecent = ({ startedAt }: Pick<Recording, "startedAt">, now: number) =>
    now - Date.parse(startedAt ?? "") < NEW_FOR_MS;
const MOST_OPEN_ASKS = 3;

/** The list of Twitch does not say who may watch. The newest ones are asked, until one is open for everybody. */
async function whoMayWatch(
    recordings: readonly Recording[],
    deps: SiteDeps,
    { saves, signal, now }: { saves: boolean; signal?: AbortSignal; now: Date }
): Promise<Recording[]> {
    const answers = new Map<string, Recording["access"]>();
    const finished = recordings.filter((row) => !row.live && !row.goneAt && isRecent(row, now.getTime()));

    for (const recording of finished) {
        if (recording.access === "open" || answers.size === MOST_OPEN_ASKS) {
            break;
        }

        if (recording.access === "subscribers") {
            continue;
        }

        try {
            const isOpen = await deps.isOpen(recording, signal);
            answers.set(recording.id, isOpen ? "open" : "subscribers");

            if (isOpen) {
                break;
            }
        } catch (error) {
            signal?.throwIfAborted();
            log.debug({ error, id: recording.id }, "nobody said who may watch a recording");
            break;
        }
    }

    return recordings.map((recording) => {
        const access = answers.get(recording.id);
        const { id, site, url, title } = recording;
        return !access
            ? recording
            : saves
              ? noteRecording({ id, site, url, title, access }, now)
              : { ...recording, access };
    });
}

/** A recording that the list shows no more is asked for by name, because a list is short and a recording can be hidden. */
async function noteGone(
    known: readonly Recording[],
    seen: readonly SeenRecording[],
    deps: SiteDeps,
    signal?: AbortSignal
): Promise<void> {
    const listed = new Set(seen.map(({ id }) => id));
    const missing = known.filter(({ id, goneAt }) => !goneAt && !listed.has(id)).slice(0, MOST_GONE_ASKS);

    for (const recording of missing) {
        try {
            if (await deps.isGone(recording, signal)) {
                const { id, site, url, title } = recording;
                noteRecording({ id, site, url, title, live: false, goneAt: new Date().toISOString() });
            }
        } catch (error) {
            signal?.throwIfAborted();
            log.debug({ error, id: recording.id }, "nobody said whether a recording is still there");
        }
    }
}
