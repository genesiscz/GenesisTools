import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProviderId } from "@app/video/clips/types";
import { logger } from "@genesiscz/utils/logger";

export const SOURCE_SITES = ["twitch", "kick", "youtube"] as const;
export type SourceSite = (typeof SOURCE_SITES)[number];

export type VodSource = { site: ClipProviderId; id: string } | { site: "youtube"; id: string };

const YOUTUBE_HOSTS = /^(?:www\.|m\.)?(?:youtube\.com|youtu\.be)$/;

export function isYoutubeUrl(input: string): boolean {
    return URL.canParse(input) && YOUTUBE_HOSTS.test(new URL(input).hostname);
}

export function youtubeVideoId(input: string): string | null {
    if (!isYoutubeUrl(input)) {
        return null;
    }

    const url = new URL(input);
    const path = url.pathname.split("/").filter(Boolean);
    const id = url.hostname.endsWith("youtu.be")
        ? path[0]
        : (url.searchParams.get("v") ?? (path[0] === "live" ? path[1] : null));
    return id && /^[\w-]{11}$/.test(id) ? id : null;
}

export function providerOfUrl(input: string): ClipProviderId | null {
    if (!URL.canParse(input)) {
        return null;
    }

    const host = new URL(input).hostname.replace(/^www\./, "");
    const isTwitch = host === "twitch.tv" || host.endsWith(".twitch.tv");
    return isTwitch ? "twitch" : host === "kick.com" ? "kick" : null;
}

/** What an address names. Null: it is of no site that the app knows, or of a page that holds no video. */
export function kindOfUrl(input: string): "clip" | "recording" | "channel" | null {
    if (isYoutubeUrl(input)) {
        const isClip = /^\/(?:clip|shorts)\/./u.test(new URL(input).pathname);
        return isClip ? "clip" : youtubeVideoId(input) ? "recording" : "channel";
    }

    const site = providerOfUrl(input);

    try {
        const kind = site && CLIP_PROVIDERS[site].parseTarget(input).kind;
        return kind === "vod" ? "recording" : kind;
    } catch (error) {
        logger.debug({ error }, "[clips] an address that names nothing");
        return null;
    }
}

/** The folder name of a recording below `vods/`. */
export function vodKey(source: VodSource): string {
    return `${source.site}-${source.id}`.toLowerCase();
}

/** The whole recording a URL names. */
export function vodSourceOf(input: string): VodSource {
    const youtube = youtubeVideoId(input);

    if (youtube) {
        return { site: "youtube", id: youtube };
    }

    const provider = providerOfUrl(input);
    const target = provider ? CLIP_PROVIDERS[provider].parseTarget(input) : null;

    if (!provider || target?.kind !== "vod") {
        throw new Error(`"${input}" is not the URL of a Twitch or Kick VOD or a YouTube video`);
    }

    return { site: provider, id: target.id };
}
