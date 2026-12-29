import { abortableSleep } from "@genesiscz/utils/async";
import { fetchWithCheckedRedirects, readResponseTextBounded } from "@genesiscz/utils/http/checked-response";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { redactUrlQueries } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { requireProviderMediaUrl, validateProviderPlaylist } from "../clips/files";
import type { FetchedText } from "../clips/hls";
import {
    type ChannelHead,
    CLIP_RANGES,
    type Clip,
    type ClipPage,
    type ClipPageOptions,
    type ClipRange,
    type ClipTarget,
    type Vod,
} from "../clips/types";

export const API_ROOT = "https://kick.com/api/v2";
/**
 * The API kick.com's own pages read clips and VODs from. On 2026-12-27 the v2 clip routes of kick.com knew no clip made
 * after about 2026-12-16 (their list answered empty pages, their detail 404), its VOD detail knew no VOD at all, and its VOD list named dead ids
 * for the older VODs and left out up to half of them. A VOD's one id is its uuid here; v2's stream number is gone.
 */
export const WEB_ROOT = "https://web.kick.com/api/v1";
/** The clip pages of a channel that may be empty in a row before the listing gives up. */
const MAX_EMPTY_PAGES = 50;
/** A wall asks for its next page again, so it does not walk far through empty ones at once. */
const MAX_EMPTY_PAGES_OF_A_WALL = 5;
const REQUEST_TIMEOUT_MS = 20_000;
/**
 * Kick answers HTTP 429 after a few hundred quick requests (measured 2026-11-20: a backfill of 389 clips at 4 at once
 * lost 292 of them). A 429 waits for `Retry-After`, else 2, 4, 8, 16, 30 s, and tries again. The firewall can refuse an
 * address for longer than 31 s (measured 2026-12-27), so the retries together wait about 90 s.
 */
const RATE_LIMIT_RETRIES = 8;
/** The longest wait of the doubling fallback when Kick names no `Retry-After`. */
const RATE_LIMIT_MAX_WAIT_MS = 30_000;
/** A `Retry-After` longer than this is not waited out: the request fails and says when to try again. */
const RETRY_AFTER_MAX_MS = 15 * 60_000;
/** Kick answers a request without a browser user agent with a Cloudflare page more often. */
const BROWSER_USER_AGENT =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export const KICK_CLIP_SORTS = ["date", "view"] as const;
export type KickClipSort = (typeof KICK_CLIP_SORTS)[number];
/** The `sort` words of the web API; it answers HTTP 400 for `view`. */
const WEB_SORT: Record<KickClipSort, string> = { date: "date", view: "views" };

/** A clip id: `clip_` and a 26 character ULID. */
const CLIP_ID = /^clip_[0-9A-HJKMNP-TV-Z]{26}$/i;
const CHANNEL_SLUG = /^[a-z0-9_-]+$/i;
/** A VOD id: the uuid in `kick.com/<channel>/videos/<uuid>`. */
const VOD_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Paths on kick.com that are not a channel. */
const RESERVED_PATHS = new Set(["api", "categories", "browse", "following", "search", "clips", "video"]);
/** No stream runs a week; a larger `vod_starts_at` is no offset. */
const MAX_VOD_OFFSET_SEC = 7 * 86_400;

/**
 * Kick writes a stream's start as `2026-11-19 17:28:55` (UTC) in lists and with `+00:00` in the VOD detail. A time
 * without a zone is UTC; a value that is no date is a schema issue, so the caller's invalid-answer handling reports it.
 */
export const kickTimeSchema = z.string().transform((value, ctx) => {
    const withT = value
        .trim()
        .replace(" ", "T")
        .replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const at = Date.parse(/(Z|[+-]\d{2}:\d{2})$/i.test(withT) ? withT : `${withT}Z`);

    if (Number.isNaN(at)) {
        ctx.addIssue({ code: "custom", message: `"${value}" is not a Kick time`, input: value });
        return z.NEVER;
    }

    return new Date(at).toISOString();
});

