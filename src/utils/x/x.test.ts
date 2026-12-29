import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { arrange } from "./conversation";
import { defineDriver, type XDriver, type XFetch, XGoneError, XRefusedError } from "./drivers/define";
import { X_HTTP_DRIVERS } from "./drivers/index";
import {
    classicTweet,
    detailAnswer,
    type FakePost,
    fxConversation,
    fxStatus,
    LARGE_FILE,
    signedOutTweet,
    vxStatus,
} from "./fixtures";
import { saveMedia } from "./media";
import { fxPost, fxPosts } from "./parse/fx";
import { graphqlPosts, hasMoreReplies, unavailableReason } from "./parse/graphql";
import { oembedPost } from "./parse/oembed";
import { count, isoTime } from "./parse/pick";
import { vxPost } from "./parse/vx";
import { deepCost, XReader } from "./read";
import { parseXRef } from "./ref";
import { XStore } from "./store";

const folders: string[] = [];
const stores: XStore[] = [];

afterEach(() => {
    for (const store of stores.splice(0)) {
        store.close();
    }

    for (const folder of folders.splice(0)) {
        rmSync(folder, { recursive: true, force: true });
    }
});

function folder(): string {
    const path = mkdtempSync(join(tmpdir(), "x-test-"));
    folders.push(path);
    return path;
}

function storeAt(path = ":memory:"): XStore {
    const store = new XStore(path);
    stores.push(store);
    return store;
}

const json = (value: unknown, init?: ResponseInit) => new Response(SafeJSON.stringify(value), init);

/** A fetch that answers by the first route whose key is in the address, and keeps the addresses it was asked for. */
function web(routes: Record<string, (url: string, init?: RequestInit) => Response>) {
    const asked: string[] = [];
    const fetch: XFetch = async (url, init) => {
        asked.push(url);
        const route = Object.keys(routes).find((key) => url.includes(key));

        if (!route) {
            throw new Error(`the test has no answer for ${url}`);
        }

        return routes[route](url, init);
    };
    return { asked, fetch, count: (part: string) => asked.filter((url) => url.includes(part)).length };
}

const VIDEO_POST: FakePost = {
    id: "100",
    handle: "alice",
    text: "look at this",
    video: true,
    replies: 3,
    replyTo: { id: "99", handle: "bob" },
    quote: { id: "50", handle: "carol" },
};

