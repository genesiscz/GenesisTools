import { join } from "node:path";
import { z } from "zod";
import { AUDIENCES } from "./audience/levels";
import { changeJsonFile, readJsonFile } from "./json-file";
import { clipsDir } from "./paths";

export const CLIP_PLATFORMS = ["tiktok", "instagram", "youtube", "x", "facebook"] as const;

export const accountConnectionSchema = z.object({
    publisher: z.string(),
    accountId: z.string(),
    handle: z.string().nullable(),
    name: z.string(),
    scopes: z.array(z.string()),
    connectedAt: z.string(),
});
/** Where clips go: a mixed channel, one of a single streamer (a bounty may demand it), or one run for a client. */
export const clipChannelSchema = z.object({
    id: z.string(),
    name: z.string(),
    scope: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("mixed") }),
        z.object({ kind: z.literal("streamer"), slug: z.string() }),
        z.object({ kind: z.literal("client"), slug: z.string(), agreement: z.string() }),
    ]),
    accounts: z.array(
        z.object({
            platform: z.enum(CLIP_PLATFORMS),
            url: z.string(),
            /** The login of a publisher (`publishers/`). It holds no secret: tokens are in the vault only. */
            connection: accountConnectionSchema.optional(),
            /** Who watches there. A clip on a more open level goes out in a stricter version (audience/versions.ts). */
            audience: z.enum(AUDIENCES).optional(),
        })
    ),
});
export type ClipChannel = z.infer<typeof clipChannelSchema>;

export const publicationSchema = z.object({
    clipId: z.string(),
    channelId: z.string(),
    platform: z.enum(CLIP_PLATFORMS),
    url: z.string().nullable(),
    submittedAt: z.string().nullable(),
    views: z.array(z.object({ at: z.string(), count: z.number().int().nonnegative() })),
});
export type Publication = z.infer<typeof publicationSchema>;

export const channelsFileSchema = z.object({
    version: z.literal(1),
    channels: z.array(clipChannelSchema),
    publications: z.array(publicationSchema),
});
export type ChannelsFile = z.infer<typeof channelsFileSchema>;

const channelsPath = () => join(clipsDir(), "channels.json");

const noChannels = (): ChannelsFile => ({ version: 1, channels: [], publications: [] });

export function readChannels(): ChannelsFile {
    return readJsonFile(channelsPath(), channelsFileSchema) ?? noChannels();
}

/** Changes the saved channels as one step: the change gets what the file holds now. */
export function changeChannels(change: (now: ChannelsFile) => ChannelsFile): ChannelsFile {
    return changeJsonFile(channelsPath(), channelsFileSchema, (now) => change(now ?? noChannels()));
}

/** Puts a whole file in the place of the saved one. */
export const saveChannels = (file: ChannelsFile): ChannelsFile => changeChannels(() => file);
