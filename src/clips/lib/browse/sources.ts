import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { Clip, ClipPage, ClipPageSort, ClipRange, Vod } from "@app/video/clips/types";
import { logger } from "@genesiscz/utils/logger";
import { clipRows } from "../clip";
import { clipIdFrom } from "../cut";
import { plainError } from "../plain-error";
import { knownVods } from "../streamer-pages";
import type { BrowseClip, BrowseHead, BrowseSite, BrowseStream } from "./types";

/** A list that he looks at again within this time is not asked of the site again. */
export const KEPT_MS = 5 * 60_000;
/** How many clips of the lists are remembered, so that one can be played or taken without asking the site for it again. */
const MOST_REMEMBERED = 2_000;

/** What a site failed with, as a person reads it. */
export class BrowseError extends Error {}

const NO_CHANNEL = /no (?:such )?channel|\b404\b/iu;

export function siteSay({ error, site, channel }: { error: unknown; site: BrowseSite; channel: string }): string {
    const { label } = CLIP_PROVIDERS[site];
    const words = error instanceof Error ? error.message : String(error);

    if (NO_CHANNEL.test(words)) {
        return `${label} has no channel "${channel}".`;
    }

    return plainError(error, `${label} could not be asked. Try again.`).say;
}

/** Answers of the last five minutes. A failure is not kept: the next look asks again. */
export class Kept<T> {
    private readonly rows = new Map<string, { at: number; value: Promise<T> }>();

    constructor(private readonly now: () => number) {}

    get(key: string, read: () => Promise<T>): Promise<T> {
        const old = this.rows.get(key);

        if (old && this.now() - old.at < KEPT_MS) {
            return old.value;
        }

        const value = read();
        this.forgetOld();
        // Anew at the end, so the rows stand in the order of their age.
        this.rows.delete(key);
        this.rows.set(key, { at: this.now(), value });
        value.catch(() => {
            if (this.rows.get(key)?.value === value) {
                this.rows.delete(key);
            }
        });
        return value;
    }

    /** What is too old to be answered with takes no memory either, also when nobody asks for it again. */
    private forgetOld(): void {
        for (const [key, row] of this.rows) {
            if (this.now() - row.at < KEPT_MS) {
                break;
            }

            this.rows.delete(key);
        }
    }

    get size(): number {
        return this.rows.size;
    }
}

/** One for each service process: the lists of five minutes, and the clips that were shown in them. */
export class BrowseSources {
    private readonly heads: Kept<BrowseHead>;
    private readonly pages: Kept<ClipPage>;
    private readonly urls: Kept<string>;
    private readonly vods: Kept<Vod[]>;
    private readonly closed: Kept<string | null>;
    private readonly shown = new Map<string, Clip>();

    constructor(
        readonly providers = CLIP_PROVIDERS,
        now: () => number = Date.now
    ) {
        this.heads = new Kept(now);
        this.pages = new Kept(now);
        this.urls = new Kept(now);
        this.vods = new Kept(now);
        this.closed = new Kept(now);
    }

    private remember(clips: readonly Clip[]): void {
        for (const clip of clips) {
            const key = `${clip.provider}:${clip.id}`;
            this.shown.delete(key);
            this.shown.set(key, clip);
        }

        for (const key of this.shown.keys()) {
            if (this.shown.size <= MOST_REMEMBERED) {
                break;
            }

            this.shown.delete(key);
        }
    }

    head(site: BrowseSite, channel: string, signal?: AbortSignal): Promise<BrowseHead> {
        return this.heads.get(`${site} ${channel.toLowerCase()}`, async () => {
            const { provider, ...head } = await this.providers[site].channelHead(channel, signal);
            return { site: provider, ...head };
        });
    }

    /** A name asks every site at once; a site that fails says why, and the others still answer. */
    async find(
        name: string,
        signal?: AbortSignal
    ): Promise<{ found: BrowseHead[]; missing: Array<{ site: BrowseSite; why: string }> }> {
        const sites = Object.values(this.providers).map((provider) => provider.id);
        const asked = await Promise.all(
            sites.map(async (site) => {
                try {
                    return { head: await this.head(site, name, signal) };
                } catch (error) {
                    signal?.throwIfAborted();
                    logger.debug({ error, site, name }, "[clips] browse: a name was not found");
                    return { site, why: siteSay({ error, site, channel: name }) };
                }
            })
        );
        return {
            found: asked.flatMap((row) => (row.head ? [row.head] : [])),
            missing: asked.flatMap((row) => (row.head ? [] : [{ site: row.site, why: row.why }])),
        };
    }

