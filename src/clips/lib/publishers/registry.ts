import type { ClipChannel } from "../channels";
import { createInstagram } from "./instagram";
import { createManual } from "./manual";
import { createTikTok } from "./tiktok";
import type { Platform, Publisher } from "./types";
import { createX } from "./x";
import { createYouTube } from "./youtube";

/** Every way to post. The order is the order in which a person sees them; the one without an account comes last. */
export const PUBLISHERS: readonly Publisher[] = [
    createTikTok(),
    createInstagram(),
    createYouTube(),
    createX(),
    createManual(),
];

export function publisherById(publishers: readonly Publisher[], id: string): Publisher {
    const found = publishers.find((item) => item.id === id);

    if (!found) {
        throw new Error(`No publisher ${id}. Publishers: ${publishers.map((item) => item.id).join(", ")}`);
    }

    return found;
}

/** The asked one, else the one that the channel's account is connected with, else the one that needs no account. */
export function publisherFor(
    publishers: readonly Publisher[],
    { channel, platform, publisher }: { channel: ClipChannel; platform: Platform; publisher?: string }
): Publisher {
    const connected = channel.accounts.find((account) => account.platform === platform)?.connection?.publisher;
    const wanted = publisher ?? connected;
    const found = wanted
        ? publisherById(publishers, wanted)
        : publishers.find((item) => item.connectMethods.length === 0 && item.platforms.includes(platform));

    if (!found?.platforms.includes(platform)) {
        throw new Error(`${found?.title ?? "No publisher"} does not post to ${platform}`);
    }

    return found;
}
