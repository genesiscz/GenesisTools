import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { XBusyError, type XConversation, XReader, XStore } from "@genesiscz/utils/x";
import { classicTweet, detailAnswer, type FakePost, fxConversation } from "@genesiscz/utils/x/fixtures";
import { toolGroup } from "../mcp/genesis-tools";
import { xApi } from "./api";
import { readStatusPage, type StatusPage } from "./browser/read-page";
import { X_DRIVER_IDS, X_DRIVERS } from "./drivers";
import { answerOf, renderConversation } from "./render";

type Listener = Parameters<StatusPage["on"]>[0];

/** Plays X's page: it sends the first answer after the navigation and one more for each scroll. */
function playPage(answers: object[], { signedIn = true, status = 200 }: { signedIn?: boolean; status?: number } = {}) {
    const listeners = new Set<Listener>();
    let next = 0;

    const send = () => {
        const id = String(next);

        if (next >= answers.length) {
            return;
        }

        next++;
        const url = "https://x.com/i/api/graphql/abc123/TweetDetail?variables=1";
        queueMicrotask(() => {
            for (const listener of listeners) {
                listener("Network.responseReceived", { requestId: id, response: { url, status, headers: {} } });
                listener("Network.loadingFinished", { requestId: id });
            }
        });
    };

    const page: StatusPage = {
        on: (listener) => void listeners.add(listener),
        off: (listener) => void listeners.delete(listener),
        navigate: async () => {
            send();
            return {};
        },
        evaluate: async (source) => {
            if (source.includes("scrollTo")) {
                send();
                return undefined;
            }

            return signedIn;
        },
        responseBody: async (id) => ({ body: SafeJSON.stringify(answers[Number(id)]) }),
    };
    return { page, sent: () => next, listeners };
}

const ROOT: FakePost = { id: "1", handle: "alice", replies: 90 };
const reply = (id: number) => classicTweet({ id: String(id), handle: "bob", replyTo: { id: "1", handle: "alice" } });
const PAGES = [
    detailAnswer([classicTweet(ROOT), reply(10), reply(11)], { more: true }),
    detailAnswer([reply(12), reply(13)], { more: true }),
    detailAnswer([reply(14)]),
];
const signIn = { message: "not signed in", fix: "sign in" };

function options(replies: number, spend: () => void = () => {}) {
    return {
        ref: { id: "1", handle: null },
        replies,
        ctx: { spend, signal: new AbortController().signal, now: Date.now },
        signIn,
        firstAnswerMs: 200,
        nextAnswerMs: 50,
    };
}

describe("reading X's own page", () => {
    test("it scrolls until there are enough replies, or until X has no more", async () => {
        const some = playPage(PAGES);
        const part = await readStatusPage(some.page, options(3));
        expect(part.posts.map((post) => post.id)).toEqual(["1", "10", "11", "12", "13"]);
        expect(part.allReplies).toBe(false);
        expect(some.sent()).toBe(2);
        expect(some.listeners.size).toBe(0);

        const all = await readStatusPage(playPage(PAGES).page, options(50));
        expect(all.posts).toHaveLength(6);
        expect(all.allReplies).toBe(true);
    });

    test("a budget that ends in the middle keeps what was read", async () => {
        let left = 2;
        const played = playPage(PAGES);
        const part = await readStatusPage(
            played.page,
            options(50, () => {
                if (left-- === 0) {
                    throw new XBusyError("used up", 1);
                }
            })
        );
        expect(part.posts).toHaveLength(5);
        expect(part.allReplies).toBe(false);
    });

    test("a browser that is not signed in, a refusal and a silent page each say so", async () => {
        await expect(readStatusPage(playPage(PAGES, { signedIn: false }).page, options(1))).rejects.toMatchObject({
            name: "XNotReadyError",
            fix: "sign in",
        });
        await expect(readStatusPage(playPage(PAGES, { status: 429 }).page, options(1))).rejects.toMatchObject({
            name: "XRefusedError",
        });
        await expect(readStatusPage(playPage([]).page, options(1))).rejects.toThrow(/gave no post/);
        const hidden = { data: { tweetResult: { result: { __typename: "TweetUnavailable", reason: "Protected" } } } };
        await expect(
            readStatusPage(playPage([hidden], { signedIn: false }).page, { ...options(1), signIn: undefined })
        ).rejects.toMatchObject({ name: "XLoginNeededError" });
    });
});

describe("the doors", () => {
    test("every driver can be named, in the order they are asked", () => {
        expect(Object.keys(X_DRIVERS)).toEqual([...X_DRIVER_IDS]);
    });

    test("the MCP tools are the methods of the API, and only the one that writes files is no read", () => {
        const { entries } = toolGroup();
        expect(Object.keys(entries)).toEqual(xApi.methods.map((method) => `x_${method.name}`));
        expect(Object.entries(entries).filter(([, entry]) => !entry.annotations?.readOnlyHint)).toMatchObject([
            ["x_media", {}],
        ]);
    });

    async function conversation(): Promise<XConversation> {
        const store = new XStore(":memory:");
        const alice = { id: "1", handle: "alice" };
        const bob = { id: "10", handle: "bob", text: "first\nsecond line", replyTo: alice };
        const answer = fxConversation(
            { ...ROOT, video: true, quote: { id: "50", handle: "carol" } },
            {
                cursor: "more",
                replies: [bob, { id: "11", handle: "alice", text: "thanks", replyTo: { id: "10", handle: "bob" } }],
            }
        );
        const reader = new XReader({
            drivers: { fx: X_DRIVERS.fx },
            store,
            fetch: async () => new Response(SafeJSON.stringify(answer)),
        });

        try {
            return await reader.read("1", { replies: 2 });
        } finally {
            store.close();
        }
    }

    test("the text shows the quote, the video and each reply under what it answers", async () => {
        const text = renderConversation(await conversation());
        expect(text).toContain("[video 1920x1080, 21.6 s] https://video.twimg.com/");
        expect(text).toContain("> quotes @carol");
        expect(text).toContain("## Replies (2 read, X counts 90; there are more)");
        expect(text).toMatch(/\n- @bob.*id 10\n {2}first\n {2}second line\n {2}- @alice.*id 11\n {4}thanks/);
        expect(text).toEndWith("Read by fx.");
    });

    test("an answer with one good and one bad post is not an error for an MCP client, but the CLI fails", async () => {
        const bad = {
            ref: "2",
            ok: false,
            error: "gone",
            skipped: [{ driver: "profile", reason: "nobody signed in", fix: "tools x login" }],
        };
        const good = { ref: "1", ok: true, conversation: await conversation() };
        expect(answerOf("read", { posts: [good, bad] })).toMatchObject({ failed: true, empty: false });
        const { text, empty } = answerOf("read", { posts: [bad] });
        expect(empty).toBe(true);
        expect(text).toContain("profile: tools x login");
    });
});
