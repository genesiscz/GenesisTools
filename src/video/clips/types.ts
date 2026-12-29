import type { ChannelProfile } from "../channel/types";
import type { FetchText } from "./hls";

/**
 * The sites `tools video` reads clips and VODs from. Adding one is a folder, its id here and its entry in
 * `CLIP_PROVIDERS` (`providers.ts`), plus its HTTPS CDN hosts in `MEDIA_HOSTS` (`files.ts`). The registry's key type checks coverage.
 */
export const CLIP_PROVIDER_IDS = ["kick", "twitch"] as const;
export type ClipProviderId = (typeof CLIP_PROVIDER_IDS)[number];

/** How far back a clip list reaches; every provider maps these four to its own words. */
export const CLIP_RANGES = ["day", "week", "month", "all"] as const;
export type ClipRange = (typeof CLIP_RANGES)[number];

export interface Clip {
    provider: ClipProviderId;
    id: string;
    title: string;
    /** The clip's page on the site. */
    pageUrl: string;
    /** The clip's video: Kick's HLS playlist, Twitch's MP4 without its token (it plays only signed); null when unsaid. */
    mediaUrl: string | null;
    thumbnailUrl: string | null;
    durationSec: number;
    views: number;
    likes: number;
    createdAt: string;
    channel: string;
    channelName: string;
    creator: string | null;
    category: string | null;
    mature: boolean;
    /**
     * The key that groups a clip with its VOD: the VOD's id on Kick and on Twitch. The VOD carries the same
     * `streamId`. Null when the site names no VOD; Kick gives the old stream number for a clip whose VOD is gone.
     */
    streamId: string | null;
    /**
     * The clip's start in its VOD as the site says it; null when unsaid. Kick rounds down to a whole second, and says it
     * for one clip (`fetchClip`), never in a list.
     */
    vodOffsetSec: number | null;
}

/** A stream's recording. */
export interface Vod {
    provider: ClipProviderId;
    /** The id in the VOD's URL. */
    id: string;
    streamId: string;
    title: string;
    channel: string;
    startedAt: string;
    durationSec: number;
    live: boolean;
    /** The site's own word (`public`, `subscriber_only`, …); `unknown` when the site's list does not say (Twitch). */
    access: string;
    pageUrl: string | null;
    /** When the site takes the recording away, when it says so (Kick). */
    expiresAt?: string | null;
    /** The picture of the channel, when the same answer names it. */
    channelPicture?: string | null;
}

/** What a command-line argument names. `sort` and `range` come from a clips page URL. */
export type ClipTarget =
    | { kind: "clip"; id: string }
    | { kind: "vod"; id: string }
    | { kind: "channel"; channel: string; sort?: string; range?: ClipRange };

/**
 * How a clip's place in its VOD was found. `site`: Twitch's reported offset, Kick's whole-second offset or a fitted
 * origin when the VOD playlist has no usable start time. `vod-playlist`: clip and VOD playlists carry stream time,
 * exact to the segment. `stream-clock`: the VOD playlist is closed and the site names no offset, so the stamps inside a
 * Kick clip tell the VOD's first frame, mostly within 0.1 s. `stream-start`: none of them, so the offset counts from the
 * site's stream start, a few seconds after the VOD's first frame.
 */
export const OFFSET_SOURCES = ["site", "vod-playlist", "stream-clock", "stream-start"] as const;
export type OffsetSource = (typeof OFFSET_SOURCES)[number];

/** A clip's place in the stream it was cut from. Offsets count seconds into the VOD. */
export interface ClipSource {
    streamId: string;
    vodId: string | null;
    vodPageUrl: string | null;
    /** The VOD page opened at the clip, when the site has such a link. */
    vodUrlAtClip: string | null;
    /** Stream (wall-clock) time of the clip's first and last frame; null when nothing gives it. */
    startAt: string | null;
    endAt: string | null;
    vodOffsetSec: number | null;
    vodEndOffsetSec: number | null;
    offsetFrom: OffsetSource | null;
}

