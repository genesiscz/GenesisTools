import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { arrange, mergeParts, replyCount, type XPart } from "../conversation";
import { graphqlPosts, hasMoreReplies, unavailableReason } from "../parse/graphql";
import { at, list, text } from "../parse/pick";
import type { XRef } from "../ref";
import type { XPost } from "../types";
import {
    defineDriver,
    XBusyError,
    type XDriverContext,
    XGoneError,
    XLoginNeededError,
    XRefusedError,
    type XWant,
} from "./define";
import { GUEST_QUERIES, type GuestQueries, type GuestQuery, QUERY_DOCUMENT, readGuestQueries } from "./guest-queries";
import { askJson, type JsonAnswer } from "./http";

const { log } = logger.scoped("x");

/** The public key of X's own web client: it is in the page every visitor loads, and it names no account. */
const WEB_CLIENT_KEY =
    "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
const API = "https://api.x.com";
const TOKEN_MEMO = "guest.token";
const QUERIES_MEMO = "guest.queries";
/** X keeps a guest token for about three hours. */
const TOKEN_TTL_MS = 2 * 60 * 60_000;
const QUERIES_TTL_MS = 24 * 60 * 60_000;
/** Reasons that a signed-in user can get past; any other reason means the post is gone. */
const LOGIN_REASON = /protected|nsfw|loggedout|age|sensitive/i;

const authorization = `Bearer ${WEB_CLIENT_KEY}`;

/**
 * One guest token serves every process until it ends. A refusal never makes a new one: that would be a way around X's
 * limit, and the other drivers are there for it.
 */
async function guestToken(ctx: XDriverContext): Promise<string> {
    const known = ctx.memo.get(TOKEN_MEMO);

    if (known) {
        return known;
    }

    const { status, body } = await askJson(ctx, `${API}/1.1/guest/activate.json`, {
        method: "POST",
        headers: { authorization },
    });
    const token = text(at(body, "guest_token"));

    if (!token) {
        throw new Error(`X gave no guest token (HTTP ${status})`);
    }

    ctx.memo.set(TOKEN_MEMO, token, TOKEN_TTL_MS);
    return token;
}

function savedQueries(ctx: XDriverContext): GuestQueries | null {
    const saved = ctx.memo.get(QUERIES_MEMO);
    return saved ? readGuestQueries(SafeJSON.parse(saved, { strict: true })) : null;
}

async function refreshQueries(ctx: XDriverContext): Promise<GuestQueries> {
    const { status, body } = await askJson(ctx, QUERY_DOCUMENT);

    if (status !== 200 || body === undefined) {
        throw new Error(`X no longer knows the built-in query ids, and the list of new ones answered HTTP ${status}`);
    }

    const { TweetDetail, TweetResultByRestId } = Object(body);
    ctx.memo.set(QUERIES_MEMO, SafeJSON.stringify({ TweetDetail, TweetResultByRestId }), QUERIES_TTL_MS);
    log.info("read the current query ids of X's web client");
    return readGuestQueries(body);
}

function errorOf(body: unknown): string | null {
    return text(at(list(at(body, "errors"))[0], "message"));
}

/** X answers 404 for a query id it dropped, and 400 with a named feature for a switch it added. */
function isOldQuery({ status, body }: JsonAnswer): boolean {
    return status === 404 || (status === 400 && /feature|variable|query/i.test(errorOf(body) ?? ""));
}

function send(ctx: XDriverContext, token: string, query: GuestQuery, asked: Record<string, unknown>) {
    const url = new URL(`${API}/graphql/${query.id}/${query.name}`);
    url.searchParams.set("variables", SafeJSON.stringify({ ...query.variables, ...asked }));
    url.searchParams.set("features", SafeJSON.stringify(query.features));
    url.searchParams.set("fieldToggles", SafeJSON.stringify(query.fieldToggles));
    return askJson(ctx, url.href, { headers: { authorization, "x-guest-token": token } });
}

async function ask(ctx: XDriverContext, which: keyof GuestQueries, asked: Record<string, unknown>): Promise<unknown> {
    let queries = savedQueries(ctx) ?? GUEST_QUERIES;
    let answer = await send(ctx, await guestToken(ctx), queries[which], asked);

    if (answer.status === 401 || answer.status === 403) {
        // The shared token ended before its time.
        ctx.memo.drop(TOKEN_MEMO);
        answer = await send(ctx, await guestToken(ctx), queries[which], asked);
    }

    if (isOldQuery(answer)) {
        queries = await refreshQueries(ctx);
        answer = await send(ctx, await guestToken(ctx), queries[which], asked);
    }

    if (answer.status !== 200 || !at(answer.body, "data")) {
        throw new Error(`X answered HTTP ${answer.status} to a guest: ${errorOf(answer.body) ?? "no message"}`);
    }

    return answer.body;
}