    /** One page of clips: one request to the site, or the answer of the last five minutes. */
    async clips({
        site,
        channel,
        range,
        sort,
        cursor,
        signal,
    }: {
        site: BrowseSite;
        channel: string;
        range: ClipRange;
        sort: ClipPageSort;
        cursor: string | null;
        signal?: AbortSignal;
    }): Promise<{ clips: BrowseClip[]; next: string | null; partial: number | null }> {
        const provider = this.providers[site];
        const key = `${site} ${channel.toLowerCase()} ${range} ${sort} ${cursor ?? ""}`;
        const page = await this.pages.get(key, () =>
            provider.clipPage({ channel, range, sort, cursor, signal }).catch((error: unknown) => {
                throw new BrowseError(siteSay({ error, site, channel }), { cause: error });
            })
        );
        this.remember(page.clips);
        const here = clipsHere();
        return {
            next: page.next,
            partial: page.partial,
            clips: page.clips.map((clip) => ({
                site,
                id: clip.id,
                url: clip.pageUrl,
                title: clip.title,
                thumbnail: clip.thumbnailUrl,
                durationSec: clip.durationSec,
                views: clip.views,
                createdAt: clip.createdAt,
                creator: clip.creator,
                category: clip.category,
                mature: clip.mature,
                play: provider.playsAsListed ? clip.mediaUrl : null,
                clipId: here.get(clip.pageUrl) ?? here.ids.get(clipIdFrom(`${site}-${clip.id}`)) ?? null,
            })),
        };
    }

    /** The movie of one clip that the pointer rests on. */
    async play(site: BrowseSite, id: string, signal?: AbortSignal): Promise<string> {
        // The site is asked about the clip only when no address of it is kept.
        return this.urls.get(`${site} ${id}`, async () => {
            const clip = this.shown.get(`${site}:${id}`) ?? (await this.providers[site].fetchClip(id, signal));
            return (await this.providers[site].clipMedia({ clip, signal })).url;
        });
    }

    /** The streams of a channel, newest first. Whether a site keeps one closed is asked for one at a time (`locked`). */
    async streams(site: BrowseSite, channel: string, signal?: AbortSignal): Promise<BrowseStream[]> {
        const provider = this.providers[site];
        const vods = await this.vods.get(`${site} ${channel.toLowerCase()}`, () =>
            provider.listVods(channel, signal).catch((error: unknown) => {
                throw new BrowseError(siteSay({ error, site, channel }), { cause: error });
            })
        );
        const here = new Set(knownVods().map(({ id }) => id));
        // Kick says in its list who may watch, and its refusal asks nothing. Twitch says it only for one stream at a time.
        const known = await Promise.all(
            vods.map(async (vod) => (vod.access === "unknown" ? null : await provider.refusal(vod, signal)))
        );
        return vods.map((vod, at) => ({
            site,
            id: vod.id,
            url: vod.pageUrl ?? "",
            title: vod.title,
            startedAt: vod.startedAt,
            durationSec: vod.durationSec,
            live: vod.live,
            locked: known[at],
            expiresAt: vod.expiresAt ?? null,
            here: here.has(`${site}-${vod.id}`.toLowerCase()),
        }));
    }

    /** Whether one stream is closed: asked of the site when he chooses it. */
    async locked(site: BrowseSite, id: string, signal?: AbortSignal): Promise<string | null> {
        const provider = this.providers[site];
        return this.closed.get(`${site} ${id}`, async () => {
            const vod = await provider.fetchVod(id, signal);
            return provider.refusal(vod, signal);
        });
    }
}

/** The clips of this Mac by the address they came from, and by their folder name. */
function clipsHere(): { get(url: string): string | undefined; ids: Map<string, string> } {
    const byUrl = new Map<string, string>();
    const ids = new Map<string, string>();

    for (const row of clipRows()) {
        if (!row.ok) {
            continue;
        }

        ids.set(row.value.id, row.value.id);

        if (row.value.source.url) {
            byUrl.set(row.value.source.url, row.value.id);
        }
    }

    return { get: (url) => byUrl.get(url), ids };
}