const clipSchema = z.object({
    id: z.string(),
    title: z.string(),
    /** An HLS media playlist with byte-range segments. */
    playback_url: z.string(),
    thumbnail_url: z.string().nullish(),
    duration: z.number(),
    views_count: z.number(),
    created_at: kickTimeSchema,
    /** Stream time of the clip's first frame, to the second. */
    started_at: kickTimeSchema.nullish(),
    is_mature: z.boolean().nullish(),
    category: z.object({ name: z.string(), slug: z.string() }).nullish(),
    creator: z.object({ username: z.string(), slug: z.string() }).nullish(),
    channel: z.object({ username: z.string(), slug: z.string() }),
    /** Only the detail names the VOD, and only while Kick still has it. `offset`: whole seconds, rounded down. */
    video: z.object({ id: z.string(), offset: z.number().nullish() }).nullish(),
});

/** The part of the old v2 clip detail that places a clip whose VOD is gone; v2 knows no clip after 2026-12-16. */
const oldClipDetailSchema = z.object({
    clip: z.object({
        livestream_id: z.string().nullish(),
        /** Whole seconds into the VOD, rounded down; 0 until Kick has placed the clip (seen 2026-11-19 on fresh clips). */
        vod_starts_at: z.number().nullish(),
    }),
});

/** A VOD in the channel's list and in its detail; only the detail names the playlist. */
const vodSchema = z.object({
    id: z.string(),
    title: z.string().nullish(),
    start_time: kickTimeSchema,
    /** Seconds; 0 while the stream is live. */
    duration: z.number(),
    is_live: z.boolean(),
    status: z.string().nullish(),
    /** The master playlist; empty in the list, while the stream is live and for a VOD Kick keeps closed. */
    recording_url: z.string().nullish(),
    /** When Kick takes it away, about 30 days after the stream. */
    original_expires_at: z.string().nullish(),
    channel: z.object({ slug: z.string() }),
});

const vodListSchema = z.object({ data: z.array(vodSchema) });
const vodDetailSchema = z.object({ data: vodSchema });
const channelIdSchema = z.object({
    id: z.number(),
    slug: z.string().nullish(),
    followers_count: z.coerce.number().nullish(),
    livestream: z.object({ is_live: z.boolean() }).nullish(),
    chatroom: z.object({ id: z.number() }).nullish(),
    user: z.object({ profile_pic: z.string().nullish(), username: z.string().nullish() }).nullish(),
});
const clipListSchema = z.object({ data: z.object({ clips: z.array(clipSchema), cursor: z.string().nullish() }) });
const clipDetailSchema = z.object({ data: clipSchema });

/** True for a Kick VOD id (the uuid in a VOD URL); Kick's VOD detail route takes nothing else. */
export function isKickVodId(id: string): boolean {
    return VOD_UUID.test(id);
}

/** A Kick VOD and the playlist Kick serves for it without a login (null for subscriber-only and removed VODs). */
export interface KickVodInfo {
    vod: Vod;
    playlistUrl: string | null;
}

export class KickApiError extends Error {
    constructor(
        message: string,
        readonly status: number | null
    ) {
        super(message);
        this.name = "KickApiError";
    }
}

function isSort(value: string | null): value is KickClipSort {
    return KICK_CLIP_SORTS.some((sort) => sort === value);
}

/** The page's `range` query value is one of the shared ranges; the API calls it `time`. */
function isRange(value: string | null): value is ClipRange {
    return CLIP_RANGES.some((range) => range === value);
}

/**
 * Reads a clip URL (`kick.com/<channel>/clips/clip_…`, `kick.com/<channel>?clip=clip_…`), a bare clip id, a channel
 * clips page (`kick.com/<channel>/clips?sort=date&range=day`), a VOD page (`kick.com/<channel>/videos/<uuid>`) or its
 * bare uuid, a channel page or a bare channel slug.
 */