describe("references and answers", () => {
    test("a post is named by an id or by any link that shows it", () => {
        for (const input of [
            "100",
            "https://x.com/alice/status/100",
            "x.com/alice/status/100?s=20",
            "https://mobile.twitter.com/alice/statuses/100/photo/1",
            "https://fxtwitter.com/alice/status/100",
            "https://x.com/i/web/status/100",
        ]) {
            expect(parseXRef(input)?.id).toBe("100");
        }

        for (const input of ["https://x.com/alice", "https://example.com/alice/status/100", "hello", ""]) {
            expect(parseXRef(input)).toBeNull();
        }
    });

    test("every source gives the same post", () => {
        const fromFx = fxPost(fxStatus(VIDEO_POST));
        const facts = {
            id: "100",
            url: "https://x.com/alice/status/100",
            text: "look at this",
            createdAt: "2026-12-26T18:28:12.000Z",
            replyTo: { id: "99", handle: "bob" },
            quoteId: "50",
        };
        expect(fromFx).toMatchObject({ ...facts, author: { handle: "alice", name: "ALICE", followers: 7 } });
        expect(fromFx?.media[0]).toMatchObject({ type: "video", url: LARGE_FILE, durationSec: 21.6, height: 1080 });

        for (const tweet of [classicTweet(VIDEO_POST), signedOutTweet(VIDEO_POST)]) {
            const [post, ...rest] = graphqlPosts(detailAnswer([tweet]));
            expect(rest).toEqual([]);
            expect(post).toMatchObject({ ...facts, counts: fromFx?.counts, quote: { id: "50", text: "post 50" } });
            expect(post.media[0]).toMatchObject({ url: LARGE_FILE, durationSec: 21.6 });
            expect(post.media[0].variants).toHaveLength(4);
        }

        const fromVx = vxPost(vxStatus(VIDEO_POST));
        expect(fromVx).toMatchObject({ ...facts, quoteId: null, quote: { id: "50" } });
        expect(fromVx?.media[0].url).toBe(LARGE_FILE);
    });

    test("the embed door gives the author and the text", () => {
        const html =
            '<blockquote><p lang="en">a &amp; b<br>c <a href="https://t.co/x">link</a></p>&mdash; Alice</blockquote>';
        const post = oembedPost("100", { html, author_name: "Alice", author_url: "https://x.com/alice" });
        expect(post).toMatchObject({ text: "a & b\nc link", author: { handle: "alice", name: "Alice" } });
        expect(oembedPost("100", { error: "no" })).toBeNull();
    });

    test("X's rows that are no part of the conversation are left out, and a hidden post says why", () => {
        const answer = detailAnswer([classicTweet(VIDEO_POST)], { more: true });
        expect(graphqlPosts(answer).map((post) => post.id)).toEqual(["100"]);
        expect(hasMoreReplies(answer)).toBe(true);
        expect(hasMoreReplies(detailAnswer([]))).toBe(false);
        const hidden = { data: { tweetResult: { result: { __typename: "TweetUnavailable", reason: "Protected" } } } };
        expect(unavailableReason(hidden)).toBe("Protected");
    });

    test("a number or a time that cannot be one is left out and does not break the post", () => {
        expect([count("123"), count("9".repeat(400)), count(Number.NaN), count("x")]).toEqual([123, null, null, null]);
        expect([isoTime(1e16), isoTime("no date"), isoTime(null)]).toEqual([null, null, null]);
    });

    test("posts are sorted into parents, the author's thread and replies", () => {
        const root = { id: "1", handle: "bob" };
        const post = { id: "3", handle: "alice", replyTo: { id: "2", handle: "carol" }, replies: 2 };
        const posts = fxPosts(
            fxConversation(post, {
                thread: [root, { id: "2", handle: "carol", replyTo: root }, post],
                replies: [
                    { id: "4", handle: "alice", replyTo: post },
                    { id: "5", handle: "alice", replyTo: { id: "4", handle: "alice" } },
                    { id: "6", handle: "dave", replyTo: post },
                    { id: "7", handle: "alice", replyTo: { id: "6", handle: "dave" } },
                ],
            })
        );
        const tree = arrange("3", { posts, allReplies: true });
        expect(tree?.parents.map((one) => one.id)).toEqual(["1", "2"]);
        expect(tree?.thread.map((one) => one.id)).toEqual(["4", "5"]);
        expect(tree?.replies.map((one) => one.id)).toEqual(["6", "7"]);
        expect(tree?.coverage).toEqual({ parents: true, replies: true, repliesReported: 2 });

        const cut = arrange("3", { posts: posts.filter((one) => one.id !== "1"), allReplies: false });
        expect(cut?.parents.map((one) => one.id)).toEqual(["2"]);
        expect(cut?.coverage).toMatchObject({ parents: false, replies: false });
        expect(arrange("9", { posts, allReplies: true })).toBeNull();
    });
});

const guestRoutes = (id: string, replies = 100) => ({
    "guest/activate": () => json({ guest_token: "token-1" }),
    "/TweetDetail": () =>
        json(
            detailAnswer([
                classicTweet({ id, handle: "alice", replies }),
                classicTweet({ id: `${id}1`, handle: "bob", replyTo: { id, handle: "alice" } }),
            ])
        ),
});

