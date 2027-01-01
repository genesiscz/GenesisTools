import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { ChatLineFact } from "./chat-lines";
import type { FactOf } from "./facts";
import { clipsDir } from "./paths";

const { log } = logger.scoped("clips-emotes");
/** Fewer people than this writing one emote is nobody's joke. */
const MIN_PEOPLE = 4;
const WINDOW_SEC = 5;

/** Where a site serves an emote's picture to anybody. */
const PICTURE: Record<string, (id: string) => string> = {
    twitch: (id) => `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/3.0`,
    kick: (id) => `https://files.kick.com/emotes/${encodeURIComponent(id)}/fullsize`,
};

const EXTENSION: Record<string, string> = {
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/jpeg": "jpg",
};

export interface EmotePeak {
    id: string;
    name: string;
    atSec: number;
    people: number;
    uses: number;
}

/** The emote that most different people wrote within a few seconds, and when that stretch starts. */
export function emotePeak(lines: readonly ChatLineFact[]): EmotePeak | null {
    let best: EmotePeak | null = null;

    for (const [index, first] of lines.entries()) {
        const window: ChatLineFact[] = [];

        for (let i = index; i < lines.length && lines[i].atSec < first.atSec + WINDOW_SEC; i++) {
            window.push(lines[i]);
        }

        for (const { id, name } of first.emotes) {
            // ":D" and "<3" are letters that the site draws; they are no streamer's joke.
            if (!/^\p{L}{2}/u.test(name)) {
                continue;
            }

            const with_ = window.filter((line) => line.emotes.some((emote) => emote.id === id));
            const people = new Set(with_.map((line) => line.by)).size;

            if (people >= MIN_PEOPLE && people > (best?.people ?? 0)) {
                const uses = with_.flatMap((line) => line.emotes.filter((emote) => emote.id === id)).length;
                best = { id, name, atSec: first.atSec, people, uses };
            }
        }
    }

    return best;
}

const safeId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "");

/** The picture of an emote when it was loaded before. */
export function savedEmote(site: string, id: string): string | null {
    const paths = Object.values(EXTENSION).map((extension) => clipsDir("emotes", site, `${safeId(id)}.${extension}`));
    return paths.find((path) => existsSync(path)) ?? null;
}

/** The picture of an emote, loaded once from the site and kept under the tool's folder. */
export async function emotePicture({
    site,
    id,
    signal,
    fetcher = fetch,
}: {
    site: string;
    id: string;
    signal?: AbortSignal;
    fetcher?: typeof fetch;
}): Promise<string | null> {
    const address = PICTURE[site];
    const safe = safeId(id);

    if (!address || !safe) {
        return null;
    }

    const dir = clipsDir("emotes", site);
    const known = savedEmote(site, id);

    if (known) {
        return known;
    }

    const reply = await fetcher(address(id), { signal });
    const extension = EXTENSION[reply.headers.get("content-type")?.split(";")[0] ?? ""];

    if (!reply.ok || !extension) {
        log.warn({ site, id, status: reply.status }, "no picture for this emote");
        return null;
    }

    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${safe}.${extension}`);
    atomicWriteFileSync(path, new Uint8Array(await reply.arrayBuffer()));
    return path;
}

export async function emoteArtFacts({
    lines,
    site,
    signal,
}: {
    lines: readonly ChatLineFact[];
    site: string;
    signal?: AbortSignal;
}): Promise<FactOf<"emote-art">[]> {
    const peak = emotePeak(lines.filter((line) => line.earlierSec === undefined));

    if (!peak) {
        return [];
    }

    const file = await emotePicture({ site, id: peak.id, signal });
    const { atSec, name, people, uses } = peak;
    return file ? [{ kind: "emote-art", atSec, name, file, people, uses }] : [];
}
