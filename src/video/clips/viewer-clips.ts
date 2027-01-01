import { logger } from "@genesiscz/utils/logger";
import type { Clip, ClipProvider, ClipRange, Vod, VodPlayback } from "./types";

/**
 * One clip that a viewer made, with its place in the recording: `fromSec` is its first second there, `toSec` its
 * last.
 */
export interface ViewerClip {
    id: string;
    title: string;
    views: number;
    fromSec: number;
    toSec: number;
    createdAt: string;
    /** The same number for each clip of one person, so that five clips of one fan are one opinion. Null: the site does not say. */
    maker: number | null;
    /** Who made it, as the site writes the name. A note of a video thanks him; nothing else shows it. */
    by: string | null;
}

const DAY_MS = 86_400_000;

function rangeFor(startedAt: string): ClipRange {
    const days = (Date.now() - Date.parse(startedAt)) / DAY_MS;
    return days < 6 ? "week" : days < 29 ? "month" : "all";
}

/** The clips that viewers made of one recording, with the page of each, ordered by their place in it. */
export async function readViewerPositions({
    provider,
    vod,
    signal,
}: {
    provider: ClipProvider;
    vod: Vod;
    signal?: AbortSignal;
}): Promise<{ total: number; clips: Array<ViewerClip & { url: string }> }> {
    const listed = await provider.listClips({
        channel: vod.channel,
        sort: provider.sorts[0],
        range: rangeFor(vod.startedAt),
        limit: 0,
        since: new Date(vod.startedAt),
        signal,
    });
    const own = new Set([vod.id, vod.streamId]);
    const candidates = listed.filter((clip) => clip.streamId === null || own.has(clip.streamId));
    let playback: VodPlayback | null = null;

    try {
        playback = await provider.vodPlayback({ vod, quality: "worst", signal });
    } catch (error) {
        signal?.throwIfAborted();
        logger.debug({ error, vod: vod.id }, "No playlist for this VOD; the site's own offsets place its clips");
    }

    const { sources } = await provider.placeClips({
        clips: candidates,
        jobs: 2,
        signal,
        vod: playback ? { vod, playback } : undefined,
    });
    const mine = candidates.filter((clip) => own.has(sources.get(clip.id)?.streamId ?? clip.streamId ?? ""));
    const makers = [...new Set(mine.flatMap(({ creator }) => creator ?? []))];
    const place = (clip: Clip) => {
        const fromSec = sources.get(clip.id)?.vodOffsetSec;
        return fromSec === null || fromSec === undefined
            ? []
            : [
                  {
                      id: clip.id,
                      title: clip.title,
                      views: clip.views,
                      fromSec: Math.round(fromSec),
                      toSec: Math.round(fromSec + clip.durationSec),
                      createdAt: clip.createdAt,
                      url: clip.pageUrl,
                      maker: clip.creator === null ? null : makers.indexOf(clip.creator) + 1,
                      by: clip.creator,
                  },
              ];
    };
    return { total: mine.length, clips: mine.flatMap(place).sort((a, b) => a.fromSec - b.fromSec) };
}
