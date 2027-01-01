import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { openAccount } from "./__fixtures__/matrix-cell";
import { connectAccount } from "./accounts";
import { PublisherError } from "./http";
import { planFacts } from "./plan-facts";
import { changePlan, runDuePosts } from "./plan-run";
import { type PlanRow, planAsks, planCards, planDays, planRows } from "./post-place";
import { type PostRequest, previewPost } from "./post-preview";
import { listPosts, readPost, savePost } from "./post-record";
import { whenOf } from "./post-words";
import { finishByHand, forgetPost, startPost } from "./posting";
import { recordPublished } from "./publications";
import { CHANNEL_ID, CLIP_ID, fakePosting, openTestHome, SMALL_PART_BYTES, type TestPosting } from "./test-posting";

// What a person reads about a post that went out, that a site keeps silent about, or that he sends once more.

const signal = new AbortController().signal;
const run = { signal, progress: () => {} };
const MIN = 60_000;
let home: ReturnType<typeof openTestHome>;
let posting: TestPosting;

beforeAll(() => {
    home = openTestHome();
});

beforeEach(() => {
    home.empty();
    // openAccount makes a film of two parts of this size.
    posting = fakePosting({}, undefined, undefined, SMALL_PART_BYTES);
});

afterAll(() => home.close());

const now = () => posting.deps.host.now();
const minute = () => runDuePosts(posting.deps, run);

async function click(asked: PostRequest) {
    const { preview } = await previewPost(posting.deps, asked, signal);
    return startPost(posting.deps, { ...asked, fingerprint: preview.fingerprint }, run);
}

function row() {
    const records = listPosts();
    const [first] = planRows(records, planFacts({ records, jobs: [], now: now(), paused: false }));

    if (!first) {
        throw new Error("There is no post");
    }

    return first;
}

describe("when a post went out", () => {
    test("is the time of the answer of the site, and not the plan or the day of the programme", async () => {
        const asked = await openAccount(posting, "x");
        await click({ ...asked, at: new Date(now() + 60 * MIN).toISOString() });
        posting.mac.later = 71 * MIN;
        const sent = [now()];
        await minute();
        sent.push(now());
        posting.mac.later = 300 * MIN;
        const later = new Date(now()).toISOString();
        const place = { clipId: CLIP_ID, channelId: CHANNEL_ID, platform: "x" as const, url: null };
        recordPublished({ ...place, submitted: true, now: later });
        // The clock may pass a minute while the post goes out.
        expect(sent.map((at) => `Out since ${whenOf(at, now())}.`)).toContain(row().title);
        expect(readPost(CLIP_ID, "x")?.submittedAt).toBe(later);
    });

    test("is not claimed when the app only found it public, or when somebody wrote it down", async () => {
        const asked = await openAccount(posting, "tiktok");
        const seen = [now()];
        await click({ ...asked, settings: { way: "direct", privacy: "PUBLIC_TO_EVERYONE" } });
        seen.push(now());
        expect(seen.map((at) => `Out. The app saw it at ${whenOf(at, now())}.`)).toContain(row().title);
        home.empty();
        await click({ ...(await openAccount(posting, "tiktok")), publisher: "manual" });
        const written = [now()];
        await finishByHand(CLIP_ID, "tiktok", null);
        written.push(now());
        expect(written.map((at) => `Out. That was written down at ${whenOf(at, now())}.`)).toContain(row().title);
        const { out: _, ...older } = readPost(CLIP_ID, "tiktok") ?? {};
        home.empty();
        await openAccount(posting, "tiktok");
        savePost(older as Parameters<typeof savePost>[0]);
        expect(row().title).toBe("It is out.");
    });

    test("is nothing that is said about a video that only he sees", async () => {
        const asked = await openAccount(posting, "youtube");
        await click({ ...asked, settings: { privacy: "private", kids: "no" } });
        expect(row()).toMatchObject({ state: "published", title: "YouTube has it, and only you see it." });
    });
});

describe("a site that ended the login", () => {
    test("asks for the sign-in first, and sends nothing before it", async () => {
        const asked = await openAccount(posting, "tiktok");
        await click({ ...asked, at: new Date(now() + 60 * MIN).toISOString() });
        posting.sites.refreshToken = "gone";
        posting.sites.accessToken = "gone";
        posting.mac.later = 61 * MIN;
        await minute();
        expect(row()).toMatchObject({ group: "waits", say: "TikTok signed you out. Sign in again." });
        expect(row().acts).toEqual(["signin", "time", "cancel"]);
        posting.mac.later = 62 * MIN;
        await openAccount(posting, "tiktok");
        expect(row().say).toBe("You are signed in again.");
        expect(row().acts[0]).toBe("now");
        // The clock goes on with it by itself, and nobody has to press anything more.
        await minute();
        expect(row().group).not.toBe("waits");
    });
});

