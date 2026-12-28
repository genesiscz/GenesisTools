import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProviderId, Vod, VodPlayback } from "@app/video/clips/types";
import { logger } from "@genesiscz/utils/logger";
import { soundPlayback } from "../loudness";
import { vodKey, vodSourceOf } from "../sites";
import { loadParts, type Parts, type Playlist, readSegments, type Segment } from "./segments";

/** One rendition of a recording, cut into the segments that the site serves. */
export interface Rendition {
    name: string;
    /** The height of its picture in points; null for one without a picture. */
    height: number | null;
    segments: readonly Segment[];
    load(input: {
        segments: readonly Segment[];
        dir: string;
        headsOnly?: boolean;
        signal?: AbortSignal;
    }): Promise<Parts | null>;
}

/** A recording as the pass sees it; a test makes one up. */
export interface Recording {
    /** The folder name below `vods/`. */
    id: string;
    url: string;
    title: string;
    channel: string;
    durationSec: number;
    /** Its smallest sound, and its smallest picture: the same rendition on a site without a sound of its own. */
    sound(): Promise<Rendition>;
    smallest(): Promise<Rendition>;
    /** The rendition whose picture is this high, or the next one below it. */
    picture(height: number): Promise<Rendition>;
}

/** Pictures are asked for in these heights; the sites name no others. */
const HEIGHTS = [1080, 720, 480, 360, 160];

const heightOf = (name: string) => {
    const found = /^(\d+)p/.exec(name);
    return found ? Number(found[1]) : null;
};

function rendition(playback: VodPlayback, playlist: Playlist): Rendition {
    return {
        name: playback.variantName,
        height: heightOf(playback.variantName),
        segments: playlist.segments,
        load: ({ segments, dir, headsOnly, signal }) => loadParts({ playlist, segments, dir, headsOnly, signal }),
    };
}

export async function openRecording(url: string, signal?: AbortSignal): Promise<Recording> {
    const source = vodSourceOf(url);

    if (source.site === "youtube") {
        throw new Error("The signals of a YouTube video are not read: the site gives its sound and picture only whole");
    }

    const site: ClipProviderId = source.site;
    const provider = CLIP_PROVIDERS[site];
    const vod: Vod = await provider.fetchVod(source.id, signal);

    if (vod.live) {
        throw new Error("This recording is still live; the signals need the whole of it");
    }

    const open = async (playback: VodPlayback) =>
        rendition(
            playback,
            await readSegments({
                url: playback.variantUrl,
                provider: site,
                bitsPerSec: playback.bandwidth,
                fetchPlaylist: provider.fetchPlaylist,
                signal,
            })
        );
    const known = new Map<string, Promise<Rendition>>();
    const once = (key: string, make: () => Promise<Rendition>) => {
        const saved = known.get(key) ?? make();
        known.set(key, saved);
        return saved;
    };
    const smallest = () =>
        once("smallest", async () => open(await provider.vodPlayback({ vod, quality: "worst", signal })));
    return {
        id: vodKey(source),
        url,
        title: vod.title,
        channel: vod.channel,
        durationSec: Math.floor(vod.durationSec),
        smallest,
        // Only Twitch has a sound of its own; elsewhere the smallest picture carries it.
        sound: () =>
            site === "twitch" ? once("sound", async () => open(await soundPlayback(vod, signal))) : smallest(),
        picture: (height) =>
            once(`picture ${height}`, async () => {
                for (const next of HEIGHTS.filter((item) => item <= height)) {
                    try {
                        return await open(await provider.vodPlayback({ vod, quality: `${next}p`, signal }));
                    } catch (error) {
                        signal?.throwIfAborted();
                        logger.debug({ error, height: next }, "[clips] the recording has no rendition of this height");
                    }
                }

                return open(await provider.vodPlayback({ vod, quality: "best", signal }));
            }),
    };
}