describe("the ladder", () => {
    test("pages of replies are read until there are enough, and a repeated question sends nothing", async () => {
        const page = (from: number, cursor?: string) =>
            fxConversation(
                { id: "1", handle: "alice", replies: 9 },
                {
                    cursor,
                    replies: [from, from + 1].map((n) => ({
                        id: String(n),
                        handle: "bob",
                        replyTo: { id: "1", handle: "alice" },
                    })),
                }
            );
        const net = web({
            "cursor=b": () => json(page(30)),
            "cursor=a": () => json(page(20, "b")),
            fxtwitter: () => json(page(10, "a")),
        });
        const reader = new XReader({ drivers: X_HTTP_DRIVERS, store: storeAt(), fetch: net.fetch });

        const some = await reader.read("1", { replies: 3 });
        expect(net.asked).toHaveLength(2);
        expect(some.replies.map((reply) => reply.id)).toEqual(["10", "11", "20"]);
        expect(some.coverage.replies).toBe(false);
        expect(some.drivers).toEqual(["fx"]);

        expect(await reader.read("1", { replies: 2 })).toMatchObject({ cached: true });
        expect(net.asked).toHaveLength(2);

        const all = await reader.read("1", { replies: 50 });
        expect(net.asked).toHaveLength(5);
        expect(all.replies).toHaveLength(6);
        expect(all.coverage.replies).toBe(true);
        await reader.read("1", { fresh: true, replies: 0 });
        expect(net.asked).toHaveLength(6);
    });

    const answers = (ids: number[], to = "3") =>
        ids.map((id) => ({ id: String(id), handle: "bob", replyTo: { id: to, handle: "alice" } }));

    test("parents are not taken for replies", async () => {
        const root = { id: "1", handle: "carol" };
        const post = { id: "3", handle: "alice", replyTo: root, replies: 1 };
        const net = web({
            "cursor=a": () => json(fxConversation(post, { replies: answers([4]) })),
            fxtwitter: () => json(fxConversation(post, { thread: [root, post], cursor: "a" })),
        });
        const reader = new XReader({ drivers: X_HTTP_DRIVERS, store: storeAt(), fetch: net.fetch });
        expect((await reader.read("3", { replies: 1 })).replies.map((one) => one.id)).toEqual(["4"]);

        const detail = detailAnswer([classicTweet(root), classicTweet(post)]);
        const guestNet = web({ ...guestRoutes("3"), "/TweetDetail": () => json(detail) });
        const guest = new XReader({ drivers: X_HTTP_DRIVERS, store: storeAt(), fetch: guestNet.fetch });
        expect((await guest.read("3", { driver: "guest" })).coverage).toMatchObject({ parents: true, replies: false });
    });

    test("a page that repeats itself ends the reading and proves nothing about the rest", async () => {
        const page = fxConversation({ id: "3", handle: "alice", replies: 9 }, { replies: answers([4]), cursor: "a" });
        const net = web({ fxtwitter: () => json(page) });
        const reader = new XReader({ drivers: { fx: X_HTTP_DRIVERS.fx }, store: storeAt(), fetch: net.fetch });
        const { coverage, replies } = await reader.read("3");
        expect(replies).toHaveLength(1);
        expect(coverage.replies).toBe(false);
        expect(net.asked).toHaveLength(2);
    });

    test("a refusal in the middle keeps the replies, rests the driver and lets the next one go on", async () => {
        const post = { id: "3", handle: "alice", replies: 9 };
        const net = web({
            "cursor=a": () => json({}, { status: 429 }),
            fxtwitter: () => json(fxConversation(post, { replies: answers([4]), cursor: "a" })),
        });
        const next = pool("next", {
            async read() {
                return { posts: fxPosts(fxConversation(post, { replies: answers([4, 5]) })), allReplies: true };
            },
        });
        const store = storeAt();
        const drivers = { fx: X_HTTP_DRIVERS.fx, vx: X_HTTP_DRIVERS.vx, next: next.driver };
        const result = await new XReader({ drivers, store, fetch: net.fetch }).read("3");
        expect(result.drivers).toEqual(["fx", "next"]);
        expect(result.replies.map((one) => one.id)).toEqual(["4", "5"]);
        expect(result.skipped).toMatchObject([{ driver: "fx", reason: expect.stringContaining("HTTP 429") }]);
        expect(store.budget("fx", drivers.fx.limit, Date.now()).coolUntil).toBeGreaterThan(Date.now());
    });

    test("a refused driver rests for every process, and the next pool answers", async () => {
        const path = join(folder(), "x.db");
        let clock = Date.parse("2026-12-29T12:00:00Z");
        const now = () => clock;
        let open = false;
        const net = web({
            fxtwitter: () =>
                open
                    ? json(fxConversation({ id: "2", handle: "alice" }))
                    : json({ code: 429 }, { status: 429, headers: { "retry-after": "120" } }),
            ...guestRoutes("2"),
        });
        const first = new XReader({ drivers: X_HTTP_DRIVERS, store: storeAt(path), fetch: net.fetch, now });
        const conversation = await first.read("2");
        expect(conversation.drivers).toEqual(["guest"]);
        expect(conversation.replies.map((reply) => reply.id)).toEqual(["21"]);
        expect(conversation.coverage).toMatchObject({ replies: false, repliesReported: 100 });
        expect(conversation.skipped[0]).toMatchObject({ driver: "fx", reason: expect.stringContaining("HTTP 429") });

        const second = new XReader({ drivers: X_HTTP_DRIVERS, store: storeAt(path), fetch: net.fetch, now });
        await second.read("2", { fresh: true });
        expect(net.count("fxtwitter")).toBe(1);
        expect(net.count("activate")).toBe(1);

        clock += 121_000;
        open = true;
        expect((await second.read("2", { fresh: true })).drivers).toEqual(["fx"]);
    });

    const pool = (id: string, extra: Partial<XDriver> = {}) => {
        const asked: string[] = [];
        const driver = defineDriver({
            label: id,
            access: "anonymous",
            gives: "all-replies",
            limit: { requests: 100, windowMs: 60_000, parallel: 5 },
            ready: async () => ({ ok: true }),
            async read({ ref }, ctx) {
                ctx.spend();
                asked.push(ref.id);
                return { posts: fxPosts(fxConversation({ id: ref.id, handle: "alice" })), allReplies: true };
            },
            ...extra,
        });
        return { driver, asked };
    };

    test("a batch that uses up one budget goes on with the next pool", async () => {
        const small = pool("small", { limit: { requests: 2, windowMs: 60_000, parallel: 1 } });
        const large = pool("large");
        const reader = new XReader({ drivers: { small: small.driver, large: large.driver }, store: storeAt() });
        const outcomes = await reader.readMany(["1", "2", "3", "4", "5", "nonsense"]);
        expect(small.asked).toHaveLength(2);
        expect(large.asked).toHaveLength(3);
        expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true, true, true, true, false]);
        expect(outcomes[5]).toMatchObject({ ref: "nonsense", error: expect.stringContaining("is no X post") });
    });

    test("when every pool is used up, the read waits for the first one that opens", async () => {
        const only = pool("only", { limit: { requests: 1, windowMs: 80, parallel: 1 } });
        const reader = new XReader({ drivers: { only: only.driver }, store: storeAt() });
        await reader.read("1");
        expect((await reader.read("2")).post.id).toBe("2");
        const hasty = new XReader({ drivers: { only: only.driver }, store: storeAt(), waitMs: 0 });
        await hasty.read("3");
        await expect(hasty.read("4")).rejects.toThrow(/budget of 1 is used up/);
    });

    test("a private post goes straight to the drivers with an account, and only when those are allowed", async () => {
        const net = web({ fxtwitter: () => json({ code: 401, message: "private" }, { status: 401 }) });
        const mine = pool("mine", { access: "account" });
        const drivers = { ...X_HTTP_DRIVERS, mine: mine.driver };
        const reader = new XReader({ drivers, store: storeAt(), fetch: net.fetch });
        await expect(reader.read("3", { account: false })).rejects.toThrow(/private.*switched off/);
        expect((await reader.read("3")).drivers).toEqual(["mine"]);
        expect(net.asked.every((url) => url.includes("fxtwitter"))).toBe(true);
        // What an account read is not handed to a caller that asked for no account.
        await expect(reader.read("3", { account: false })).rejects.toThrow(/private/);
    });

    test("a post that two sources do not know is gone, and no account is asked for it", async () => {
        const gone = { read: () => Promise.reject(new XGoneError("no such post")) };
        const mine = pool("mine", { access: "account" });
        const drivers = { a: pool("a", gone).driver, b: pool("b", gone).driver, mine: mine.driver };
        const reader = new XReader({ drivers, store: storeAt() });
        await expect(reader.read("4")).rejects.toThrow(/does not exist or is not public/);
        expect(mine.asked).toEqual([]);
    });

    test("sources that cannot tell a private post from none do not keep an account from it", async () => {
        const unsure = { read: () => Promise.reject(new XGoneError("no such post", false)) };
        const busy = { read: () => Promise.reject(new XRefusedError("refused", Date.now() + 3_600_000)) };
        const mine = pool("mine", { access: "account" });
        const drivers = {
            fx: pool("fx", busy).driver,
            vx: pool("vx", unsure).driver,
            oembed: pool("oembed", unsure).driver,
            mine: mine.driver,
        };
        const reader = new XReader({ drivers, store: storeAt() });
        expect((await reader.read("4")).drivers).toEqual(["mine"]);
        await expect(reader.read("5", { account: false })).rejects.toThrow(/could not be read/);
    });

    test("a cancelled batch throws, and a driver that does not close loses no answer", async () => {
        const stuck = pool("stuck", { close: () => Promise.reject(new Error("stuck")) });
        const reader = new XReader({ drivers: { stuck: stuck.driver }, store: storeAt() });
        expect((await reader.read("1")).post.id).toBe("1");
        await reader.close();
        const cancelled = new XReader({
            drivers: { stuck: stuck.driver },
            store: storeAt(),
            signal: AbortSignal.abort(new Error("cancelled")),
        });
        await expect(cancelled.readMany(["1", "2"])).rejects.toThrow("cancelled");
    });

    test("when only the text door is open, the answer says that media may be missing", async () => {
        const html = "<blockquote><p>hello</p></blockquote>";
        const net = web({ oembed: () => json({ html, author_name: "Alice", author_url: "https://x.com/alice" }) });
        const closed = () => Promise.reject(new Error("closed"));
        const drivers = { fx: pool("fx", { read: closed }).driver, oembed: X_HTTP_DRIVERS.oembed };
        const reader = new XReader({ drivers, store: storeAt(), fetch: net.fetch });
        const { post, coverage, skipped } = await reader.read("6");
        expect(post.text).toBe("hello");
        expect(coverage.media).toBe(false);
        expect(skipped).toEqual([{ driver: "fx", reason: "closed", fix: null }]);
        // Kept, it would hide the media for ten minutes after the other doors open again.
        expect((await reader.read("6")).cached).toBe(false);
    });

    test("a driver that adds nothing is not asked", async () => {
        const post = pool("post", { gives: "post" });
        const net = web({ fxtwitter: () => json(fxConversation({ id: "5", handle: "alice" })) });
        const drivers = { fx: X_HTTP_DRIVERS.fx, post: post.driver };
        const reader = new XReader({ drivers, store: storeAt(), fetch: net.fetch });
        expect((await reader.read("5")).skipped).toEqual([]);
        expect(post.asked).toEqual([]);
    });
});

