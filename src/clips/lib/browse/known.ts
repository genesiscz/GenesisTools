import { logger } from "@genesiscz/utils/logger";
import { clipRows } from "../clip";
import { channelsOf, profileNamed } from "../prepare/source";
import { readStreamerMemory, watchedStreamers } from "../streamer-memory";
import { knownVods, profileOf } from "../streamer-pages";
import { streamerPicture } from "../streamer-picture";
import { type BrowseKnown, browseSiteSchema } from "./types";

/** The channel that the address of a clip or of a page names: the first part of its path, where that is a channel. */
function channelInAddress(address: string): BrowseKnown["channels"] {
    const found = /(?:^|\/\/)(?:www\.)?(kick\.com|twitch\.tv)\/([\w-]+)\/(?:clips?)\//iu.exec(address);

    if (!found) {
        return [];
    }

    return [{ site: found[1].toLowerCase() === "kick.com" ? "kick" : "twitch", channel: found[2].toLowerCase() }];
}

/** A streamer with no profile and no page is still known by the clips of him that are here. */
function channelsOfClips(slug: string): BrowseKnown["channels"] {
    const named = clipRows().flatMap((row) =>
        row.ok && row.value.streamer === slug && row.value.source.url ? channelInAddress(row.value.source.url) : []
    );
    return [...new Map(named.map((ref) => [`${ref.site}/${ref.channel}`, ref])).values()];
}

/** Where a streamer streams on a site that Browse lists: his profile first, else his page, else his clips. */
async function channelsNamed(slug: string): Promise<BrowseKnown["channels"]> {
    const profile = await profileNamed(slug);
    const found = profile
        ? channelsOf(profile).map(({ site, channel }) => ({ site: site as string, channel }))
        : readStreamerMemory(slug).pages.map(({ site, handle }) => ({ site: site as string, channel: handle }));
    const listed = found.flatMap(({ site, channel }) => {
        const known = browseSiteSchema.safeParse(site);
        return known.success ? [{ site: known.data, channel }] : [];
    });
    return listed.length > 0 ? listed : channelsOfClips(slug);
}

/** The streamers that he has (watched, or with clips or recordings here), with a channel that can be browsed. */
export async function knownStreamers(): Promise<BrowseKnown[]> {
    const clips = clipRows().flatMap((row) => (row.ok && row.value.streamer ? [row.value.streamer] : []));
    const vods = knownVods().flatMap((vod) => (vod.streamer ? [vod.streamer] : []));
    const slugs = [...new Set([...watchedStreamers().map(({ slug }) => slug), ...clips, ...vods])];
    const rows = await Promise.all(
        slugs.map(async (slug): Promise<BrowseKnown[]> => {
            try {
                const channels = await channelsNamed(slug);
                const name = (await profileOf(slug))?.name ?? slug;
                return channels.length > 0 ? [{ slug, name, picture: streamerPicture(slug), channels }] : [];
            } catch (error) {
                logger.warn({ error, slug }, "[clips] browse: a streamer does not read");
                return [];
            }
        })
    );
    return rows.flat().sort((a, b) => a.name.localeCompare(b.name));
}