/** A deep request brought one to three new replies on 2026-12-29, so there is never a reason to send more than replies. */
const MOST_DEEP_REQUESTS = 60;
const DEEP_AT_ONCE = 4;

function deepRequests(replies: number): number {
    return Math.min(replies, MOST_DEEP_REQUESTS);
}

/** The number of requests that the user agreed to is used. */
class DeepEndError extends Error {
    override name = "DeepEndError";
}

/** Replies that X says have answers which are not here yet, the most answered first. */
function unopened(ref: XRef, posts: XPost[], opened: Set<string>): XPost[] {
    const tree = arrange(ref.id, { posts, allReplies: false });
    const here = Map.groupBy(posts, (post) => post.replyTo?.id);
    const waits = (post: XPost) => (post.counts.replies ?? 0) - (here.get(post.id)?.length ?? 0);
    return [...(tree?.thread ?? []), ...(tree?.replies ?? [])]
        .filter((post) => !opened.has(post.id) && waits(post) > 0)
        .sort((a, b) => waits(b) - waits(a));
}

/**
 * X gives a guest no second page of replies, but it opens each reply as a conversation of its own. This walks down
 * those, until there are enough replies, nothing is left to open, or the agreed number of requests is sent.
 */
async function openReplies({ ref, replies }: XWant, first: XPart, ctx: XDriverContext): Promise<XPart> {
    const opened = new Set([ref.id]);
    let part = first;
    let left = deepRequests(replies);
    let agreedUsed = false;
    let stopped: XPart["stopped"];
    const paid: XDriverContext = {
        ...ctx,
        spend: () => {
            if (left === 0) {
                throw new DeepEndError("the agreed number of requests is sent");
            }

            left--;
            ctx.spend();
        },
    };

    while (!agreedUsed && !stopped && replyCount(ref.id, part.posts) < replies) {
        const next = unopened(ref, part.posts, opened).slice(0, DEEP_AT_ONCE);

        if (next.length === 0) {
            break;
        }

        const answers = await Promise.allSettled(
            next.map((post) => ask(paid, "conversation", { focalTweetId: post.id }))
        );
        ctx.signal.throwIfAborted();

        for (const [index, answer] of answers.entries()) {
            opened.add(next[index].id);

            if (answer.status === "fulfilled") {
                part = mergeParts(part, { posts: graphqlPosts(answer.value), allReplies: false });
                continue;
            }

            const { reason } = answer;

            if (reason instanceof DeepEndError) {
                agreedUsed = true;
            } else if (reason instanceof XRefusedError) {
                stopped = reason;
            } else if (reason instanceof XBusyError) {
                // A refusal says more than an empty budget: it starts the rest that every process keeps.
                stopped ??= reason;
            } else {
                log.debug({ error: reason, id: next[index].id }, "one reply could not be opened");
            }
        }
    }

    // Answers to answers count here too, so the number of them never proves that every direct reply was seen.
    return { posts: part.posts, allReplies: first.allReplies, ...(stopped ? { stopped } : {}) };
}

/**
 * X's own web API as a visitor who is not signed in, with no browser. A conversation read gives the post, its parents
 * and the first few replies, and X offers a guest no further page. X's header allows 300 of them per 15 minutes.
 */
export const guest = defineDriver({
    label: "X's own web API as a guest: the post, its parents and the first replies, straight from X",
    access: "anonymous",
    gives: "first-replies",
    limit: { requests: 250, windowMs: 15 * 60_000, parallel: 4 },
    ready: async () => ({ ok: true }),
    deepRequests,
    async read(want, ctx) {
        const { ref, replies, deep } = want;
        const conversation = await ask(ctx, "conversation", { focalTweetId: ref.id });
        const posts = graphqlPosts(conversation);
        const post = posts.find((one) => one.id === ref.id);

        if (post) {
            const got = replyCount(ref.id, posts);
            const all = !hasMoreReplies(conversation) && got >= (post.counts.replies ?? Number.POSITIVE_INFINITY);
            const first = { posts, allReplies: all };
            return deep && !all && got < replies ? openReplies(want, first, ctx) : first;
        }

        // The conversation answer leaves an unreadable post out without a word; the single read says why.
        const single = await ask(ctx, "post", { tweetId: ref.id });
        const alone = graphqlPosts(single);

        if (alone.some((one) => one.id === ref.id)) {
            return { posts: alone, allReplies: false };
        }

        const reason = unavailableReason(single) ?? unavailableReason(conversation);

        if (reason && LOGIN_REASON.test(reason)) {
            throw new XLoginNeededError(`X shows this post only to a signed-in user (${reason})`);
        }

        throw new XGoneError(`X has no such post (${reason ?? "not found"})`);
    },
});
