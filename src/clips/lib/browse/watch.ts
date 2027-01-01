import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { profileNamed } from "../prepare/source";
import { changeStreamerMemory } from "../streamer-memory";
import type { TickDeps } from "../tick";
import { slugNamed, watchStreamer } from "../watch-change";
import type { BrowseSite } from "./types";

/** Watches a channel of the wall. A streamer without a profile needs his page, else no look at his site finds him. */
export async function watchChannel(
    { site, channel }: { site: BrowseSite; channel: string },
    clock: Pick<TickDeps, "arm">,
    providers = CLIP_PROVIDERS
): Promise<string> {
    const slug = await slugNamed(channel);

    if (!(await profileNamed(channel))) {
        const head = await providers[site].channelHead(channel);
        changeStreamerMemory(slug, ({ pages }) => ({
            pages: pages.some((page) => page.site === site)
                ? pages
                : [...pages, { site, handle: head.channel, url: head.url }],
        }));
    }

    await watchStreamer(slug, { after: "find" }, clock);
    return slug;
}
