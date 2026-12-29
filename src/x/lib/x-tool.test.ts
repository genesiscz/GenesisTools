import { describe, expect, test } from "bun:test";
import { videoApi } from "@app/video/lib/api";
import { SafeJSON } from "@genesiscz/utils/json";
import { XBusyError, type XConversation, XReader, XStore } from "@genesiscz/utils/x";
import { classicTweet, detailAnswer, type FakePost, fxConversation } from "@genesiscz/utils/x/fixtures";
import { toolGroup } from "../mcp/genesis-tools";
import { xApi, xCalls } from "./api";
import { readStatusPage } from "./browser/read-page";
import { BrowserSession } from "./browser/session";
import { type DevToolsTab, devToolsPage } from "./browser/status-page";
import { deepWarning } from "./deep";
import { X_DRIVER_IDS, X_DRIVERS } from "./drivers";
import { answerOf, renderConversation } from "./render";
import { driverRow } from "./status";

type Listener = Parameters<DevToolsTab["on"]>[0];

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

    const tab: DevToolsTab = {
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
    return { page: devToolsPage(tab), sent: () => next, listeners };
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

    test("parents do not count as replies", async () => {
        const post = { id: "1", handle: "alice", replies: 90, replyTo: { id: "0", handle: "carol" } };
        const first = detailAnswer([classicTweet({ id: "0", handle: "carol" }), classicTweet(post)], { more: true });
        const part = await readStatusPage(playPage([first, ...PAGES.slice(1)]).page, options(1));
        expect(part.posts.map((one) => one.id)).toEqual(["0", "1", "12", "13"]);
    });

    test("a new read joins the browser only after the last close gave it up", async () => {
        const order: string[] = [];
        const session = new BrowserSession(async () => {
            order.push("open");
            return {
                port: 1,
                userAgent: null,
                release: async () => {
                    order.push("release");
                    await Bun.sleep(20);
                    order.push("released");
                },
            };
        });
        const read = () => session.withPage(new AbortController().signal, async () => {}).catch(() => {});
        await read();
        const closing = session.close();
        await Promise.all([closing, read()]);
        expect(order).toEqual(["open", "release", "released", "open"]);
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
        expect(part.stopped?.message).toBe("used up");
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

    test("a driver without budget is not ready, and the list says when it is again", () => {
        const { label, access, gives, limit } = X_DRIVERS.vx;
        const budget = { used: limit.requests, coolUntil: null, windowEnds: 60_000, lastError: null };
        const row = driverRow({ driver: "vx", label, access, gives, limit, budget, ready: { ok: true } });
        expect(row).toMatchObject({
            ready: false,
            note: "its budget is used up",
            restsUntil: "1970-01-01T00:01:00.000Z",
        });
        // A refusal that ends sooner does not bring the budget back sooner.
        const both = { ...budget, coolUntil: 30_000, lastError: "it refused" };
        expect(
            driverRow({ driver: "vx", label, access, gives, limit, budget: both, ready: { ok: true } })
        ).toMatchObject({
            note: "its budget is used up",
            restsUntil: "1970-01-01T00:01:00.000Z",
        });
        const open = { ...budget, used: 1 };
        expect(driverRow({ driver: "vx", label, access, gives, limit, budget: open, ready: { ok: true } }).ready).toBe(
            true
        );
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

        const none = { ...(await conversation()), replies: [] };
        expect(renderConversation(none)).toContain("## Replies (0 read, X counts 90; there are more)");
        const stopped = { ...none, skipped: [{ driver: "fx", reason: "refused", fix: null }] };
        expect(renderConversation(stopped)).toContain("fx stopped early: refused");
    });

    test("an answer with one good and one bad post is not an error for an MCP client, but the CLI fails", async () => {
        const bad = {
            ref: "2",
            ok: false,
            error: "gone",
            skipped: [{ driver: "profile", reason: "nobody signed in", fix: "tools x login" }],
        };
        const good = { ref: "1", ok: true, conversation: await conversation() };
        expect(answerOf("read", { posts: [good, bad] }, "mcp")).toMatchObject({ failed: true, empty: false });
        const { text, empty } = answerOf("read", { posts: [bad] }, "cli");
        expect(empty).toBe(true);
        expect(text).toContain("profile: tools x login");
    });
});

describe("before a deep read", () => {
    const { guest, fx } = X_DRIVERS;
    const refs = ["https://x.com/alice/status/1", "1", "2"];

    test("the warning names the most it takes, what is left, and the driver that needs none of it", async () => {
        const store = new XStore(":memory:");

        try {
            store.spend("guest", guest.limit, Date.now());
            const warning = await deepWarning({ drivers: { fx, guest }, store, refs, replies: 30 });
            expect(warning).toMatchObject({ severity: "warning", stop: true });
            expect(warning?.text).toContain("deep read of 2 posts takes up to 60 of the 249 free requests");
            expect(warning?.text).toContain("without this cost: fx.");
            expect(warning?.text).not.toContain("more than what is left");

            const large = await deepWarning({
                drivers: { guest },
                store,
                refs: ["1", "2", "3", "4", "5"],
                replies: 60,
            });
            expect(large?.text).toContain("more than what is left");
            expect(large?.text).not.toContain("without this cost");
            expect(await deepWarning({ drivers: { fx, guest }, store, refs, replies: 0 })).toBeNull();
            expect(await deepWarning({ drivers: { fx }, store, refs })).toBeNull();
        } finally {
            store.close();
        }
    });

    test("nobody gets a deep read without a yes, through any door", async () => {
        const asked = xCalls.call("read", { refs: ["1"], deep: true, driver: "guest" }, {});
        await expect(asked).rejects.toMatchObject({ name: "AgentInstructionsError", instructions: { stop: true } });
        const { entries } = toolGroup();
        expect(Object.keys(Object(entries.x_read.inputSchema).properties)).toContain("confirm");
    });
});

describe("the next step after a download", () => {
    const params = { path: "/videos/a b.mp4", fps: 0.1, framesPerImage: 16 };
    const next = { call: "video.sheets", params, sheets: 8, everySec: 10 };
    const file = {
        postId: "1",
        type: "video",
        path: params.path,
        url: "https://video.twimg.com/a.mp4",
        bytes: 3 * 1024 ** 2,
        width: 1920,
        height: 1080,
        durationSec: 2282,
        via: "direct",
    };
    const saved = (video: object | null) => ({ dir: "/videos", files: [{ ...file, video }], failed: [] });

    test("a shell gets a command it can run, an MCP client the tool call, and both the facts", () => {
        const video = { fps: 30, codec: "h264", hasSound: true, next };
        const cli = answerOf("media", saved(video), "cli").text;
        expect(cli).toContain("1920x1080, 38:02, 30 fps, h264, with sound, 3.0 MB");
        expect(cli).toMatch(/video sheets '\/videos\/a b\.mp4' --fps 0\.1 --frames-per-image 16$/m);
        expect(cli).toMatch(/transcribe '\/videos\/a b\.mp4'$/m);

        const mcp = answerOf("media", saved({ ...video, hasSound: false }), "mcp").text;
        expect(mcp).toContain(`call video_sheets ${SafeJSON.stringify(params)}`);
        expect(mcp).toContain("8 sheets, a frame each 10 s");
        expect(mcp).not.toContain("transcribe");
    });

    test("a photo is only named, because it can be opened as it is", () => {
        const text = answerOf(
            "media",
            { ...saved(null), files: [{ ...file, type: "photo", video: null }] },
            "mcp"
        ).text;
        expect(text).not.toContain("video_sheets");
    });

    test("the call that is named exists and takes these parameters", () => {
        const sheets = videoApi.methods.find((method) => `${videoApi.global}.${method.name}` === next.call);
        expect(sheets?.params.safeParse(params).success).toBe(true);
    });
});