describe("the guest driver", () => {
    const drivers = { guest: X_HTTP_DRIVERS.guest };

    test("a token that ended is replaced once, and a refusal never makes a new one", async () => {
        let token = 0;
        let refuse = false;
        const net = web({
            ...guestRoutes("7"),
            "guest/activate": () => json({ guest_token: `token-${++token}` }),
            "/TweetDetail": (_url, init) => {
                if (refuse) {
                    return json({}, { status: 429, headers: { "x-rate-limit-reset": "4102444800" } });
                }

                const sent = new Headers(init?.headers).get("x-guest-token");
                return sent === "token-1"
                    ? json({ errors: [{}] }, { status: 403 })
                    : guestRoutes("7")["/TweetDetail"]();
            },
        });
        const store = storeAt();
        const reader = new XReader({ drivers, store, fetch: net.fetch, waitMs: 0 });
        expect((await reader.read("7")).post.id).toBe("7");
        expect(token).toBe(2);
        refuse = true;
        await expect(reader.read("7", { fresh: true })).rejects.toThrow(/HTTP 429/);
        await expect(reader.read("7", { fresh: true })).rejects.toThrow(/HTTP 429/);
        expect(token).toBe(2);
        expect(net.count("/TweetDetail")).toBe(3);
    });

    test("a query id that X dropped is looked up, and the new one is kept", async () => {
        const net = web({
            ...guestRoutes("8"),
            "twitter-openapi": () => json({ TweetDetail: { queryId: "newQueryId123", features: { a: true } } }),
            "/TweetDetail": (url) =>
                url.includes("newQueryId123") ? guestRoutes("8")["/TweetDetail"]() : json({}, { status: 404 }),
        });
        const store = storeAt();
        const reader = new XReader({ drivers, store, fetch: net.fetch });
        expect((await reader.read("8")).post.id).toBe("8");
        await reader.read("8", { fresh: true });
        expect(net.count("twitter-openapi")).toBe(1);
        expect(net.count("/TweetDetail")).toBe(3);
    });
});