export function parseKickTarget(input: string): ClipTarget {
    const text = input.trim();

    if (CLIP_ID.test(text)) {
        return clipTarget(text);
    }

    if (VOD_UUID.test(text)) {
        return { kind: "vod", id: text.toLowerCase() };
    }

    if (CHANNEL_SLUG.test(text)) {
        return { kind: "channel", channel: text.toLowerCase() };
    }

    let url: URL;

    try {
        url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch (error) {
        logger.debug({ error, input }, "Kick target is not a URL");
        throw new Error(`"${input}" is not a Kick clip, channel or clips page URL`);
    }

    if (!/(^|\.)kick\.com$/i.test(url.hostname)) {
        throw new Error(`"${input}" is not a kick.com URL`);
    }

    const [first, section, id, ...rest] = url.pathname.split("/").filter(Boolean);
    const channel = first?.toLowerCase();

    if (!channel || RESERVED_PATHS.has(channel) || !CHANNEL_SLUG.test(channel)) {
        throw new Error(`"${input}" names no Kick channel`);
    }

    // Only the page shapes Kick has: a channel, its clips or videos tab, one clip, one VOD.
    if ((section && section !== "clips" && section !== "videos") || rest.length > 0) {
        throw new Error(`"${input}" is not a Kick channel, clips page, clip or VOD URL`);
    }

    if (section === "clips" && id) {
        if (!CLIP_ID.test(id)) {
            throw new Error(`"${input}" names no Kick clip (${id} is not a clip id)`);
        }

        return clipTarget(id);
    }

    if (section === "videos" && id) {
        if (!VOD_UUID.test(id)) {
            throw new Error(`"${input}" names no Kick VOD (${id} is not a VOD id)`);
        }

        return { kind: "vod", id: id.toLowerCase() };
    }

    const clipParam = url.searchParams.get("clip");

    if (clipParam !== null) {
        if (!CLIP_ID.test(clipParam)) {
            throw new Error(`"${input}" names no Kick clip (${clipParam} is not a clip id)`);
        }

        return clipTarget(clipParam);
    }

    const sort = url.searchParams.get("sort");
    const range = url.searchParams.get("range");
    return {
        kind: "channel",
        channel,
        ...(isSort(sort) ? { sort } : {}),
        ...(isRange(range) ? { range } : {}),
    };
}

/** Kick's `vod_starts_at` when it is a usable offset: whole seconds, above 0 (0 means not placed yet), under a week. */
export function siteOffset(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_VOD_OFFSET_SEC
        ? value
        : null;
}

function clipTarget(id: string): ClipTarget {
    return { kind: "clip", id: `clip_${id.slice(5).toUpperCase()}` };
}

function toClip(raw: z.infer<typeof clipSchema>, streamId: string | null): Clip {
    return {
        provider: "kick",
        id: raw.id,
        title: raw.title,
        mediaUrl: raw.playback_url,
        thumbnailUrl: raw.thumbnail_url ?? null,
        durationSec: raw.duration,
        views: raw.views_count,
        // The web API counts no likes.
        likes: 0,
        createdAt: raw.created_at,
        channel: raw.channel.slug,
        channelName: raw.channel.username,
        streamId,
        vodOffsetSec: siteOffset(raw.video?.offset),
        creator: raw.creator?.username ?? null,
        category: raw.category?.name ?? null,
        mature: raw.is_mature ?? false,
        pageUrl: `https://kick.com/${raw.channel.slug}/clips/${raw.id}`,
    };
}

/** The wait `Retry-After` asks for (seconds or an HTTP date), as Kick says it; else 2, 4, 8, 16, 30 s by attempt. */
export function retryAfterMs(header: string | null, attempt: number, now = Date.now()): number {
    const seconds = Number(header);

    // 0 and a date already past both allow a retry at once; only a missing or unreadable header falls back.
    if (header?.trim() && Number.isFinite(seconds) && seconds >= 0) {
        return seconds * 1000;
    }

    const at = header ? Date.parse(header) : Number.NaN;

    if (!Number.isNaN(at)) {
        return Math.max(0, at - now);
    }

    return Math.min(RATE_LIMIT_MAX_WAIT_MS, 2000 * 2 ** attempt);
}

/** Until when every request of this run waits after a 429; parallel ones would hit the same limit again. */
let quietUntil = 0;

async function request(
    url: string,
    signal?: AbortSignal
): Promise<{ status: number; ok: boolean; text: string; url: string }> {
    for (let attempt = 0; ; attempt++) {
        while (quietUntil > Date.now()) {
            await abortableSleep(quietUntil - Date.now(), signal);
        }

        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        logger.debug({ url: redactUrlQueries(url), attempt }, "Kick request");
        const fetched = await fetchWithCheckedRedirects({
            url,
            init: {
                headers: { accept: "application/json, */*", "user-agent": BROWSER_USER_AGENT },
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            },
            validate: (value) => {
                requireProviderMediaUrl(value, "kick");
            },
        });
        const { response } = fetched;
        const text = await readResponseTextBounded({
            response,
            maxBytes: response.ok ? 8 * 1024 * 1024 : 512,
            truncate: !response.ok,
        });
        const answer = { status: response.status, ok: response.ok, text, url: fetched.url };

        if (response.status !== 429 || attempt >= RATE_LIMIT_RETRIES) {
            return answer;
        }

        // Kick's firewall says `Retry-After: 0` and refuses a retry at once (measured 2026-12-27), so each wait grows.
        const wait = Math.max(
            retryAfterMs(response.headers.get("retry-after"), attempt),
            Math.min(RATE_LIMIT_MAX_WAIT_MS, 500 * 2 ** attempt)
        );

        if (wait > RETRY_AFTER_MAX_MS) {
            logger.warn(
                { url: redactUrlQueries(url), wait },
                "Kick rate limit asks for a longer wait than this run waits out"
            );
            throw new KickApiError(
                `Kick's rate limit asks to wait ${Math.ceil(wait / 60_000)} min; try again then`,
                429
            );
        }

        logger.debug({ url: redactUrlQueries(url), attempt, wait }, "Kick rate limit; waiting");
        quietUntil = Math.max(quietUntil, Date.now() + wait);
    }
}

/**
 * Kick's firewall lets an address send about 60 requests at once and then one a second, on both of its hosts together
 * (measured 2026-12-27: at 2, 3 and 4 a second, 1.0 to 1.1 a second got through). A long run keeps to that second.
 */
const PACE_MS = 1000;
let nextPacedAt = 0;

/** Waits for the next free place in a long run of requests, shared by all its workers. */
export async function pacedKickRequest(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, nextPacedAt);
    nextPacedAt = at + PACE_MS;

    if (at > now) {
        await abortableSleep(at - now, signal);
    }
}

