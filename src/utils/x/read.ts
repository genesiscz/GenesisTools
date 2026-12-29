import { abortableSleep, mapPool } from "@genesiscz/utils/async";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { semaphore } from "@genesiscz/utils/eval-engine/semaphore";
import { logger } from "@genesiscz/utils/logger";
import { arrange, mergeParts, type XPart, type XTree } from "./conversation";
import {
    depthRank,
    XBusyError,
    type XDepth,
    type XDriver,
    type XDriverContext,
    type XFetch,
    XGoneError,
    XLoginNeededError,
    XNotReadyError,
    type XReady,
    XRefusedError,
    type XWant,
} from "./drivers/define";
import { parseXRef, type XRef } from "./ref";
import type { XBudget, XStore } from "./store";
import type { XConversation, XSkip } from "./types";

const { log } = logger.scoped("x");

export const DEFAULT_REPLIES = 40;
const DEFAULT_CACHE_MS = 10 * 60_000;
/** A read that got nothing waits this long at most for the first driver that takes requests again. */
const DEFAULT_WAIT_MS = 30_000;
/** Two sources that know no such post are believed, when at least one of them can tell a private post from none. */
const GONE_VOTES = 2;
const READS_AT_ONCE = 10;

export interface XReadOptions {
    /** How many replies to try for. Default 40; 0 reads the post, its parents and its quote. */
    replies?: number;
    /** false: never use a driver that reads as the signed-in user. */
    account?: boolean;
    /** true: do not answer from what was read in the last minutes. */
    fresh?: boolean;
    /** Ask this driver only. */
    driver?: string;
    /** true: drivers may pay for more replies with extra requests. Ask `deepCost` first, and the user with it. */
    deep?: boolean;
}

export interface XReaderDeps {
    drivers: Record<string, XDriver>;
    store: XStore;
    fetch?: XFetch;
    signal?: AbortSignal;
    now?: () => number;
    cacheMs?: number;
    waitMs?: number;
}

export type XReadOutcome =
    | { ref: string; ok: true; conversation: XConversation }
    | { ref: string; ok: false; error: string; skipped: XSkip[] };

/** No driver gave the post. `skipped` says what each of them answered. */
export class XReadError extends Error {
    override name = "XReadError";

    constructor(
        message: string,
        readonly skipped: XSkip[] = []
    ) {
        super(message);
    }
}

interface Climb {
    part: XPart | null;
    tree: XTree | null;
    /** The rank of the deepest driver that answered, -1 for none. */
    depth: number;
    used: string[];
    skipped: XSkip[];
    gone: boolean;
    /** When the first of the busy drivers takes requests again. */
    freeAt: number | null;
}

/** The least a driver must give to fill what is still missing. */
function missing(tree: XTree, replies: number): XDepth {
    if (!tree.coverage.replies && tree.replies.length + tree.thread.length < replies) {
        return "all-replies";
    }

    return tree.coverage.parents ? "post" : "first-replies";
}

/**
 * How deep an answer went. A driver that gives every reply but stopped early counts as one that gives the first ones, so
 * the next driver that gives every reply is still asked.
 */
function reached(rank: number, tree: XTree, replies: number): number {
    return missing(tree, replies) === "all-replies" ? Math.min(rank, depthRank("first-replies")) : rank;
}

/** At most the asked number of replies; the store keeps the rest for the next question. */
function cut(conversation: XConversation, replies: number): XConversation {
    if (conversation.replies.length <= replies) {
        return conversation;
    }

    return {
        ...conversation,
        replies: conversation.replies.slice(0, replies),
        coverage: { ...conversation.coverage, replies: false },
    };
}

/**
 * Reads posts through a table of drivers. Each driver is asked in the table's order, and only while it can add
 * something that is still missing; what they give is merged. A driver over its budget, or resting after a refusal, is
 * passed at once, so a batch that uses up one source goes on with the next ones.
 */