/** The variant playlist of a VOD that ffmpeg reads for a cut. */
export interface VodPlayback {
    variantUrl: string;
    variantName: string;
    /** Bits per second from the master playlist; 0 when unknown. */
    bandwidth: number;
    durationSec: number;
    /** Stream time of the first frame, when the playlist carries it. */
    startAt: string | null;
}

/** A clip file the site serves now (Twitch signs its URL with a fresh token). */
export interface ClipMedia {
    url: string;
    /** `1080p60`, `720p`; `source` when the site serves one quality only. */
    quality: string;
    /** True when no better quality is offered. */
    best: boolean;
}

export interface PlacedClips {
    sources: Map<string, ClipSource | null>;
    vods: Array<{ vod: Vod; playback: VodPlayback | null }>;
}

export interface ListClipsOptions {
    channel: string;
    sort: string;
    range: ClipRange;
    /** 0 takes every clip. */
    limit: number;
    since?: Date;
    signal?: AbortSignal;
}

export interface ChatEmote {
    id: string;
    /** As it stands in the message's `text`. */
    name: string;
}

export interface ChatMessage {
    id: string;
    /** Seconds into the VOD. Kick and Twitch both count whole seconds, so a message is up to a second off. */
    offsetSec: number;
    sentAt: string;
    /** The site's word: `message`, `reply`, `paid`. */
    type: string;
    /** Null when the account is gone. */
    user: { id: string; name: string } | null;
    /** The text with each emote as its name. */
    text: string;
    emotes: ChatEmote[];
}

/** What a chat is read for: the recording, and a chat file that a person names. */
export interface ChatRecording {
    vod: Vod;
    file?: string;
    /** The stretch that is asked for, when not the whole recording: a source keeps no message outside it. */
    span?: { fromSec: number; toSec: number };
}

export const CHAT_SOURCE_IDS = [
    "file",
    "chatterino",
    "twitch-log",
    "twitch-replay",
    "kick-replay",
    "twitch-live",
    "kick-live",
] as const;
export type ChatSourceId = (typeof CHAT_SOURCE_IDS)[number];

/** replay: the site's own replay. live: written while the stream runs. log: a public log service or a log on disk. */
export type ChatSourceKind = "replay" | "live" | "log" | "file";

/** `why`: one sentence for a person, why this source can give the chat, or why it cannot. */
export interface ChatAbility {
    ok: boolean;
    why: string;
}

export interface ChatRange {
    recording: ChatRecording;
    fromSec: number;
    toSec: number;
    signal?: AbortSignal;
}

/**
 * One way to get the chat of a recording: one file and one row in `CHAT_SOURCES` (`chat-sources/index.ts`).
 */
export interface ChatSource {
    id: ChatSourceId;
    title: string;
    kind: ChatSourceKind;
    /** Goes up when a repair changes what this reader saves. What an older one saved is read again. */
    version: number;
    /** The higher number is tried first. */
    speed: number;
    /** How much is read, and saved, in one go: a stopped run loses at most this much of each worker's chat. */
    stretchSec: number;
    /** How many stretches it reads side by side at most; a caller may ask for fewer. */
    jobs: number;
    /**
     * Keeps no more of the chat than the asked stretch (`recording.span`), and proves what it says (it may read pages or
     * a log to compare). A source that needs no data for the proof leaves all of it to `read`.
     */
    can(recording: ChatRecording, signal?: AbortSignal): Promise<ChatAbility>;
    /** The messages of `fromSec` (included) to `toSec` (not included), in order. Ranges can be read side by side. */
    read(range: ChatRange): Promise<ChatMessage[]>;
}

/** What a search by name shows of one channel. One request. */
export interface ChannelHead {
    provider: ClipProviderId;
    channel: string;
    name: string;
    picture: string | null;
    followers: number | null;
    live: boolean;
    url: string;
}

/** The orders that both sites can give a page in. */
export const CLIP_PAGE_SORTS = ["views", "newest"] as const;
export type ClipPageSort = (typeof CLIP_PAGE_SORTS)[number];