/** A playlist or another text file from Kick's CDN, sent as the API requests are, with the URL it came from. */
export async function fetchKickText(url: string, signal?: AbortSignal): Promise<FetchedText> {
    const answer = await request(url, signal);

    if (!answer.ok) {
        logger.warn({ url: redactUrlQueries(url), status: answer.status }, "Kick CDN request failed");
        throw new KickApiError(`Kick answered HTTP ${answer.status} for ${redactUrlQueries(url)}`, answer.status);
    }

    validateProviderPlaylist(answer.text, answer.url, "kick");
    return { text: answer.text, url: answer.url };
}

export async function getKickJson<T>({
    url,
    schema,
    signal,
}: {
    url: string;
    schema: z.ZodType<T>;
    signal?: AbortSignal;
}): Promise<T> {
    const { status, ok, text } = await request(url, signal);
    if (status === 404) {
        throw new KickApiError(`Kick has no such channel or clip (${url})`, 404);
    }

    if (!ok) {
        const blocked = /cloudflare|just a moment/i.test(text)
            ? " (Cloudflare refused the request; try again later)"
            : "";
        // A 403 is Kick refusing a subscriber-only VOD, which the caller explains; anything else is worth a warning.
        logger[status === 403 ? "debug" : "warn"]({ url, status, body: text.slice(0, 500) }, "Kick API request failed");
        throw new KickApiError(`Kick answered HTTP ${status}${blocked}`, status);
    }

    let body: unknown;

    try {
        body = SafeJSON.parse(text, { strict: true });
    } catch (error) {
        logger.warn({ url, error, body: text.slice(0, 500) }, "Kick API answered no JSON");
        throw new KickApiError("Kick answered something that is not JSON (a Cloudflare check page?)", status);
    }

    const parsed = schema.safeParse(body);

    if (!parsed.success) {
        logger.warn({ url, issues: parsed.error.issues.slice(0, 5) }, "Kick API answer has an unknown shape");
        throw new KickApiError(`Kick's API answer changed shape: ${parsed.error.issues[0]?.message}`, status);
    }

    return parsed.data;
}