describe("a deep read", () => {
    /** A post with two replies; an answered reply has `width` more answers, which only its own conversation gives. */
    function endless({ refuseAfter = Number.POSITIVE_INFINITY, width = 1 } = {}) {
        let opened = 0;
        return web({
            ...guestRoutes("1"),
            "/TweetDetail": (url) => {
                const id = /focalTweetId%22%3A%22(\d+)/.exec(url)?.[1] ?? "";

                if (id === "1") {
                    return json(
                        detailAnswer([
                            classicTweet({ id: "1", handle: "alice", replies: 900 }),
                            classicTweet({
                                id: "10",
                                handle: "bob",
                                replies: 5,
                                replyTo: { id: "1", handle: "alice" },
                            }),
                            classicTweet({ id: "20", handle: "carol", replyTo: { id: "1", handle: "alice" } }),
                        ])
                    );
                }

                if (++opened > refuseAfter) {
                    return json({}, { status: 429 });
                }

                const answers = Array.from({ length: width }, (_, index) =>
                    classicTweet({
                        id: `${id}${index + 1}`,
                        handle: "dave",
                        replies: 5,
                        replyTo: { id, handle: "bob" },
                    })
                );
                return json(detailAnswer(answers));
            },
        });
    }

    const drivers = { guest: X_HTTP_DRIVERS.guest };

    test("opens the answered replies until there are enough, and only when it was asked for", async () => {
        const net = endless();
        const reader = new XReader({ drivers, store: storeAt(), fetch: net.fetch });
        expect((await reader.read("1", { replies: 5 })).replies).toHaveLength(2);
        expect(net.count("/TweetDetail")).toBe(1);

        // What the plain read left in the store is not enough for a deep one.
        const deep = await reader.read("1", { replies: 5, deep: true });
        expect(deep.replies.map((reply) => reply.id)).toEqual(["10", "20", "101", "1011", "10111"]);
        expect(deep.coverage.replies).toBe(false);
        // The reply without answers was never opened.
        expect(net.count("focalTweetId%22%3A%2220%22")).toBe(0);
        expect(net.count("/TweetDetail")).toBe(5);
    });

    test("never sends more than the number that the user agreed to", async () => {
        const net = endless();
        const store = storeAt();
        const [cost] = deepCost(drivers, store, { posts: 2, replies: 400 });
        expect(cost).toMatchObject({ driver: "guest", requests: 120, left: 250, until: null });

        const reader = new XReader({ drivers, store, fetch: net.fetch });
        const { replies } = await reader.read("1", { replies: 400, deep: true });
        expect(replies).toHaveLength(62);
        // One read of the post itself, and 60 for its replies.
        expect(net.count("/TweetDetail")).toBe(61);
        expect(deepCost(drivers, store, { posts: 1, replies: 400 })[0]).toMatchObject({ requests: 60, left: 188 });
    });

    test("a refusal on the way keeps what is there, and rests the driver", async () => {
        const store = storeAt();
        const reader = new XReader({ drivers, store, fetch: endless({ refuseAfter: 2 }).fetch });
        const { replies, skipped } = await reader.read("1", { replies: 50, deep: true });
        expect(replies.map((reply) => reply.id)).toEqual(["10", "20", "101", "1011"]);
        expect(skipped).toMatchObject([{ driver: "guest", reason: expect.stringContaining("HTTP 429") }]);
        expect(deepCost(drivers, store, { posts: 1, replies: 50 })[0].left).toBe(0);
    });

    test("a refusal counts also when the agreed number ends with the same requests", async () => {
        const store = storeAt();
        const net = endless({ width: 2, refuseAfter: 59 });
        const reader = new XReader({ drivers, store, fetch: net.fetch });
        const { skipped } = await reader.read("1", { replies: 400, deep: true });
        expect(net.count("/TweetDetail")).toBe(61);
        expect(skipped).toMatchObject([{ driver: "guest", reason: expect.stringContaining("HTTP 429") }]);
        expect(deepCost(drivers, store, { posts: 1, replies: 50 })[0].left).toBe(0);
    });
});

