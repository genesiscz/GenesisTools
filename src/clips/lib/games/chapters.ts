import { API_ROOT, getKickJson } from "@app/video/kick/api";
import { gql } from "@app/video/twitch/api";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { type VodSource, vodSourceOf } from "../sites";
import type { Chapter } from "./index";

interface Asked {
    source: VodSource;
    channel: string;
    durationSec: number;
    signal?: AbortSignal;
}

const twitchPick = z.object({
    video: z
        .object({
            game: z.object({ displayName: z.string() }).nullish(),
            moments: z.object({
                edges: z.array(
                    z.object({
                        node: z.object({
                            positionMilliseconds: z.number(),
                            durationMilliseconds: z.number(),
                            details: z.object({ game: z.object({ displayName: z.string() }).nullish() }).nullish(),
                        }),
                    })
                ),
            }),
        })
        .nullish(),
});

/** Twitch marks each change of the category inside a recording; one that never changed has no mark. */
async function twitchChapters({ source, durationSec, signal }: Asked): Promise<Chapter[]> {
    const { video } = await gql({
        query: `query { video(id: ${SafeJSON.stringify(source.id)}) { game { displayName } moments(momentRequestType: VIDEO_CHAPTER_MARKERS, first: 100) { edges { node { positionMilliseconds durationMilliseconds details { ... on GameChangeMomentDetails { game { displayName } } } } } } } }`,
        pick: twitchPick,
        signal,
    });
    const marks = (video?.moments.edges ?? []).flatMap(({ node }) => {
        const category = node.details?.game?.displayName;
        const fromSec = node.positionMilliseconds / 1000;
        return category ? [{ category, fromSec, toSec: fromSec + node.durationMilliseconds / 1000 }] : [];
    });

    if (marks.length > 0) {
        return marks;
    }

    return video?.game ? [{ category: video.game.displayName, fromSec: 0, toSec: durationSec }] : [];
}

const kickPick = z.array(
    z.object({
        video: z.object({ uuid: z.string() }),
        categories: z.array(z.object({ name: z.string() })).nullish(),
    })
);

/** Kick names the categories of a recording and not when each was on, so each counts for the whole of it. */
async function kickChapters({ source, channel, durationSec, signal }: Asked): Promise<Chapter[]> {
    const videos = await getKickJson({
        url: `${API_ROOT}/channels/${encodeURIComponent(channel.toLowerCase())}/videos`,
        schema: kickPick,
        signal,
    });
    const found = videos.find(({ video }) => video.uuid === source.id);
    return (found?.categories ?? []).map(({ name }) => ({ category: name, fromSec: 0, toSec: durationSec }));
}

const SITES: Record<VodSource["site"], (asked: Asked) => Promise<Chapter[]>> = {
    twitch: twitchChapters,
    kick: kickChapters,
    youtube: async () => [],
};

/** The categories of a recording, or null when the site does not say: then the picture has to show the game. */
export async function recordingChapters(recording: {
    url: string;
    channel: string;
    durationSec: number;
    signal?: AbortSignal;
}): Promise<Chapter[] | null> {
    const source = vodSourceOf(recording.url);

    try {
        const chapters = await SITES[source.site]({ ...recording, source });
        return chapters.length > 0 ? chapters : null;
    } catch (error) {
        logger.warn({ error, url: recording.url }, "The categories of the recording were not read");
        return null;
    }
}