function toVod(raw: z.infer<typeof vodSchema>): KickVodInfo {
    const access = raw.status ?? "public";
    return {
        vod: {
            provider: "kick",
            id: raw.id,
            streamId: raw.id,
            title: raw.title ?? "",
            channel: raw.channel.slug,
            startedAt: raw.start_time,
            durationSec: raw.duration,
            live: raw.is_live,
            access,
            pageUrl: `https://kick.com/${raw.channel.slug}/videos/${raw.id}`,
            expiresAt: raw.original_expires_at ?? null,
        },
        playlistUrl: raw.recording_url && access === "public" ? raw.recording_url : null,
    };
}

const readChannelHead = (channel: string, signal?: AbortSignal) =>
    getKickJson({
        url: `${API_ROOT}/channels/${encodeURIComponent(channel)}`,
        schema: channelIdSchema,
        signal,
    });

/** The web API takes a channel by its number only. */
export async function kickChannelId(channel: string, signal?: AbortSignal): Promise<number> {
    return (await readChannelHead(channel, signal)).id;
}

/** The channel's chat room, which the live chat is read from; its number is not the channel's. */
export async function kickChatroomId(channel: string, signal?: AbortSignal): Promise<number> {
    const { chatroom } = await readChannelHead(channel, signal);

    if (!chatroom) {
        throw new KickApiError(`Kick names no chat room for ${channel}`, null);
    }

    return chatroom.id;
}

const realtimeSchema = z.object({
    data: z.object({
        connections: z.array(z.object({ provider: z.string(), credentials: z.record(z.string(), z.unknown()) })),
    }),
});
/** These two end up in a host name, so nothing but letters, digits, `_` and `-` is taken. */
const pusherSchema = z.object({ app_key: z.string().regex(/^[\w-]+$/), cluster: z.string().regex(/^[\w-]+$/) });

/**
 * The WebSocket of Kick's chat. Kick rotates the key without notice (a fixed one stopped working on 2026-10-17 with
 * Pusher error 4001), so it is asked for before every connection, as kick.com's own page does.
 */