describe("drivers of one account", () => {
    const limit = { requests: 2, windowMs: 60_000, parallel: 1, pool: "account" };
    const access = "account";
    const ready: XDriver["ready"] = async () => ({ ok: true });

    test("share their budget and a refusal, but not a failure of one browser", async () => {
        const store = storeAt();
        const post = { posts: fxPosts(fxConversation({ id: "1", handle: "alice" })), allReplies: true };
        let refuse = false;
        const read: XDriver["read"] = async (_want, ctx) => {
            ctx.spend();

            if (refuse) {
                throw new XRefusedError("too fast");
            }

            return post;
        };
        const drivers: Record<string, XDriver> = {
            one: { label: "one", access, gives: "all-replies", limit, ready, read },
            two: { label: "two", access, gives: "all-replies", limit, ready, read },
        };
        let now = 1_000_000;
        const reader = new XReader({ drivers, store, now: () => now, waitMs: 0 });
        await reader.read("1", { driver: "one" });
        await reader.read("1", { driver: "two" });
        await expect(reader.read("1", { driver: "one" })).rejects.toThrow(/budget of 2 is used up/);

        now += 60_000;
        refuse = true;
        await expect(reader.read("1", { driver: "one" })).rejects.toThrow(/too fast/);
        await expect(reader.read("1", { driver: "two" })).rejects.toThrow(/too fast/);

        now += 30 * 60_000;
        refuse = false;
        for (let i = 0; i < 3; i++) {
            store.stumbled("one", "its window is closed", now);
        }

        await expect(reader.read("1", { driver: "one" })).rejects.toThrow(/its window is closed/);
        expect((await reader.read("1", { driver: "two" })).post.id).toBe("1");
    });
});