describe("TikTok has the clip and does not answer", () => {
    const uploads = () => posting.sites.tiktok.uploads;
    let asked: PostRequest;

    /** The upload is whole, and from then on each question gets a 503. */
    async function silent() {
        asked = await openAccount(posting, "tiktok");
        const { http } = posting.deps;
        let isSilent = true;
        posting.deps.http = async (ask) =>
            isSilent && ask.what === "TikTok status" ? { status: 503, text: "", header: () => null } : http(ask);
        await click({ ...asked, at: new Date(now() + 60 * MIN).toISOString() });
        posting.mac.later = 60 * MIN + 1000;
        await minute();
        return { speaks: () => (isSilent = false) };
    }

    async function minutes(count: number) {
        for (let at = 0; at < count; at++) {
            posting.mac.later += MIN;
            await minute();
        }
    }

    test("the clock asks for half an hour and sends nothing, and after that a person has to look", async () => {
        await silent();
        expect(row()).toMatchObject({ group: "moving", title: "TikTok works on it.", acts: ["ask"] });
        const { http } = posting.deps;
        let questions = 0;
        posting.deps.http = (ask) => {
            questions += ask.what === "TikTok status" ? 1 : 0;
            return http(ask);
        };
        await minutes(90);
        expect(questions).toBe(30);
        expect(uploads()).toBe(1);
        expect(readPost(CLIP_ID, "tiktok")?.state).toBe("unknown");
        const words = "The site has it, but does not answer. Look there before you send it again.";
        expect(row()).toMatchObject({
            group: "you",
            title: words,
            say: null,
            look: "https://www.tiktok.com/@mixed.one",
        });
        expect(row().acts).toEqual(["open", "done", "gone", "ask"]);
        const titles = new Map([[CLIP_ID, "The close call"]]);
        const [ask] = planAsks([row()], { daemon: true, armed: true, paused: false }, { titles });
        expect(ask).toMatchObject({
            text: `"The close call" on TikTok: ${words}`,
            look: "https://www.tiktok.com/@mixed.one",
        });
        expect(ask?.answers).toEqual([
            {
                label: "It is out",
                method: "post.finish",
                params: { clipId: CLIP_ID, platform: "tiktok", url: null },
            },
            { label: "It is not out", method: "post.forget", params: { clipId: CLIP_ID, platform: "tiktok" } },
            { label: "Ask the site", method: "post.status", params: { clipId: CLIP_ID, ask: true } },
        ]);
        expect(await posting.deps.clock.read()).toMatchObject({ armed: false });
    });

    test("only his word lets it go again, and he reads first that it can be there twice", async () => {
        const { speaks } = await silent();
        await minutes(40);
        await expect(click({ ...asked, caption: "Another text" })).rejects.toThrow(
            "has this clip from your first click"
        );
        expect(uploads()).toBe(1);
        await forgetPost(CLIP_ID, "tiktok");
        const { preview } = await previewPost(posting.deps, asked, signal);
        const twice = "you said that your first try is not on TikTok. If it comes after all, the clip is there twice";
        expect(preview.findings.map(({ message }) => message)).toContain(twice);
        expect(uploads()).toBe(1);

        // The first one came meanwhile, so his click sends nothing.
        speaks();
        await expect(click(asked)).rejects.toThrow("The first try of this clip came after all");
        expect(uploads()).toBe(1);
        expect(row().title).toStartWith("Out. The app saw it at");
    });

    test("it goes out again when the first one never came", async () => {
        const { speaks } = await silent();
        await minutes(40);
        await forgetPost(CLIP_ID, "tiktok");
        speaks();
        posting.sites.tiktok.status = "PROCESSING_DOWNLOAD";
        await click(asked);
        expect(uploads()).toBe(2);
        expect(row().group).toBe("out");
    });
});

test("what waits for his hand can be ended: a draft that he threw away, and a page that he does not want any more", async () => {
    const asked = await openAccount(posting, "tiktok");
    posting.sites.tiktok.afterWhole = "SEND_TO_USER_INBOX";
    await click({ ...asked, settings: { way: "draft" } });
    expect(row()).toMatchObject({ title: "Finish it in the TikTok app.", acts: ["open", "done", "gone"] });
    await forgetPost(CLIP_ID, "tiktok");
    await click({ ...asked, publisher: "manual" });
    expect(row().acts).toEqual(["open", "done", "letgo"]);
    await changePlan(posting.deps, { clipId: CLIP_ID, platform: "tiktok", at: null, signal });
    expect(row()).toMatchObject({ title: "You cancelled it.", group: "ended" });
});

test("X takes money for an answer, so the clock asks it a few times and not each minute", async () => {
    const asked = await openAccount(posting, "x");
    posting.sites.x.postFault = "lost";
    await click({ ...asked, at: new Date(now() + 60 * MIN).toISOString() });
    posting.mac.later = 60 * MIN + 1000;
    await minute();
    posting.sites.x.posts.length = 0;
    const questions = () => posting.sites.calls.filter((call) => call.endsWith("/users/900/tweets")).length;

    for (let at = 0; at < 90; at++) {
        posting.mac.later += MIN;
        await minute();
    }

    expect(questions()).toBeGreaterThan(3);
    expect(questions()).toBeLessThan(9);
    expect(row()).toMatchObject({ state: "unknown", group: "you", acts: ["open", "done", "gone", "ask"] });
});