export async function kickPusherUrl(signal?: AbortSignal): Promise<string> {
    const response = await fetch(`${WEB_ROOT}/realtime/connection`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": BROWSER_USER_AGENT },
        body: SafeJSON.stringify({
            client: { id: crypto.randomUUID(), type: "web" },
            capabilities: { accepted_providers: [{ provider: "pusher" }] },
        }),
        signal: loadSignal(signal, REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
        throw new KickApiError(`Kick names no chat server: HTTP ${response.status}`, response.status);
    }

    const text = await readResponseTextBounded({ response, maxBytes: 64 * 1024 });
    const { data } = realtimeSchema.parse(SafeJSON.parse(text, { strict: true }));
    const pusher = data.connections.find((connection) => connection.provider === "pusher");
    const { app_key, cluster } = pusherSchema.parse(pusher?.credentials);
    return `wss://ws-${cluster}.pusher.com/app/${app_key}?protocol=7&client=js&version=8.4.0&flash=false`;
}

/** The channel's recent streams with their VODs, newest first, as the channel's Videos tab lists them. */
export async function listKickVods(channel: string, signal?: AbortSignal): Promise<Vod[]> {
    const { id, user } = await readChannelHead(channel, signal);
    const vods = await vodsOfChannel(id, signal);
    return vods.map((vod) => ({ ...vod, channelPicture: user?.profile_pic ?? null }));
}

async function vodsOfChannel(channelId: number, signal?: AbortSignal): Promise<Vod[]> {
    const { data } = await getKickJson({
        url: `${WEB_ROOT}/channels/${channelId}/videos`,
        schema: vodListSchema,
        signal,
    });
    return data.map((raw) => toVod(raw).vod);
}

/** One VOD by its uuid, with its playlist. */
export async function fetchKickVod(uuid: string, signal?: AbortSignal): Promise<KickVodInfo> {
    try {
        // The route wants a channel id but finds the VOD by its uuid alone, and a VOD URL gives no channel id.
        const { data } = await getKickJson({
            url: `${WEB_ROOT}/channels/0/videos/${encodeURIComponent(uuid)}`,
            schema: vodDetailSchema,
            signal,
        });
        return toVod(data);
    } catch (error) {
        if (error instanceof KickApiError && error.status === 403) {
            throw new KickApiError(
                `Kick VOD ${uuid} is for subscribers only; Kick gives its playlist only to a logged-in subscriber`,
                403
            );
        }

        if (error instanceof KickApiError && error.status === 404) {
            throw new KickApiError(
                `Kick has no VOD ${uuid}: it expired or was removed, or the URL is from before December 2026, when Kick gave its VODs new ids; the channel's VOD list has the current URLs`,
                404
            );
        }

        throw error;
    }
}

export async function fetchKickClip(id: string, signal?: AbortSignal): Promise<Clip> {
    const { data } = await getKickJson({
        url: `${WEB_ROOT}/clips/${encodeURIComponent(id)}`,
        schema: clipDetailSchema,
        signal,
    });

    if (data.video) {
        return toClip(data, data.video.id);
    }

    // The VOD is gone, so no VOD id groups the clip with others; the old stream number still does.
    try {
        const { clip: old } = await getKickJson({
            url: `${API_ROOT}/clips/${encodeURIComponent(id)}`,
            schema: oldClipDetailSchema,
            signal,
        });
        return { ...toClip(data, old.livestream_id ?? null), vodOffsetSec: siteOffset(old.vod_starts_at) };
    } catch (error) {
        if (signal?.aborted) {
            throw error;
        }

        // The clip itself was answered; only the number that groups it with others is missing.
        if (error instanceof KickApiError && error.status === 404) {
            logger.debug({ id }, "Kick names no VOD and no stream for this clip");
        } else {
            logger.warn({ error, id }, "Kick did not say which stream this clip is from");
        }

        return toClip(data, null);
    }
}

/** The VOD that was recording at `at`; a live stream has no end yet. */
function vodAt(vods: Vod[], at: string): Vod | undefined {
    const time = Date.parse(at);
    return vods.find((vod) => {
        const start = Date.parse(vod.startedAt);
        return time >= start && (vod.live || time <= start + vod.durationSec * 1000);
    });
}

/**
 * One page for a list that a person scrolls. The cursor carries the channel's number, so only the first page asks for it.
 * Kick orders by time itself, and a page can be empty while more follow.
 */
export async function kickClipPage({ channel, sort, range, cursor, signal }: ClipPageOptions): Promise<ClipPage> {
    const at = cursor?.match(/^(\d+):([\s\S]*)$/);
    const channelId = at ? Number(at[1]) : await kickChannelId(channel, signal);
    const kind: KickClipSort = sort === "newest" ? "date" : "view";
    let next = at?.[2] ?? "";

    for (let empty = 0; empty < MAX_EMPTY_PAGES_OF_A_WALL; empty++) {
        const page = await kickClipPageRaw({ channelId, sort: kind, range, cursor: next, signal });
        const after = page.cursor && page.cursor !== next ? `${channelId}:${page.cursor}` : null;

        if (page.clips.length > 0 || !after) {
            // A cursor that repeats leads nowhere, although Kick says more follow: the list is cut.
            const stuck = Boolean(page.cursor) && !after;
            return {
                clips: page.clips.map((raw) => toClip(raw, null)),
                next: after,
                partial: stuck ? page.clips.length : null,
            };
        }

        next = page.cursor ?? "";
    }

    return { clips: [], next: `${channelId}:${next}`, partial: null };
}

async function kickClipPageRaw({
    channelId,
    sort,
    range,
    cursor,
    signal,
}: {
    channelId: number;
    sort: KickClipSort;
    range: ClipRange;
    cursor: string;
    signal?: AbortSignal;
}): Promise<z.infer<typeof clipListSchema>["data"]> {
    const params = new URLSearchParams({ sort: WEB_SORT[sort], time: range, cursor });
    const { data } = await getKickJson({
        url: `${WEB_ROOT}/channels/${channelId}/clips?${params}`,
        schema: clipListSchema,
        signal,
    });
    return data;
}

/** The head of a channel for a search by name. */
export async function kickChannelHead(channel: string, signal?: AbortSignal): Promise<ChannelHead> {
    const head = await readChannelHead(channel, signal);
    const slug = head.slug ?? channel.toLowerCase();
    return {
        provider: "kick",
        channel: slug,
        name: head.user?.username ?? slug,
        picture: head.user?.profile_pic ?? null,
        followers: head.followers_count ?? null,
        live: head.livestream?.is_live ?? false,
        url: `https://kick.com/${slug}`,
    };
}

/**
 * The channel's clips, page after page, until `limit` clips or the last page, which is the one without a cursor: a page
 * can be empty and still have pages after it. `since` keeps only clips made at or after it; sorted by date, the pages
 * stop at the first page that reaches back past it. The list names no VOD, so each clip gets the one of the channel's
 * VOD list that was recording at its stream time; null for a clip older than that list.
 */
export async function listKickClips({
    channel,
    sort,
    range,
    limit,
    since,
    signal,
}: {
    channel: string;
    sort: KickClipSort;
    range: ClipRange;
    /** 0 takes every clip. */
    limit: number;
    since?: Date;
    signal?: AbortSignal;
}): Promise<Clip[]> {
    const channelId = await kickChannelId(channel, signal);
    const clips = new Map<string, z.infer<typeof clipSchema>>();
    const max = limit === 0 ? Number.POSITIVE_INFINITY : limit;
    let cursor: string | null = null;
    let pages = 0;
    let emptyInARow = 0;
    const seen = new Set<string>();

    while (clips.size < max) {
        const page: z.infer<typeof clipListSchema>["data"] = await kickClipPageRaw({
            channelId,
            sort,
            range,
            cursor: cursor ?? "",
            signal,
        });
        pages++;
        emptyInARow = page.clips.length === 0 ? emptyInARow + 1 : 0;

        for (const raw of page.clips) {
            if (!since || Date.parse(raw.created_at) >= since.getTime()) {
                clips.set(raw.id, raw);
            }
        }

        const reachedPast =
            since !== undefined &&
            sort === "date" &&
            page.clips.some((raw) => Date.parse(raw.created_at) < since.getTime());

        if (reachedPast || !page.cursor) {
            break;
        }

        if (emptyInARow >= MAX_EMPTY_PAGES) {
            throw new KickApiError(
                `Kick answered ${emptyInARow} empty clip pages of ${channel} in a row and says more follow; stopped with ${clips.size} clips`,
                null
            );
        }

        if (page.cursor === cursor || seen.has(page.cursor)) {
            throw new KickApiError(
                `Kick's clip pages of ${channel} loop: page ${pages + 1} would repeat an earlier one; stopped with ${clips.size} clips`,
                null
            );
        }

        if (cursor) {
            seen.add(cursor);
        }

        cursor = page.cursor;
    }

    const kept = [...clips.values()].slice(0, max);
    const vods = kept.length > 0 ? await vodsForClips(channelId, signal) : [];

    logger.debug(
        { channel, sort, range, limit, since: since?.toISOString(), pages, found: clips.size },
        "Kick clips listed"
    );
    return kept.map((raw) => toClip(raw, raw.started_at ? (vodAt(vods, raw.started_at)?.id ?? null) : null));
}

/** The VOD list only adds each clip's VOD here, so its failure is a warning and the clips stay. */
async function vodsForClips(channelId: number, signal?: AbortSignal): Promise<Vod[]> {
    try {
        return await vodsOfChannel(channelId, signal);
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, channelId }, "Kick VOD list failed; the clips are listed without their VOD");
        return [];
    }
}