export class XReader {
    private readonly gates = new Map<string, ReturnType<typeof semaphore>>();
    private readonly readiness = new Map<string, Promise<XReady>>();
    private readonly running = new Map<string, Promise<XConversation>>();
    private readonly signal: AbortSignal;
    private readonly now: () => number;

    constructor(private readonly deps: XReaderDeps) {
        this.signal = deps.signal ?? new AbortController().signal;
        this.now = deps.now ?? Date.now;
    }

    /** One post with its conversation. Throws XReadError when no driver has it. */
    read(input: string, options: XReadOptions = {}): Promise<XConversation> {
        const ref = parseXRef(input);

        if (!ref) {
            return Promise.reject(
                new XReadError(`"${input}" is no X post. Give its link (https://x.com/user/status/123) or its id.`)
            );
        }

        const key = [ref.id, options.replies, options.account, options.driver, options.fresh, options.deep].join(":");
        const known = this.running.get(key);

        if (known) {
            return known;
        }

        const run = this.load(ref, options).finally(() => this.running.delete(key));
        this.running.set(key, run);
        return run;
    }

    /** Many posts at once, each with its own outcome: one that fails does not stop the others. */
    async readMany(inputs: string[], options: XReadOptions = {}): Promise<XReadOutcome[]> {
        const outcomes = await mapPool({
            items: inputs,
            jobs: READS_AT_ONCE,
            signal: this.signal,
            task: async (ref): Promise<XReadOutcome> => {
                try {
                    return { ref, ok: true, conversation: await this.read(ref, options) };
                } catch (error) {
                    this.signal.throwIfAborted();
                    log.debug({ error, ref }, "an X post could not be read");
                    const message = error instanceof Error ? error.message : String(error);
                    return {
                        ref,
                        ok: false,
                        error: message,
                        skipped: error instanceof XReadError ? error.skipped : [],
                    };
                }
            },
        });
        // An aborted pool gives what it has, which would read as an answer with posts left out.
        this.signal.throwIfAborted();
        return outcomes;
    }

    /** Releases what the drivers hold open. */
    async close(): Promise<void> {
        await Promise.all(
            Object.entries(this.deps.drivers).map(async ([id, driver]) => {
                try {
                    await driver.close?.();
                } catch (error) {
                    // The posts are read by now; a browser that does not close is no reason to lose them.
                    log.warn({ error, driver: id }, "an X driver did not close");
                }
            })
        );
    }

    private async load(ref: XRef, options: XReadOptions): Promise<XConversation> {
        const { store } = this.deps;
        const replies = options.replies ?? DEFAULT_REPLIES;

        if (options.driver && !Object.hasOwn(this.deps.drivers, options.driver)) {
            throw new XReadError(
                `There is no driver "${options.driver}": ${Object.keys(this.deps.drivers).join(", ")}`
            );
        }

        if (!options.fresh && !options.driver) {
            const since = this.now() - (this.deps.cacheMs ?? DEFAULT_CACHE_MS);
            const known = store.recall({ id: ref.id, replies, since });
            const signedIn = known?.drivers.some((id) => this.deps.drivers[id]?.access === "account");

            const enough = known && (!options.deep || missing(known, replies) !== "all-replies");

            if (enough && (options.account !== false || !signedIn)) {
                return cut(known, replies);
            }
        }

        let climb = await this.climb(ref, replies, options);
        const waitMs = climb.freeAt === null ? null : climb.freeAt - this.now();

        if (!climb.tree && !climb.gone && waitMs !== null && waitMs <= (this.deps.waitMs ?? DEFAULT_WAIT_MS)) {
            log.info({ id: ref.id, waitMs }, "every X driver is busy; waiting for the first one");
            await abortableSleep(Math.max(0, waitMs), this.signal);
            climb = await this.climb(ref, replies, options);
        }

        const { tree, used, skipped, gone } = climb;

        if (!tree) {
            const reasons = skipped.map((skip) => `${skip.driver}: ${skip.reason}`).join("; ");
            const what = gone ? "does not exist or is not public" : "could not be read";
            throw new XReadError(`X post ${ref.id} ${what} (${reasons || "no driver was asked"})`, skipped);
        }

        const conversation: XConversation = {
            ...tree,
            coverage: { ...tree.coverage, media: climb.depth >= depthRank("post") },
            drivers: used,
            skipped,
            readAt: new Date(this.now()).toISOString(),
            cached: false,
        };

        // A text without its media would hide the media from the next ten minutes of questions.
        if (!options.driver && conversation.coverage.media) {
            store.remember(conversation, replies, this.now());
        }

        return cut(conversation, replies);
    }