describe("the last part went out, and its place at the site is gone", () => {
    for (const [site, name] of [
        ["tiktok", "TikTok upload, part 2 of 2"],
        ["youtube", "YouTube upload"],
    ] as const) {
        test(`${site}: no second upload is opened, also when the site counts bytes that are missing`, async () => {
            const asked = await openAccount(posting, site);
            const { http } = posting.deps;
            const { tiktok, youtube } = posting.sites;
            const isLast = (what: string) =>
                what === name && (site === "tiktok" ? tiktok.parts.length : youtube.parts.length) === 1;
            let isCut = false;
            posting.deps.http = async (ask) => {
                isCut ||= isLast(ask.what);

                if (isCut) {
                    throw new PublisherError("the connection was cut", "resume", "network");
                }

                return http(ask);
            };
            await expect(click(asked)).rejects.toThrow("Look there before you send it again");
            posting.deps.http = http;
            tiktok.endedUpload = 1;
            // The address of the session is known no more.
            youtube.sessions += site === "youtube" ? 1 : 0;
            const opened = [tiktok.uploads, youtube.sessions];
            await expect(click(asked)).rejects.toThrow(/before you send it again|may be on the channel/);
            await minute();
            expect([tiktok.uploads, youtube.sessions]).toEqual(opened);
            expect(readPost(CLIP_ID, site)).toMatchObject({ state: "unknown", reach: "maybe" });
            expect(row()).toMatchObject({ group: "you", acts: ["open", "done", "gone", "ask"] });
        });
    }
});

describe("a new text for a video that may be at YouTube already", () => {
    const words = { caption: "Another text #clips", title: "Another title" };

    /** The last part arrives, and its answer never comes. */
    async function lostAnswer(manage: "yes" | "no") {
        const asked = await openAccount(posting, "youtube");
        const values = { clientId: "fake-id", clientSecret: "fake-secret", manage };
        const place = { publisher: "youtube", channelId: CHANNEL_ID, platform: "youtube" as const, method: "browser" };
        await connectAccount(posting.deps, { ...place, values }, { signal, say: () => {} });
        const { http } = posting.deps;
        posting.deps.http = async (ask) => {
            const answer = await http(ask);

            if (posting.sites.youtube.videos === 1) {
                throw new PublisherError("the connection was cut", "resume", "network");
            }

            return answer;
        };
        await expect(click(asked)).rejects.toThrow("Look there before you send it again");
        expect(readPost(CLIP_ID, "youtube")).toMatchObject({ state: "uploading", reach: "maybe" });
        posting.deps.http = http;
        return asked;
    }

    test("goes to the video that is there, when the login may change it", async () => {
        const asked = await lostAnswer("yes");
        const next = { ...asked, ...words, settings: { privacy: "unlisted", kids: "no" } };
        const { preview } = await previewPost(posting.deps, next, signal);
        expect(preview.findings.map(({ message }) => message).join()).toContain("the new text goes to the post");
        expect(await click(next)).toMatchObject({ state: "published", caption: words.caption });
        const { youtube } = posting.sites;
        expect(youtube).toMatchObject({ videos: 1, sessions: 1 });
        expect(youtube.updates).toMatchObject([
            { snippet: { title: words.title, description: words.caption }, status: { privacyStatus: "unlisted" } },
        ]);
    });

    test("is not sent, and he reads where to change it, when the login may not", async () => {
        const asked = await lostAnswer("no");
        const there = "It has the text of your first click: https://studio.youtube.com/video/vid1/edit";
        await expect(click({ ...asked, ...words })).rejects.toThrow(there);
        expect(posting.sites.youtube).toMatchObject({ videos: 1, sessions: 1, updates: [] });
    });
});

test("the calendar keeps every row of a day and of a minute, in the order of the rows", () => {
    const rows = [0, 1, 2, 3, 4, 5].map(
        (at) =>
            ({
                clipId: `clip-${at % 2}`,
                at: new Date(2026, 0, at < 4 ? 5 : 6, 10, 0, at).toISOString(),
                platform: at < 2 ? "tiktok" : "youtube",
                group: at === 2 ? "you" : "waits",
                usd: 0.1,
            }) as PlanRow
    );
    const days = planDays(rows);

    expect(days.map(({ day, cards }) => [day, cards.map((card) => [card.clipId, card.group, card.usd])])).toEqual([
        [
            "2026-01-05",
            [
                ["clip-0", "you", 0.2],
                ["clip-1", "waits", 0.2],
            ],
        ],
        [
            "2026-01-06",
            [
                ["clip-0", "waits", 0.1],
                ["clip-1", "waits", 0.1],
            ],
        ],
    ]);
    expect(planCards(rows.slice(0, 4)).map(({ rows: list }) => list)).toEqual([
        [rows[0], rows[2]],
        [rows[1], rows[3]],
    ]);
});