describe("the store", () => {
    const limit = { requests: 2, windowMs: 1000, parallel: 1 };

    test("two processes share one budget and one cooldown, and refusals rest longer each time", () => {
        const path = join(folder(), "x.db");
        const [a, b] = [storeAt(path), storeAt(path)];
        expect(a.spend("fx", limit, 1000)).toEqual({ ok: true });
        expect(b.spend("fx", limit, 1100)).toEqual({ ok: true });
        expect(a.spend("fx", limit, 1200)).toMatchObject({ ok: false, until: 2000 });
        expect(b.spend("fx", limit, 2001)).toEqual({ ok: true });

        const refusal = { message: "no", until: null };
        expect(a.refused("fx", refusal, 10_000)).toBe(70_000);
        expect(b.spend("fx", limit, 60_000)).toMatchObject({ ok: false, until: 70_000, why: "no" });
        expect(b.refused("fx", refusal, 80_000)).toBe(200_000);
        a.answered("fx");
        expect(a.refused("fx", refusal, 300_000)).toBe(360_000);
    });

    test("the end that a source names counts, and a failure that comes later does not shorten it", () => {
        const store = storeAt();
        const halfHour = 30 * 60_000;
        expect(store.refused("fx", { message: "no", until: halfHour }, 0)).toBe(halfHour);
        store.stumbled("fx", "broken", 10);
        store.stumbled("fx", "broken", 10);
        expect(store.spend("fx", limit, 20)).toMatchObject({ ok: false, until: halfHour });
        expect(store.refused("vx", { message: "no", until: 4_102_444_800_000 }, 0)).toBe(24 * 60 * 60_000);
    });

    test("only its owner can read the file and the two files beside it", () => {
        const path = join(folder(), "x.db");
        storeAt(path).setMemo("a", "b", 1);
        const modes = ["", "-wal", "-shm"].map((end) => statSync(`${path}${end}`).mode & 0o777);
        expect(modes).toEqual([0o600, 0o600, 0o600]);
    });

    test("a snapshot knows what the file knows, and nothing that it does reaches the file", () => {
        const path = join(folder(), "x.db");
        expect(XStore.snapshot(path).budget("fx", limit, 0).used).toBe(0);
        expect(existsSync(path)).toBe(false);
        const store = storeAt(path);
        store.spend("fx", limit, 1000);
        const copy = XStore.snapshot(path);
        stores.push(copy);
        expect(copy.spend("fx", limit, 1100)).toEqual({ ok: true });
        expect(copy.spend("fx", limit, 1200)).toMatchObject({ ok: false });
        expect(store.budget("fx", limit, 1300).used).toBe(1);
    });

    test("one failure is no reason to rest, three in a row are", () => {
        const store = storeAt();
        store.stumbled("vx", "broken", 0);
        store.stumbled("vx", "broken", 0);
        expect(store.spend("vx", limit, 1)).toEqual({ ok: true });
        store.stumbled("vx", "broken", 10);
        expect(store.spend("vx", limit, 11)).toMatchObject({ ok: false, why: "broken" });
    });
});