    private async climb(ref: XRef, replies: number, options: XReadOptions): Promise<Climb> {
        const climb: Climb = { part: null, tree: null, depth: -1, used: [], skipped: [], gone: false, freeAt: null };
        let goneVotes = 0;
        let goneForSure = false;
        let loginOnly = false;

        for (const [id, driver] of Object.entries(this.deps.drivers)) {
            if (options.driver && options.driver !== id) {
                continue;
            }

            const deep = options.deep === true && driver.deepRequests !== undefined;
            const rank = depthRank(deep ? "all-replies" : driver.gives);
            const helps = !climb.tree || (rank > climb.depth && climb.depth < depthRank(missing(climb.tree, replies)));

            if (!helps || (loginOnly && driver.access === "anonymous")) {
                continue;
            }

            const skip = (reason: string, fix: string | null = null) => climb.skipped.push({ driver: id, reason, fix });

            if (driver.access === "account" && options.account === false) {
                skip("reading as the signed-in user is switched off");
                continue;
            }

            const ready = await this.ready(id, driver);

            if (!ready.ok) {
                skip(ready.reason, ready.fix);
                continue;
            }

            try {
                const got = await this.ask(id, driver, { ref, replies, deep });
                const part = climb.part ? mergeParts(climb.part, got) : got;
                const tree = arrange(ref.id, part);

                if (!tree) {
                    throw new Error("its answer did not hold the post");
                }

                climb.part = part;
                climb.tree = tree;
                climb.used.push(id);
                climb.depth = Math.max(climb.depth, reached(rank, tree, replies));

                if (got.stopped) {
                    skip(
                        `${got.stopped.message}; it takes requests again at ${formatLocalDateTimeStamp(this.restsUntil(id, driver, got.stopped))}`
                    );
                } else {
                    this.deps.store.answered(id);
                    this.deps.store.answered(poolOf(id, driver));
                }
            } catch (error) {
                this.signal.throwIfAborted();
                const message = error instanceof Error ? error.message : String(error);
                log.debug({ error, driver: id, id: ref.id }, "an X driver did not answer");

                if (error instanceof XBusyError || error instanceof XRefusedError) {
                    const until = this.restsUntil(id, driver, error);
                    climb.freeAt = Math.min(climb.freeAt ?? until, until);
                    skip(`${message}; it takes requests again at ${formatLocalDateTimeStamp(until)}`);
                } else if (error instanceof XLoginNeededError) {
                    loginOnly = true;
                    skip(message, error.fix);
                } else if (error instanceof XNotReadyError) {
                    skip(message, error.fix);
                } else if (error instanceof XGoneError) {
                    goneVotes++;
                    goneForSure ||= error.tellsPrivate;
                    skip(message);
                } else {
                    this.deps.store.stumbled(id, message, this.now());
                    skip(message);
                }
            }

            if (!climb.tree && goneForSure && goneVotes >= GONE_VOTES) {
                climb.gone = true;
                break;
            }
        }

        return climb;
    }

    /** When a driver takes requests again; a refusal by its source starts the cooldown that every process keeps. */
    private restsUntil(id: string, driver: XDriver, error: XBusyError | XRefusedError): number {
        return error instanceof XBusyError
            ? error.until
            : this.deps.store.refused(poolOf(id, driver), error, this.now());
    }

