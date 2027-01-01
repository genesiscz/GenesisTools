import { fetchWithCheckedRedirects, readResponseTextBounded } from "@genesiscz/utils/http/checked-response";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { chooseQuality } from "@genesiscz/utils/video/choose-quality";
import { z } from "zod";
import { requireProviderMediaUrl, validateProviderPlaylist } from "../clips/files";
import type { FetchedText } from "../clips/hls";
import {
    type ChannelHead,
    CLIP_RANGES,
    type Clip,
    type ClipMedia,
    type ClipPage,
    type ClipPageOptions,
    type ClipRange,
    type ClipTarget,
    type Vod,
} from "../clips/types";

const GQL_URL = "https://gql.twitch.tv/gql";
const USHER_URL = "https://usher.ttvnw.net/vod";
/** The client id twitch.tv itself sends; GQL answers it without a login for public data. */
const WEB_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
/**
 * For lists: GQL refuses page 2 to the web client id without a browser's integrity token ("failed integrity check"). It
 * pages for this id, the one TwitchDownloader sends (measured 2026-12-27: 760 clips and chat replay, no login).
 */
export const PAGING_CLIENT_ID = "kd1unb4b3q4t58fwlpcbzcbnm76a8fp";
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
/** A page of a list that a person scrolls. */
const WALL_PAGE_SIZE = 40;
/** A newest order reads at most so many pages of the most watched clips. */
const NEWEST_PAGES = 3;
const PLAYER_PARAMS = '{platform: "web", playerBackend: "mediaplayer", playerType: "site"}';

/**
 * `view` and `trending` are Twitch's own orders. Twitch's API refuses a date order, so `date` reads the whole range
 * by views and sorts it by creation here; a large range costs as many pages as it has clips.
 */
export const TWITCH_CLIP_SORTS = ["view", "trending", "date"] as const;
export type TwitchClipSort = (typeof TWITCH_CLIP_SORTS)[number];

const SORT_CRITERIA: Record<TwitchClipSort, string> = { view: "VIEWS_DESC", trending: "TRENDING", date: "VIEWS_DESC" };
const RANGE_PERIOD: Record<ClipRange, string> = {
    day: "LAST_DAY",
    week: "LAST_WEEK",
    month: "LAST_MONTH",
    all: "ALL_TIME",
};
/** The `range` value of a twitch.tv clips page URL. */
const PAGE_RANGE: Record<string, ClipRange> = { "24hr": "day", "7d": "week", "30d": "month", all: "all" };

const LOGIN = /^[a-z0-9_]{1,25}$/i;
/** A clip slug: CamelCase words, today with a `-` and a 16 character suffix; older ones are longer than any login. */
const CLIP_SLUG = /^[A-Za-z0-9]+(-[A-Za-z0-9_-]+)?$/;
const VOD_ID = /^\d{5,}$/;
const RESERVED_PATHS = new Set(["directory", "videos", "search", "settings", "downloads", "p", "jobs", "turbo"]);

const clipFields = `id slug title url viewCount durationSeconds createdAt thumbnailURL videoOffsetSeconds
    curator { login displayName } game { name } broadcaster { login displayName } video { id }
    videoQualities { quality frameRate sourceURL }`;
const vodFields = "id title createdAt lengthSeconds status owner { login displayName profileImageURL(width: 150) }";

const clipSchema = z.object({
    id: z.string(),
    slug: z.string(),
    title: z.string(),
    url: z.string(),
    viewCount: z.number(),
    durationSeconds: z.number(),
    createdAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString()),
    thumbnailURL: z.string().nullish(),
    videoOffsetSeconds: z.number().nullish(),
    curator: z.object({ login: z.string(), displayName: z.string() }).nullish(),
    game: z.object({ name: z.string() }).nullish(),
    broadcaster: z.object({ login: z.string(), displayName: z.string() }).nullish(),
    video: z.object({ id: z.string() }).nullish(),
    videoQualities: z
        .array(z.object({ quality: z.string(), frameRate: z.number().nullish(), sourceURL: z.string() }))
        .nullish(),
});

type TwitchQuality = { quality: string; frameRate?: number | null; sourceURL: string };

