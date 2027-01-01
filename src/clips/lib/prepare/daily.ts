import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { slugOf } from "../find";
import { providerOfUrl } from "../sites";
import { changeStreamerMemory, type StreamerMemory } from "../streamer-memory";
import { profileNamed } from "./source";

/** The key "prepareDaily" of config.json, before each streamer had his own watch (2026-12-28). */
const dailySchema = z.object({
    on: z.boolean().default(false),
    streamers: z.array(z.string()).default([]),
    count: z.number().int().min(1).max(20).default(5),
});

/** He could give a name, a slug or the address of a channel. */
async function streamerOf(name: string): Promise<{ slug: string; pages: StreamerMemory["pages"] }> {
    const site = providerOfUrl(name);
    const target = site && CLIP_PROVIDERS[site].parseTarget(name);
    const channel = target?.kind === "channel" ? target.channel : name;
    const slug = (await profileNamed(channel))?.slug ?? slugOf(channel);
    return { slug, pages: site && target?.kind === "channel" ? [{ site, handle: channel, url: name }] : [] };
}

/** Moves the run of each day into one watch for each streamer. The new files are written first, then the old key goes. */
export async function migrateDaily(arm: () => Promise<void>, now = new Date()): Promise<string[]> {
    const storage = new Storage("clips");
    const daily = dailySchema.safeParse(await storage.getConfigValue<unknown>("prepareDaily")).data;

    if (!daily?.on) {
        return [];
    }

    const slugs: string[] = [];

    for (const name of daily.streamers) {
        const { slug, pages } = await streamerOf(name);
        changeStreamerMemory(slug, (saved) => ({
            watch: saved.watch ?? { after: "prepare", count: daily.count, since: now.toISOString() },
            pages: saved.pages.length > 0 ? saved.pages : pages,
        }));
        slugs.push(slug);
    }

    await arm();
    await storage.atomicConfigUpdate<Record<string, unknown>>((config) => {
        delete config.prepareDaily;
    });
    logger.info({ slugs }, "[clips] the daily preparation became a watch for each streamer");
    return slugs;
}
