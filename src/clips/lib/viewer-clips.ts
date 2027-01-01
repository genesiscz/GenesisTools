import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProviderId } from "@app/video/clips/types";
import { readViewerPositions, type ViewerClip } from "@app/video/clips/viewer-clips";
import { z } from "zod";
import { readCacheFile, writeJsonFile } from "./json-file";

const MAX_AGE_MS = 3600_000;

/** 2: Twitch clips stand at their start; version 1 held their end. */
const VERSION = 2;

export const viewerClipsSchema = z.object({
    version: z.literal(VERSION),
    fetchedAt: z.string(),
    /** Every clip the site lists for this recording, also the ones without a place in it. */
    total: z.number(),
    clips: z.array(
        z.object({
            atSec: z.number(),
            durationSec: z.number(),
            title: z.string(),
            views: z.number(),
            url: z.string(),
            /** Missing in a list saved before 2026-12-28; such a list is read from the site again. */
            id: z.string().optional(),
            createdAt: z.string().optional(),
            /** A number for whoever made it. Missing in a list from before 2026-12-28. */
            maker: z.number().int().nullable().optional(),
            /** The name of whoever made it. Missing in a list saved before 2026-12-28 20:00. */
            by: z.string().nullable().optional(),
        })
    ),
});
export type ViewerClips = z.infer<typeof viewerClipsSchema>;

/**
 * The clips that were read of a recording before, as the signals want them, or null when nobody read them. A list of an
 * older version holds the ends of Twitch clips, so it is not read.
 */
export function savedViewerClips(dir: string): ViewerClip[] | null {
    const saved = readCacheFile(join(dir, "viewer-clips.json"), viewerClipsSchema, VERSION);
    return saved
        ? saved.clips.map(({ id, url, title, views, atSec, durationSec, createdAt, maker, by }) => ({
              id: id ?? url,
              title,
              views,
              fromSec: atSec,
              toSec: atSec + durationSec,
              createdAt: createdAt ?? saved.fetchedAt,
              maker: maker ?? null,
              by: by ?? null,
          }))
        : null;
}

/** The clips that viewers made of one recording, with their second in it; read once an hour. */
export async function readViewerClips({
    site,
    vodId,
    dir,
    signal,
}: {
    site: ClipProviderId;
    vodId: string;
    dir: string;
    signal?: AbortSignal;
}): Promise<ViewerClips> {
    const path = join(dir, "viewer-clips.json");
    const saved = readCacheFile(path, viewerClipsSchema, VERSION);

    if (saved && Date.now() - Date.parse(saved.fetchedAt) < MAX_AGE_MS) {
        return saved;
    }

    const provider = CLIP_PROVIDERS[site];
    const vod = await provider.fetchVod(vodId, signal);
    const { total, clips } = await readViewerPositions({ provider, vod, signal });
    return writeJsonFile(path, viewerClipsSchema, {
        version: VERSION,
        fetchedAt: new Date().toISOString(),
        total,
        clips: clips.map(({ id, title, views, url, fromSec, toSec, createdAt, maker, by }) => ({
            atSec: fromSec,
            durationSec: toSec - fromSec,
            title,
            views,
            url,
            id,
            createdAt,
            maker,
            by,
        })),
    });
}