/** Best first: the highest resolution, then the highest frame rate. */
function byQuality(qualities: TwitchQuality[]): TwitchQuality[] {
    return qualities.toSorted(
        (a, b) => Number(b.quality) - Number(a.quality) || (b.frameRate ?? 0) - (a.frameRate ?? 0)
    );
}

const vodSchema = z.object({
    id: z.string(),
    title: z.string().nullish(),
    createdAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString()),
    lengthSeconds: z.number(),
    /** `RECORDING` while the stream is live. */
    status: z.string().nullish(),
    owner: z.object({ login: z.string(), displayName: z.string(), profileImageURL: z.string().nullish() }).nullish(),
});

const clipPageSchema = z.object({
    user: z
        .object({
            clips: z.object({
                edges: z.array(z.object({ cursor: z.string().nullish(), node: clipSchema })),
                pageInfo: z.object({ hasNextPage: z.boolean() }),
            }),
        })
        .nullish(),
});

const tokenSchema = z.object({ signature: z.string(), value: z.string() });

export class TwitchApiError extends Error {
    constructor(
        message: string,
        readonly status: number | null
    ) {
        super(message);
        this.name = "TwitchApiError";
    }
}

function isRange(value: string | undefined): value is ClipRange {
    return CLIP_RANGES.some((range) => range === value);
}

/**
 * Reads a clip URL (`twitch.tv/<channel>/clip/<slug>`, `clips.twitch.tv/<slug>`), a bare clip slug, a VOD URL
 * (`twitch.tv/videos/<id>`) or its bare id, a clips page (`twitch.tv/<channel>/clips?range=7d`), a channel page or a
 * bare login.
 */
