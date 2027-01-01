import { z } from "zod";
import type { CLIP_PLATFORMS } from "../channels";
import type { PublisherHttp } from "./http";

export type Platform = (typeof CLIP_PLATFORMS)[number];

export const DISCLOSURES = ["none", "own-brand", "paid"] as const;
export type Disclosure = (typeof DISCLOSURES)[number];

export const postFindingSchema = z.object({
    rule: z.string(),
    /** With the rule "submit": the form or the address that the link goes to. */
    submit: z.object({ how: z.enum(["form", "email"]), to: z.string() }).optional(),
    /** `missing` stops the post; `check` is for the person, because the tool cannot see it. */
    status: z.enum(["ok", "missing", "check"]),
    message: z.string(),
});
export type PostFinding = z.infer<typeof postFindingSchema>;

/** One choice that a site offers for a post. Every field is a choice, so a window draws all of them the same way. */
export const postFieldSchema = z.object({
    id: z.string(),
    label: z.string(),
    help: z.string().nullable(),
    options: z.array(
        z.object({
            id: z.string(),
            label: z.string(),
            /** Why it cannot be chosen now, or null. */
            blocked: z.string().nullable(),
        })
    ),
    /** Null: nothing is chosen, and a person must choose. */
    value: z.string().nullable(),
});
export type PostField = z.infer<typeof postFieldSchema>;

export const connectMethodSchema = z.object({
    id: z.string(),
    title: z.string(),
    about: z.string(),
    /** The address to register at the site, for a login that comes back to this Mac. */
    redirectUrl: z.string().nullable(),
    fields: z.array(
        z.object({
            id: z.string(),
            label: z.string(),
            secret: z.boolean(),
            optional: z.boolean(),
            /** It belongs to the app and not to one account: asked once, then read from the vault. */
            ofApp: z.boolean(),
            help: z.string().nullable(),
        })
    ),
});
export type ConnectMethod = z.infer<typeof connectMethodSchema>;

export const publisherCapabilitiesSchema = z.object({
    /** False: a person finishes the post on the site's own page. */
    posts: z.boolean(),
    progress: z.enum(["bytes", "none"]),
    resumes: z.boolean(),
    /** The site tells the public link afterwards. */
    link: z.boolean(),
    /** The site itself keeps a post until its time, so this Mac need not be awake then. */
    schedules: z.boolean(),
    /** The site takes money for an answer about a post, so the clock asks seldom. */
    asksCost: z.boolean().optional(),
    /** What the site must approve before a post can be public, or null. */
    review: z.string().nullable(),
});
export type PublisherCapabilities = z.infer<typeof publisherCapabilitiesSchema>;

export interface Tokens {
    accessToken: string;
    refreshToken?: string;
    /** Milliseconds since 1970, or null when the token does not end. */
    expiresAt: number | null;
    refreshExpiresAt?: number | null;
}

export type AppCredentials = Record<string, string>;

/** Who is connected, as it is saved in channels.json. No secret. */
export interface ConnectedAccount {
    accountId: string;
    /** The handle without @, or null when the site did not tell it. */
    handle: string | null;
    name: string;
    scopes: string[];
}

export interface ConnectResult {
    account: ConnectedAccount;
    tokens: Tokens;
    /** What to keep for later logins and refreshes. */
    app: AppCredentials | null;
}

export interface AccountView extends ConnectedAccount {
    url: string | null;
    /** What the site says about this account now, for the driver's own fields and checks. */
    facts: Record<string, string | number | boolean | string[]>;
}

export interface ClipFile {
    path: string;
    bytes: number;
    durationSec: number | null;
    width: number | null;
    height: number | null;
    frameRate: number | null;
    codec: string | null;
    /** The index stands before the picture data; null when the file is no MP4 or MOV. */
    indexFirst: boolean | null;
}

export interface PostContent {
    platform: Platform;
    /** For a site with a title of its own (YouTube); elsewhere it is not sent. */
    title: string;
    /** Words for search, on a site that has a field for them. */
    tags: string[];
    /** Whether AI made or changed what is seen or heard, and why it says so. Every driver translates it. */
    madeByAi: { made: boolean; reason: string | null };
    /** When the site makes it public, for a site that keeps a post until then; else null. */
    publishAt: string | null;
    caption: string;
    /** Null: the programme pays and nobody has said yet how the post is labelled. */
    disclosure: Disclosure | null;
    /** The frame that stands for the clip. */
    coverSec: number;
    /** The chosen fields of this publisher. */
    settings: Record<string, string>;
    /** What the programme demands in the picture. */
    onScreen: readonly string[];
}

/**
 * How far a try is at its site. It is written down before the request that can move it on.
 * nothing: no byte went out. part: a part of the file is there, or the whole file on a site that makes a post of it only
 * on a later request. maybe: the request that can make the post whole has begun, and its answer is not known. has: the
 * site said that it has the post. From "maybe" on nobody uploads the clip again by himself.
 */
export const REACHES = ["nothing", "part", "maybe", "has"] as const;
export type Reach = (typeof REACHES)[number];

/** What the site knows the post by. `data` is saved in the clip's folder, `secret` only in the vault. */
export interface RemotePost {
    id: string;
    data: Record<string, string>;
    secret: string | null;
}