export interface ClipPageOptions {
    channel: string;
    sort: ClipPageSort;
    range: ClipRange;
    /** `next` of the page before; null for the first page. */
    cursor: string | null;
    signal?: AbortSignal;
}

export interface ClipPage {
    clips: Clip[];
    /** The cursor of the next page, or null when there is none. */
    next: string | null;
    /** The order covers only so many of the most watched clips, because the site has no such order; null: all of them. */
    partial: number | null;
}

/** Everything `tools video <provider>` needs from a site. Each member is one folder under `src/video/`. */
export interface ClipProvider {
    id: ClipProviderId;
    label: string;
    /** The sort words of the site's clips page; the first is the default. */
    sorts: readonly string[];
    defaultRange: ClipRange;
    /** A clips page URL for help texts. */
    exampleClipsUrl: string;
    /** Throws when the input is not this site's clip, VOD, clips page or channel. */
    parseTarget(input: string): ClipTarget;
    listClips(options: ListClipsOptions): Promise<Clip[]>;
    /** The head of a channel: its name and picture. One request, and it names a channel that there is not. */
    channelHead(channel: string, signal?: AbortSignal): Promise<ChannelHead>;
    /** One page of the clips of a channel, for a list that a person scrolls. One request for each page. */
    clipPage(options: ClipPageOptions): Promise<ClipPage>;
    /** Whether `Clip.mediaUrl` plays as it is listed; else `clipMedia` signs it, one request for one clip. */
    playsAsListed: boolean;
    fetchClip(id: string, signal?: AbortSignal): Promise<Clip>;
    /** True when the site serves a clip in more than one quality (Twitch). Kick serves only the stream's own. */
    clipQualities: boolean;
    /**
     * True when a clip's stream time is read from its own playlist (Kick), so a VOD playlist start recorded earlier can
     * place it exactly. False when the stream time is derived from the site's offset (Twitch), which then stays as is.
     */
    clipTimesFromPlaylist: boolean;
    /** The clip in `quality` (see `chooseQuality`, default `best`), at a URL ffmpeg can read now. */
    clipMedia(options: { clip: Clip; quality?: string; signal?: AbortSignal }): Promise<ClipMedia>;
    /** The part of a clip file name that names the clip, and back; a rerun finds its file by it. */
    clipFileId(clip: Clip): string;
    clipIdFromFileName(name: string): string | null;
    /** What the channel says about itself; a source that fails is named in `failed`. Throws when the channel is unknown. */
    readChannel(channel: string, signal?: AbortSignal): Promise<ChannelProfile>;
    listVods(channel: string, signal?: AbortSignal): Promise<Vod[]>;
    /**
     * One sentence when the recording can be watched only with a login (subscribers only), so that nothing of it is
     * loaded; null when anybody can watch it.
     */
    refusal(vod: Vod, signal?: AbortSignal): Promise<string | null>;
    /** One VOD by the id in its URL. */
    fetchVod(id: string, signal?: AbortSignal): Promise<Vod>;
    /** The VOD of the stream the clip was cut from; throws with the reason when the site gives no such VOD. */
    vodOfClip(clip: Clip, signal?: AbortSignal): Promise<Vod>;
    /** The VOD's variant for a cut (`quality`: a name such as `720p`, else the best); throws with the reason when the site serves none (subscriber-only, gone). */
    vodPlayback(options: { vod: Vod; quality?: string; signal?: AbortSignal }): Promise<VodPlayback>;
    /** A playlist from the site's CDN, checked to name only that CDN. */
    fetchPlaylist: FetchText;
    /**
     * Each clip's place in its VOD, and the VODs it read for that. A failed request leaves a clip unplaced. `vod`: the
     * VOD and variant already read (a cut), used instead of reading the channel's VODs again.
     */
    placeClips(options: {
        clips: Clip[];
        jobs: number;
        signal?: AbortSignal;
        vod?: { vod: Vod; playback: VodPlayback };
    }): Promise<PlacedClips>;
}