export function parseTwitchTarget(input: string): ClipTarget {
    const text = input.trim();

    if (VOD_ID.test(text)) {
        return { kind: "vod", id: text };
    }

    if (LOGIN.test(text)) {
        return { kind: "channel", channel: text.toLowerCase() };
    }

    if (CLIP_SLUG.test(text)) {
        return { kind: "clip", id: text };
    }

    let url: URL;

    try {
        url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch (error) {
        logger.debug({ error, input }, "Twitch target is not a URL");
        throw new Error(`"${input}" is not a Twitch clip, VOD, channel or clips page URL`);
    }

    if (!/(^|\.)twitch\.tv$/i.test(url.hostname)) {
        throw new Error(`"${input}" is not a twitch.tv URL`);
    }

    const parts = url.pathname.split("/").filter(Boolean);
    const [first, second, third] = parts;

    if (/^clips\.twitch\.tv$/i.test(url.hostname) && parts.length === 1 && first && CLIP_SLUG.test(first)) {
        return { kind: "clip", id: first };
    }

    if (parts.length === 2 && first === "videos" && second && VOD_ID.test(second)) {
        return { kind: "vod", id: second };
    }

    if (!first || RESERVED_PATHS.has(first.toLowerCase()) || !LOGIN.test(first)) {
        throw new Error(`"${input}" names no Twitch channel`);
    }

    if (second === "clip") {
        if (parts.length !== 3 || !third || !CLIP_SLUG.test(third)) {
            throw new Error(`"${input}" names no Twitch clip`);
        }

        return { kind: "clip", id: third };
    }

    if (
        parts.length > 2 ||
        (second !== undefined && !["clips", "videos"].includes(second)) ||
        /^clips\.twitch\.tv$/i.test(url.hostname)
    ) {
        throw new Error(`"${input}" is not a supported Twitch target URL`);
    }

    const range = PAGE_RANGE[url.searchParams.get("range") ?? ""];
    return { kind: "channel", channel: first.toLowerCase(), ...(isRange(range) ? { range } : {}) };
}

export async function gql<T>({
    query,
    pick,
    clientId = WEB_CLIENT_ID,
    signal,
}: {
    query: string;
    /** `PAGING_CLIENT_ID` for a query with a cursor. */
    clientId?: string;
    /** Takes the wanted part out of `data`. */
    pick: z.ZodType<T>;
    signal?: AbortSignal;
}): Promise<T> {
    logger.debug({ query: query.slice(0, 200) }, "Twitch GQL request");
    const response = await fetch(GQL_URL, {
        method: "POST",
        redirect: "error",
        headers: { "client-id": clientId, "content-type": "application/json" },
        body: SafeJSON.stringify({ query }),
        signal: loadSignal(signal, REQUEST_TIMEOUT_MS),
    });
    const text = await readResponseTextBounded({
        response,
        maxBytes: response.ok ? 8 * 1024 * 1024 : 512,
        truncate: !response.ok,
    });

    if (!response.ok) {
        logger.warn({ status: response.status, body: text.slice(0, 500) }, "Twitch GQL request failed");
        throw new TwitchApiError(`Twitch answered HTTP ${response.status}`, response.status);
    }

    const body = z
        .object({ data: z.unknown().nullish(), errors: z.array(z.object({ message: z.string() })).nullish() })
        .parse(SafeJSON.parse(text, { strict: true }));

    if (body.errors?.length) {
        logger.warn({ errors: body.errors, query: query.slice(0, 300) }, "Twitch GQL answered errors");
        throw new TwitchApiError(
            `Twitch GQL: ${body.errors.map((error) => error.message).join("; ")}`,
            response.status
        );
    }

    const parsed = pick.safeParse(body.data);

    if (!parsed.success) {
        logger.warn({ issues: parsed.error.issues.slice(0, 5) }, "Twitch GQL answer has an unknown shape");
        throw new TwitchApiError(`Twitch's GQL answer changed shape: ${parsed.error.issues[0]?.message}`, 200);
    }

    return parsed.data;
}

export function literal(value: string): string {
    return SafeJSON.stringify(value);
}

function toClip(raw: z.infer<typeof clipSchema>): Clip {
    // Only `twitch.tv/<login>/clip/<slug>` names the channel; `clips.twitch.tv/<slug>` names the clip alone.
    const login = raw.broadcaster?.login ?? raw.url.match(/\/\/(?:www\.)?twitch\.tv\/([^/?#]+)\/clip\//i)?.[1] ?? "";
    return {
        provider: "twitch",
        id: raw.slug,
        title: raw.title,
        pageUrl: raw.url,
        // The best MP4 without a token: a stable name for the file; it plays only once signed (`twitchClipMedia`).
        mediaUrl: byQuality(raw.videoQualities ?? [])[0]?.sourceURL ?? null,
        thumbnailUrl: raw.thumbnailURL ?? null,
        durationSec: raw.durationSeconds,
        views: raw.viewCount,
        likes: 0,
        createdAt: raw.createdAt,
        channel: login,
        channelName: raw.broadcaster?.displayName ?? login,
        creator: raw.curator?.displayName ?? null,
        category: raw.game?.name ?? null,
        mature: false,
        streamId: raw.video?.id ?? null,
        // Twitch's videoOffsetSeconds is where the clip ENDS in its recording (heard on 12 of 12 clips, 2026-12-28).
        vodOffsetSec:
            raw.videoOffsetSeconds === null || raw.videoOffsetSeconds === undefined
                ? null
                : Math.max(0, raw.videoOffsetSeconds - raw.durationSeconds),
    };
}

function toVod(raw: z.infer<typeof vodSchema>, channel: string): Vod {
    return {
        provider: "twitch",
        id: raw.id,
        streamId: raw.id,
        title: raw.title ?? "",
        channel: raw.owner?.login ?? channel,
        startedAt: raw.createdAt,
        durationSec: raw.lengthSeconds,
        live: raw.status === "RECORDING",
        // Twitch's VOD record says nothing about who may watch; its CDN refuses a subscriber-only VOD at the cut.
        access: "unknown",
        pageUrl: `https://www.twitch.tv/videos/${raw.id}`,
        channelPicture: raw.owner?.profileImageURL ?? null,
    };
}

/** One page of the channel's clips as Twitch orders them, with the cursor of the next. One request. */
async function twitchClipEdges({
    channel,
    sort,
    range,
    cursor,
    size,
    signal,
}: {
    channel: string;
    sort: TwitchClipSort;
    range: ClipRange;
    cursor: string | null;
    size: number;
    signal?: AbortSignal;
}): Promise<{ clips: Clip[]; hasNextPage: boolean; cursor: string | null }> {
    const after: string = cursor ? `, after: ${literal(cursor)}` : "";
    const page: z.infer<typeof clipPageSchema> = await gql({
        query: `query { user(login: ${literal(channel)}) { clips(first: ${size}${after}, criteria: { period: ${RANGE_PERIOD[range]}, sort: ${SORT_CRITERIA[sort]} }) { edges { cursor node { ${clipFields} } } pageInfo { hasNextPage } } } }`,
        pick: clipPageSchema,
        clientId: PAGING_CLIENT_ID,
        signal,
    });

    if (!page.user) {
        throw new TwitchApiError(`Twitch has no channel "${channel}"`, 404);
    }

    const { edges, pageInfo } = page.user.clips;
    return {
        clips: edges.map(({ node }) => toClip(node)),
        hasNextPage: pageInfo.hasNextPage,
        cursor: edges.at(-1)?.cursor ?? null,
    };
}

/**
 * One page for a list that a person scrolls. Twitch has no order by time, so a newest order reads the most watched pages
 * of the range, at most `NEWEST_PAGES`, and says how many clips that covers when there are more.
 */
export async function twitchClipPage({ channel, sort, range, cursor, signal }: ClipPageOptions): Promise<ClipPage> {
    if (sort === "views") {
        const page = await twitchClipEdges({ channel, sort: "view", range, cursor, size: WALL_PAGE_SIZE, signal });

        if (page.hasNextPage && (!page.cursor || page.cursor === cursor)) {
            throw new TwitchApiError(`Twitch says more clips of ${channel} follow, but names no new cursor`, null);
        }

        return { clips: page.clips, next: page.hasNextPage ? page.cursor : null, partial: null };
    }

    const clips = new Map<string, Clip>();
    let at: string | null = null;
    const seen = new Set<string>();
    let more = true;

    for (let read = 0; read < NEWEST_PAGES && more; read++) {
        const page: { clips: Clip[]; hasNextPage: boolean; cursor: string | null } = await twitchClipEdges({
            channel,
            sort: "view",
            range,
            cursor: at,
            size: PAGE_SIZE,
            signal,
        });

        for (const clip of page.clips) {
            clips.set(clip.id, clip);
        }

        more = page.hasNextPage;

        // A cursor that leads nowhere new ends the reading, and `more` stays: the list is cut.
        if (!page.cursor || seen.has(page.cursor)) {
            break;
        }

        seen.add(page.cursor);
        at = page.cursor;
    }

    const newest = [...clips.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { clips: newest, next: null, partial: more ? newest.length : null };
}

/** The head of a channel for a search by name. */
export async function twitchChannelHead(channel: string, signal?: AbortSignal): Promise<ChannelHead> {
    const { user } = await gql({
        query: `query { user(login: ${literal(channel)}) { login displayName profileImageURL(width: 150) followers { totalCount } stream { id } } }`,
        pick: z.object({
            user: z
                .object({
                    login: z.string(),
                    displayName: z.string(),
                    profileImageURL: z.string().nullish(),
                    followers: z.object({ totalCount: z.number() }).nullish(),
                    stream: z.object({ id: z.string() }).nullish(),
                })
                .nullish(),
        }),
        signal,
    });

    if (!user) {
        throw new TwitchApiError(`Twitch has no channel "${channel}"`, 404);
    }

    return {
        provider: "twitch",
        channel: user.login,
        name: user.displayName,
        picture: user.profileImageURL ?? null,
        followers: user.followers?.totalCount ?? null,
        live: Boolean(user.stream),
        url: `https://www.twitch.tv/${user.login}`,
    };
}

/**
 * The channel's clips, page after page, until `limit` clips or the last page. `since` keeps only clips made at or
 * after it. With `date`, every page of the range is read first, because Twitch orders only by views.
 */
export async function listTwitchClips({
    channel,
    sort,
    range,
    limit,
    since,
    signal,
}: {
    channel: string;
    sort: TwitchClipSort;
    range: ClipRange;
    /** 0 takes every clip. */
    limit: number;
    since?: Date;
    signal?: AbortSignal;
}): Promise<Clip[]> {
    let clips: Clip[] = [];
    const max = limit === 0 || sort === "date" ? Number.POSITIVE_INFINITY : limit;
    const newestFirst = (a: Clip, b: Clip) => b.createdAt.localeCompare(a.createdAt);
    let cursor: string | null = null;
    let pages = 0;
    const seen = new Set<string>();
    const listed = new Set<string>();

    while (clips.length < max) {
        const page: Awaited<ReturnType<typeof twitchClipEdges>> = await twitchClipEdges({
            channel,
            sort,
            range,
            cursor,
            size: PAGE_SIZE,
            signal,
        });
        pages++;

        // Views change while the pages are read, so a clip can move onto the next page and come twice.
        for (const clip of page.clips) {
            if (!listed.has(clip.id) && (!since || Date.parse(clip.createdAt) >= since.getTime())) {
                listed.add(clip.id);
                clips.push(clip);
            }
        }

        // A date order reads every page, but keeps only the newest `limit` clips seen so far.
        if (sort === "date" && limit > 0 && clips.length > limit) {
            clips = clips.sort(newestFirst).slice(0, limit);
        }

        const nextCursor: string | null = page.cursor;

        if (clips.length >= max || !page.hasNextPage) {
            break;
        }

        if (!nextCursor) {
            throw new TwitchApiError(
                `Twitch says more clip pages of ${channel} follow page ${pages}, but names no cursor to reach them; stopped with ${clips.length} clips`,
                null
            );
        }

        if (nextCursor === cursor || seen.has(nextCursor)) {
            throw new TwitchApiError(
                `Twitch's clip pages of ${channel} loop: page ${pages + 1} would repeat an earlier one; stopped with ${clips.length} clips`,
                null
            );
        }

        if (cursor) {
            seen.add(cursor);
        }

        cursor = nextCursor;
    }

    logger.debug({ channel, sort, range, limit, pages, found: clips.length }, "Twitch clips listed");
    const ordered = sort === "date" ? clips.sort(newestFirst) : clips;
    return limit === 0 ? ordered : ordered.slice(0, limit);
}

export async function fetchTwitchClip(slug: string, signal?: AbortSignal): Promise<Clip> {
    const { clip } = await gql({
        query: `query { clip(slug: ${literal(slug)}) { ${clipFields} } }`,
        pick: z.object({ clip: clipSchema.nullish() }),
        signal,
    });

    if (!clip) {
        throw new TwitchApiError(`Twitch has no clip "${slug}"`, 404);
    }

    return toClip(clip);
}

/** `1080p60` from Twitch's `1080` and 60 fps; 30 fps and below take no suffix. */
function twitchQualityName({ quality, frameRate }: { quality: string; frameRate?: number | null }): string {
    return frameRate && frameRate > 31 ? `${quality}p${Math.round(frameRate)}` : `${quality}p`;
}

/** The clip's MP4 in `quality` (default `best`), signed with a fresh playback token (it expires after about a day). */
export async function twitchClipMedia({
    slug,
    quality,
    signal,
}: {
    slug: string;
    quality?: string;
    signal?: AbortSignal;
}): Promise<ClipMedia> {
    const { clip } = await gql({
        query: `query { clip(slug: ${literal(slug)}) { playbackAccessToken(params: ${PLAYER_PARAMS}) { signature value } videoQualities { quality frameRate sourceURL } } }`,
        pick: z.object({
            clip: z
                .object({
                    playbackAccessToken: tokenSchema,
                    videoQualities: z.array(
                        z.object({ quality: z.string(), frameRate: z.number().nullish(), sourceURL: z.string() })
                    ),
                })
                .nullish(),
        }),
        signal,
    });
    const offered = byQuality(clip?.videoQualities ?? []);

    if (!clip || offered.length === 0) {
        throw new TwitchApiError(`Twitch serves no video for clip "${slug}"`, 404);
    }

    const chosen = chooseQuality({
        options: offered,
        quality,
        names: (option) => [twitchQualityName(option)],
        height: (option) => Number(option.quality),
    });
    const { signature, value } = clip.playbackAccessToken;
    return {
        url: `${chosen.sourceURL}?sig=${signature}&token=${encodeURIComponent(value)}`,
        quality: twitchQualityName(chosen),
        best: chosen === offered[0],
    };
}

/** The channel's past broadcasts, newest first. */
export async function listTwitchVods(channel: string, signal?: AbortSignal): Promise<Vod[]> {
    const vods: Vod[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
        const after: string = cursor ? `, after: ${literal(cursor)}` : "";
        const page = await gql({
            query: `query { user(login: ${literal(channel)}) { videos(first: ${PAGE_SIZE}${after}, type: ARCHIVE, sort: TIME) { edges { cursor node { ${vodFields} } } pageInfo { hasNextPage } } } }`,
            pick: z.object({
                user: z
                    .object({
                        videos: z.object({
                            edges: z.array(z.object({ cursor: z.string().nullish(), node: vodSchema })),
                            pageInfo: z.object({ hasNextPage: z.boolean() }),
                        }),
                    })
                    .nullish(),
            }),
            clientId: PAGING_CLIENT_ID,
            signal,
        });
        if (!page.user) {
            throw new TwitchApiError(`Twitch has no channel "${channel}"`, 404);
        }

        const { edges, pageInfo } = page.user.videos;
        vods.push(...edges.map((edge) => toVod(edge.node, channel)));
        if (!pageInfo.hasNextPage) {
            return vods;
        }

        const next = edges.at(-1)?.cursor;
        if (!next || seen.has(next)) {
            throw new TwitchApiError("Twitch's VOD pages repeat a cursor or omit the next cursor", null);
        }

        seen.add(next);
        cursor = next;
    }
}

export async function fetchTwitchVod(id: string, signal?: AbortSignal): Promise<Vod> {
    const { video } = await gql({
        query: `query { video(id: ${literal(id)}) { ${vodFields} } }`,
        pick: z.object({ video: vodSchema.nullish() }),
        signal,
    });

    if (!video) {
        throw new TwitchApiError(`Twitch has no VOD ${id}`, 404);
    }

    return toVod(video, video.owner?.login ?? "");
}

/** The VOD's master playlist, signed with a fresh playback token. Twitch's CDN refuses a subscriber-only VOD. */
export async function twitchVodPlaylistUrl(id: string, signal?: AbortSignal): Promise<string> {
    const { videoPlaybackAccessToken: token } = await gql({
        query: `query { videoPlaybackAccessToken(id: ${literal(id)}, params: ${PLAYER_PARAMS}) { signature value } }`,
        pick: z.object({ videoPlaybackAccessToken: tokenSchema.nullish() }),
        signal,
    });

    if (!token) {
        throw new TwitchApiError(`Twitch gives no playback token for VOD ${id}`, 403);
    }

    const params = new URLSearchParams({
        sig: token.signature,
        token: token.value,
        allow_source: "true",
        player: "twitchweb",
    });
    return `${USHER_URL}/${encodeURIComponent(id)}.m3u8?${params}`;
}

/** A playlist from Twitch's CDN, with the URL it came from; HTTP 403 there means a subscriber-only VOD. */
export async function fetchTwitchText(url: string, signal?: AbortSignal): Promise<FetchedText> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const fetched = await fetchWithCheckedRedirects({
        url,
        init: { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
        validate: (value) => {
            requireProviderMediaUrl(value, "twitch");
        },
    });
    const { response } = fetched;
    const text = await readResponseTextBounded({
        response,
        maxBytes: response.ok ? 8 * 1024 * 1024 : 512,
        truncate: !response.ok,
    });

    if (response.status === 403) {
        throw new TwitchApiError("Twitch refuses this VOD without a login (subscriber-only)", 403);
    }

    if (!response.ok) {
        logger.warn({ url: url.split("?")[0], status: response.status }, "Twitch CDN request failed");
        throw new TwitchApiError(`Twitch's CDN answered HTTP ${response.status}`, response.status);
    }

    validateProviderPlaylist(text, fetched.url, "twitch");
    return { text, url: fetched.url };
}