    private ready(id: string, driver: XDriver): Promise<XReady> {
        const known = this.readiness.get(id);

        if (known) {
            return known;
        }

        const check = driver.ready().catch((error: unknown): XReady => {
            log.debug({ error, driver: id }, "an X driver's own check failed");
            return { ok: false, reason: error instanceof Error ? error.message : String(error), fix: null };
        });
        this.readiness.set(id, check);
        return check;
    }

    private async ask(id: string, driver: XDriver, want: XWant): Promise<XPart> {
        const gate = this.gates.get(id) ?? semaphore(driver.limit.parallel);
        this.gates.set(id, gate);

        if (!(await gate.acquire(this.signal))) {
            this.signal.throwIfAborted();
        }

        try {
            return await driver.read(want, this.context(id, driver));
        } finally {
            gate.release();
        }
    }

    private context(id: string, driver: XDriver): XDriverContext {
        const { store } = this.deps;
        return {
            spend: () => {
                const { coolUntil, lastError } = budgetOf(store, id, driver, this.now());

                if (coolUntil) {
                    throw new XBusyError(lastError ?? "it did not answer a moment ago", coolUntil);
                }

                const slot = store.spend(poolOf(id, driver), driver.limit, this.now());

                if (!slot.ok) {
                    throw new XBusyError(slot.why, slot.until);
                }
            },
            fetch: this.deps.fetch ?? fetch,
            signal: this.signal,
            now: this.now,
            memo: {
                get: (key) => store.memo(key, this.now()),
                set: (key, value, ttlMs) => store.setMemo(key, value, this.now() + ttlMs),
                drop: (key) => store.dropMemo(key),
            },
        };
    }
}

/** The name that a driver's requests are counted under. */
function poolOf(id: string, driver: XDriver): string {
    return driver.limit.pool ?? id;
}

/** What a driver has left: the requests of its pool, and the later end of its own rest and the pool's. */
function budgetOf(store: XStore, id: string, driver: XDriver, now: number): XBudget {
    const own = store.budget(id, driver.limit, now);
    const pool = store.budget(poolOf(id, driver), driver.limit, now);
    return (own.coolUntil ?? 0) > (pool.coolUntil ?? 0)
        ? { ...pool, coolUntil: own.coolUntil, lastError: own.lastError }
        : pool;
}

export interface XDeepCost {
    driver: string;
    /** The most extra requests that the read sends. */
    requests: number;
    /** Requests the driver may still send now, of `limit.requests` per window. */
    left: number;
    limit: XDriver["limit"];
    /** When all of them are free again, or null when none is used. */
    until: number | null;
}

/** What a deep read of so many posts takes at most. It reads the store only, so nobody is asked anything. */
export function deepCost(
    drivers: Record<string, XDriver>,
    store: XStore,
    { posts, replies, now = Date.now() }: { posts: number; replies: number; now?: number }
): XDeepCost[] {
    return Object.entries(drivers).flatMap(([id, driver]): XDeepCost[] => {
        const requests = posts * (driver.deepRequests?.(replies) ?? 0);

        if (requests === 0) {
            return [];
        }

        const { used, coolUntil, windowEnds } = budgetOf(store, id, driver, now);
        const left = coolUntil ? 0 : Math.max(0, driver.limit.requests - used);
        return [{ driver: id, requests, left, limit: driver.limit, until: coolUntil ?? windowEnds }];
    });
}

export interface XDriverStatus {
    driver: string;
    label: string;
    access: XDriver["access"];
    gives: XDepth;
    ready: XReady;
    budget: XBudget;
    limit: XDriver["limit"];
}

/** What each driver would do now. Give it `XStore.snapshot()`, so that looking changes nothing. */
export function driverStatuses(
    drivers: Record<string, XDriver>,
    store: XStore,
    now = Date.now()
): Promise<XDriverStatus[]> {
    return Promise.all(
        Object.entries(drivers).map(async ([id, driver]) => ({
            driver: id,
            label: driver.label,
            access: driver.access,
            gives: driver.gives,
            ready: await driver.ready(),
            budget: budgetOf(store, id, driver, now),
            limit: driver.limit,
        }))
    );
}
