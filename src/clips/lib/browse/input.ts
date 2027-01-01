import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { logger } from "@genesiscz/utils/logger";
import { isYoutubeUrl, kindOfUrl, providerOfUrl, youtubeVideoId } from "../sites";
import type { BrowseSite, TypedItem } from "./types";

export type Typed =
    | { kind: "empty" }
    | { kind: "name"; name: string }
    | { kind: "channel"; site: BrowseSite; channel: string }
    | { kind: "addresses"; items: TypedItem[]; refused: Array<{ line: string; why: string }> };

/** A name of a channel: what Twitch and Kick allow. */
const NAME = /^@?([A-Za-z0-9_-]{2,40})$/u;
const UNKNOWN = "This is no address that the app knows. Give one of Twitch, Kick or YouTube.";

/** "kick.com/alice" is as good as the whole address. */
function asUrl(line: string): string | null {
    if (/^https?:\/\//iu.test(line)) {
        return URL.canParse(line) ? line : null;
    }

    return /^[\w.-]+\.[a-z]{2,}\//iu.test(line) && URL.canParse(`https://${line}`) ? `https://${line}` : null;
}

function channelOf(url: string): { site: BrowseSite; channel: string } | null {
    const site = providerOfUrl(url);

    if (!site) {
        return null;
    }

    try {
        const target = CLIP_PROVIDERS[site].parseTarget(url);
        return target.kind === "channel" ? { site, channel: target.channel } : null;
    } catch (error) {
        logger.debug({ error }, "[clips] browse: an address that names no channel");
        return null;
    }
}

function item(line: string): TypedItem | { why: string } {
    const url = asUrl(line);

    if (!url || (!providerOfUrl(url) && !isYoutubeUrl(url))) {
        return { why: UNKNOWN };
    }

    if (isYoutubeUrl(url) && !youtubeVideoId(url) && !/^\/(?:clip|shorts)\/./u.test(new URL(url).pathname)) {
        return { why: "Channels of YouTube are not in Browse yet. Give the address of one video or short." };
    }

    const kind = kindOfUrl(url);

    if (kind === "channel") {
        return { why: "This is a channel. Give it alone in the field to see its clips and streams." };
    }

    return kind ? { kind: kind === "clip" ? "clip" : "stream", url, line } : { why: UNKNOWN };
}

/** Addresses that were pasted into one line are as many lines. */
function partsOf(line: string): string[] {
    const parts = line.split(/[\s,;]+/u).filter(Boolean);
    return parts.length > 1 && parts.every((part) => asUrl(part) !== null) ? parts : [line];
}

/** What the one field of Browse holds: a name, the address of a channel, or addresses, one in a line. */
export function readTyped(input: string): Typed {
    const lines = input
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .flatMap(partsOf);

    if (lines.length === 0) {
        return { kind: "empty" };
    }

    if (lines.length === 1) {
        const name = lines[0].match(NAME)?.[1];

        if (name) {
            return { kind: "name", name: name.toLowerCase() };
        }

        const url = asUrl(lines[0]);
        const channel = url ? channelOf(url) : null;

        if (channel) {
            return { kind: "channel", ...channel };
        }
    }

    const items: TypedItem[] = [];
    const refused: Array<{ line: string; why: string }> = [];

    for (const line of [...new Set(lines)]) {
        const read = item(line);

        if ("why" in read) {
            refused.push({ line, why: read.why });
        } else {
            items.push(read);
        }
    }

    return { kind: "addresses", items, refused };
}
