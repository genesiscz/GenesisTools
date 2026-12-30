import type { XPart } from "../conversation";
import type { XRef } from "../ref";

/**
 * How much of a conversation a driver can give, from least to most: the text alone, the whole post with its media,
 * the post with its parents and the first replies, or every reply page by page. The reader asks a driver only when
 * it can give more than what is already there.
 */
export const X_DEPTHS = ["text", "post", "first-replies", "all-replies"] as const;
export type XDepth = (typeof X_DEPTHS)[number];

export function depthRank(depth: XDepth): number {
    return X_DEPTHS.indexOf(depth);
}

/** A driver's budget. Every process of this Mac shares it, and it is below what the source allows. */
export interface XLimit {
    requests: number;
    windowMs: number;
    /** Reads at once in one process; for a browser this is its number of tabs. */
    parallel: number;
    /** Drivers that name the same pool share one budget and one rest: X sees one account behind all of them. */
    pool?: string;
}

export type XReady = { ok: true; note?: string } | { ok: false; reason: string; fix: string | null };

export interface XDriverContext {
    /** Counts one request against the driver's budget. Throws XBusyError when the budget is used up or cooling. */
    spend(): void;
    fetch: XFetch;
    signal: AbortSignal;
    now(): number;
    /** Small values that all processes share, such as a guest token. */
    memo: {
        get(key: string): string | null;
        set(key: string, value: string, ttlMs: number): void;
        drop(key: string): void;
    };
}

/** The callable part of `fetch`, so a test need not fake `preconnect`. */
export type XFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface XWant {
    ref: XRef;
    replies: number;
    /** The caller agreed to pay for more replies with the requests that `deepRequests` names. */
    deep: boolean;
}

export interface XDriver {
    /** One line for `tools x drivers`. */
    label: string;
    /** `account`: it reads as the signed-in user, so it can be switched off. */
    access: "anonymous" | "account";
    gives: XDepth;
    limit: XLimit;
    /** Whether it can run now, without changing anything. */
    ready(): Promise<XReady>;
    read(want: XWant, ctx: XDriverContext): Promise<XPart>;
    /**
     * For a driver that can read further than `gives` at a price: the most extra requests that a deep read of one post
     * sends. It is never exceeded, because the user agrees to this number.
     */
    deepRequests?(replies: number): number;
    /** Releases what the driver holds open (browser tabs). */
    close?(): Promise<void>;
}

export function defineDriver(driver: XDriver): XDriver {
    return driver;
}

/** The table of drivers; its key order is the order they are asked in. */
export function defineDrivers<const T extends Record<string, XDriver>>(table: T): T {
    return table;
}

/** The driver's own budget is used up, or it cools down after a refusal. No request was sent. */
export class XBusyError extends Error {
    override name = "XBusyError";

    constructor(
        message: string,
        readonly until: number
    ) {
        super(message);
    }
}

/** The source refused: a rate limit or a bot wall. Starts a cooldown. */
export class XRefusedError extends Error {
    override name = "XRefusedError";

    constructor(
        message: string,
        /** When the source takes requests again, if it said so. */
        readonly until: number | null = null
    ) {
        super(message);
    }
}

/** The source says that there is no such post. */
export class XGoneError extends Error {
    override name = "XGoneError";

    constructor(
        message: string,
        /** false: the source gives the same answer for a private post, so an account may still read it. */
        readonly tellsPrivate = true
    ) {
        super(message);
    }
}

/** The post is there, but only a signed-in user may read it. */
export class XLoginNeededError extends Error {
    override name = "XLoginNeededError";

    constructor(
        message: string,
        readonly fix: string | null = null
    ) {
        super(message);
    }
}

/** The driver cannot run after all (a browser that is not signed in). Nothing is wrong with the source. */
export class XNotReadyError extends Error {
    override name = "XNotReadyError";

    constructor(
        message: string,
        readonly fix: string | null = null
    ) {
        super(message);
    }
}