describe("media", () => {
    const conversationOf = async (post: FakePost) => {
        const net = web({ fxtwitter: () => json(fxConversation(post)) });
        return new XReader({ drivers: X_HTTP_DRIVERS, store: storeAt(), fetch: net.fetch }).read(post.id);
    };

    test("the best mp4 and the photo of the post and its quote are saved, and not loaded twice", async () => {
        const dir = folder();
        const conversation = await conversationOf({
            ...VIDEO_POST,
            replyTo: undefined,
            quote: { id: "50", handle: "carol", photo: true },
        });
        const net = web({ twimg: () => new Response("bytes") });
        const { files, failed } = await saveMedia(conversation, { dir, fetch: net.fetch });
        expect(failed).toEqual([]);
        expect(files.map((file) => [file.path, file.url, file.via])).toEqual([
            [join(dir, "alice-100-1.mp4"), LARGE_FILE, "direct"],
            [join(dir, "carol-50-1.jpg"), "https://pbs.twimg.com/media/A.jpg?name=orig", "direct"],
        ]);
        expect(files[0].bytes).toBe(5);

        const again = await saveMedia(conversation, { dir, fetch: net.fetch });
        expect(again.files.map((file) => file.via)).toEqual(["present", "present"]);
        expect(net.asked).toHaveLength(2);

        const small = await saveMedia(conversation, { dir, fetch: net.fetch, maxHeight: 720 });
        expect(small.files[0]).toMatchObject({ height: 720, path: join(dir, "alice-100-1-720p.mp4"), via: "direct" });
    });

    test("a name from outside cannot leave the folder, and a file is named by the height it has", async () => {
        const dir = folder();
        const net = web({ twimg: () => new Response("bytes") });
        const outside = await conversationOf({ id: "11", handle: "../../evil", video: true });
        const [a, b] = await Promise.all([
            saveMedia(outside, { dir, fetch: net.fetch, maxHeight: 100 }),
            saveMedia(outside, { dir, fetch: net.fetch, maxHeight: 100 }),
        ]);
        expect([...a.failed, ...b.failed]).toEqual([]);
        expect(readdirSync(dir)).toEqual(["______evil-11-1-270p.mp4"]);
    });

    test("a video that does not load directly goes to yt-dlp, and a cut download leaves no file", async () => {
        const dir = folder();
        const conversation = await conversationOf({ id: "9", handle: "alice", video: true });
        const cut = web({ twimg: () => new Response("half", { headers: { "content-length": "9" } }) });
        const commands: string[][] = [];
        const { files } = await saveMedia(conversation, {
            dir,
            fetch: cut.fetch,
            run: async (command) => {
                commands.push(command);
                expect(existsSync(join(dir, "alice-9-1.mp4"))).toBe(false);
                await Bun.write(command[command.indexOf("--output") + 1], "whole video");
            },
        });
        expect(files[0]).toMatchObject({ via: "yt-dlp", bytes: 11 });
        expect(commands[0].at(-1)).toBe("https://x.com/alice/status/9");

        const broken = await saveMedia(await conversationOf({ id: "10", handle: "alice", video: true }), {
            dir,
            fetch: cut.fetch,
            run: () => Promise.reject(new Error("yt-dlp could not start")),
        });
        expect(broken).toMatchObject({ files: [], failed: [{ postId: "10", error: "yt-dlp could not start" }] });
        expect(readdirSync(dir)).toEqual(["alice-9-1.mp4"]);
    });
});