export interface RemoteStatus {
    state: "uploading" | "processing" | "scheduled" | "needs-person" | "published" | "failed";
    message: string | null;
    /** The id of the public post, when there is one. */
    postId: string | null;
    /** When it became public, when the site says that or answered to the request that made it public. */
    outAt?: string | null;
    /** It is there, and only the owner of the account sees it. */
    onlyMe?: boolean;
    /** The time at which the site will publish it. A person can have moved it there. */
    dueAt?: string;
    /** What the question found out about the post itself, such as its id. */
    remote?: RemotePost;
    /** The site does not list the post. Right after the upload that says nothing. */
    notListed?: true;
}

/** What a driver may do to this Mac. Tests pass fakes. */
export interface PublisherHost {
    openUrl(url: string): Promise<void>;
    copyText(text: string): Promise<void>;
    showFile(path: string): Promise<void>;
    sleep(ms: number, signal: AbortSignal): Promise<void>;
    now(): number;
}

export interface PublisherContext {
    http: PublisherHttp;
    host: PublisherHost;
    signal: AbortSignal;
    account: ConnectedAccount | null;
    /** Runs a call with a valid token; the one place that renews it. */
    withToken<T>(call: (token: string) => Promise<T>): Promise<T>;
    say(message: string): void;
}

export interface ConnectInput {
    method: string;
    /** The answers to the method's fields, with the saved app values filled in. */
    values: Record<string, string>;
    /** The handle of the channel's account, without @; null when the channel has none yet. */
    expectedHandle: string | null;
    http: PublisherHttp;
    host: PublisherHost;
    signal: AbortSignal;
    say(message: string): void;
}

export interface UploadIo {
    /** True when an earlier run may have sent a part already. */
    resumed: boolean;
    /**
     * An earlier run sent the request that can make the post whole and heard nothing. So the site is asked first, what
     * is missing goes only to the same place, and a new place is never opened.
     */
    mayBeWhole: boolean;
    progress(sent: number, total: number): void;
    /** What a later run must know (a new upload address); it is saved before the next call. */
    moved(remote: RemotePost): Promise<void>;
    /**
     * Called before each request that sends something of the post. `last`: after this request the site can have all of
     * it. That is on the disk before the request goes out, and a person's Cancel counts up to here.
     */
    sending(last: boolean, remote?: RemotePost): Promise<void>;
    /** The site said no to the last request, so it does not have the post. Not for a lost answer. */
    refused(remote?: RemotePost): Promise<void>;
    /** The site has the post. Called before anything else happens. */
    has(remote: RemotePost): Promise<void>;
}

export interface PublishIo extends Omit<UploadIo, "progress" | "resumed"> {
    /** A JPEG of the frame that stands for the clip, in the movie's own size. */
    picture(): Promise<Blob>;
}

/**
 * One way to bring a clip to a site. A new site is one folder with one of these, and one row in `registry.ts`.
 * A driver never asks a person and never saves anything: `posting.ts` does both.
 */
export interface Publisher {
    id: string;
    title: string;
    platforms: readonly Platform[];
    capabilities: PublisherCapabilities;
    /** Empty: it needs no connected account. */
    connectMethods: readonly ConnectMethod[];
    /** What only the owner of the accounts can do at the site, in order. */
    setup: readonly string[];
    connect(input: ConnectInput): Promise<ConnectResult>;
    /** Absent: the tokens cannot be renewed, so an ended one asks for a new connection. */
    refresh?(input: { app: AppCredentials; tokens: Tokens; http: PublisherHttp; now: number }): Promise<Tokens>;
    account(context: PublisherContext): Promise<AccountView | null>;
    fields(content: PostContent, account: AccountView | null): PostField[];
    validate(clip: ClipFile, content: PostContent, account: AccountView | null): PostFinding[];
    /** Sentences that the site wants a person to read before the post. */
    consent(content: PostContent): string[];
    /** What the site takes for this post, so that a person sees it before the click. Null: free. */
    cost(content: PostContent): { usd: number; why: string } | null;
    prepare(context: PublisherContext, clip: ClipFile, content: PostContent): Promise<RemotePost>;
    /** Sends the file, or the rest of it after a cut. */
    upload(
        context: PublisherContext,
        clip: ClipFile,
        content: PostContent,
        remote: RemotePost,
        io: UploadIo
    ): Promise<void>;
    /** Makes an uploaded post public where the site has such a step. Calling it again never posts twice. */
    publish(context: PublisherContext, remote: RemotePost, io: PublishIo): Promise<RemotePost>;
    /** Brings a post that is there to a new text and new choices. Absent: the site lets no program do that. */
    change?: {
        /** Whether this login may do it. */
        allowed(account: ConnectedAccount | null): boolean;
        send(context: PublisherContext, remote: RemotePost, content: PostContent): Promise<void>;
    };
    /** Where a person changes a post that is there, when `change` is not allowed. */
    changePage?(remote: RemotePost): string | null;
    /** Moves the time of a post that the site keeps, or takes the time away (the video stays private). */
    reschedule?(context: PublisherContext, remote: RemotePost, publishAt: string | null): Promise<void>;
    status(context: PublisherContext, remote: RemotePost): Promise<RemoteStatus>;
    link(context: PublisherContext, status: RemoteStatus): Promise<string | null>;
    /** What the person does after the upload. */
    afterwards(content: PostContent): string[];
}
