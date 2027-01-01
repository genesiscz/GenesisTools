import { CLIP_PROVIDER_IDS } from "@app/video/clips/types";
import { z } from "zod";

/** A site that Browse can list: a row of the table of clip providers. */
export const browseSiteSchema = z.enum(CLIP_PROVIDER_IDS);
export type BrowseSite = z.infer<typeof browseSiteSchema>;

/** A clip as the wall shows it. */
export const browseClipSchema = z.object({
    site: browseSiteSchema,
    id: z.string(),
    url: z.string(),
    title: z.string(),
    thumbnail: z.string().nullable(),
    durationSec: z.number().nonnegative(),
    views: z.number().int().nonnegative(),
    createdAt: z.string(),
    /** Who clipped it, as the site names him. */
    creator: z.string().nullable(),
    category: z.string().nullable(),
    mature: z.boolean(),
    /** A movie that plays as it is listed. Null: `browse.play` signs it when the pointer rests on the clip. */
    play: z.string().nullable(),
    /** The clip on this Mac that was made of it, or null. */
    clipId: z.string().nullable(),
});
export type BrowseClip = z.infer<typeof browseClipSchema>;

export const browseStreamSchema = z.object({
    site: browseSiteSchema,
    id: z.string(),
    url: z.string(),
    title: z.string(),
    startedAt: z.string(),
    durationSec: z.number().nonnegative(),
    live: z.boolean(),
    /** Why nothing can be taken from it, in one sentence; null: it can be taken. */
    locked: z.string().nullable(),
    /** The site takes it away at this time, or null. */
    expiresAt: z.string().nullable(),
    /** The recording is on this Mac already. */
    here: z.boolean(),
});
export type BrowseStream = z.infer<typeof browseStreamSchema>;

export const browseHeadSchema = z.object({
    site: browseSiteSchema,
    channel: z.string(),
    name: z.string(),
    picture: z.string().nullable(),
    followers: z.number().int().nonnegative().nullable(),
    live: z.boolean(),
    url: z.string(),
});
export type BrowseHead = z.infer<typeof browseHeadSchema>;

/** A streamer who is known here, with where he streams. */
export const browseKnownSchema = z.object({
    slug: z.string(),
    name: z.string(),
    /** A picture on this Mac, or null. */
    picture: z.string().nullable(),
    channels: z.array(z.object({ site: browseSiteSchema, channel: z.string() })),
});
export type BrowseKnown = z.infer<typeof browseKnownSchema>;

/** One address of the field. */
export const typedItemSchema = z.object({
    kind: z.enum(["clip", "stream"]),
    url: z.string(),
    /** The line as it was typed. */
    line: z.string(),
});
export type TypedItem = z.infer<typeof typedItemSchema>;

export const refusedLineSchema = z.object({ line: z.string(), why: z.string() });

/** clips: drafts. video: drafts, and one full video of them. part: a stretch of a stream, from and to. */
export const TAKE_WANTS = ["clips", "video", "part"] as const;
export type TakeWant = (typeof TAKE_WANTS)[number];

export const TAKE_STATES = ["waiting", "loading", "done", "failed"] as const;

export const takeItemSchema = z.object({
    key: z.string(),
    url: z.string(),
    title: z.string(),
    /** Seconds of the stream, for a part; null for a clip. */
    fromSec: z.number().nonnegative().nullable(),
    toSec: z.number().positive().nullable(),
    state: z.enum(TAKE_STATES),
    clipId: z.string().nullable(),
    /** Why it failed, in words for a person. */
    error: z.string().nullable(),
});
export type TakeItem = z.infer<typeof takeItemSchema>;

export const takeSchema = z.object({
    version: z.literal(1),
    id: z.string(),
    createdAt: z.string(),
    want: z.enum(TAKE_WANTS),
    title: z.string().nullable(),
    /** The shape of the full video. */
    format: z.string(),
    /** The full video that was made of the clips, or null. */
    video: z.string().nullable(),
    items: z.array(takeItemSchema).min(1),
});
export type Take = z.infer<typeof takeSchema>;
