import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { clipsDir } from "../paths";
import { isOpen, JobStore } from "../service/job-store";
import { type DangerWorld, openWorld } from "./__fixtures__/danger-world";
import { connectAccount } from "./accounts";
import { planFacts } from "./plan-facts";
import { runDuePosts } from "./plan-run";
import { planRows } from "./post-place";
import { type PostRequest, previewPost } from "./post-preview";
import { listPosts, readPost } from "./post-record";
import { startPost } from "./posting";
import { CHANNEL_ID, CLIP_ID } from "./test-posting";
import type { Platform } from "./types";

// A crash between "the site got it" and "it is written down", two processes at once, and a clock that wakes a day late.

const signal = new AbortController().signal;
const run = { signal, progress: () => {} };
const HOUR = 3_600_000;
let at: DangerWorld;

beforeEach(() => {
    at = openWorld();
});

afterEach(async () => {
    await at.close();
});

const logins = {
    x: { method: "browser", values: () => ({ clientId: "fake-id" }) },
    youtube: { method: "browser", values: () => ({ clientId: "fake-id", clientSecret: "fake-secret" }) },
    tiktok: { method: "browser", values: () => ({ clientKey: "fake-key", clientSecret: "fake-client-secret" }) },
    instagram: { method: "token", values: () => ({ accessToken: at.posting.sites.instagram.token }) },
};

function connect(platform: keyof typeof logins) {
    const { method, values } = logins[platform];
    const request = { publisher: platform, channelId: CHANNEL_ID, platform, method, values: values() };
    return connectAccount(at.posting.deps, request, { signal, say: () => {} });
}

const wanted = (platform: Platform): PostRequest => ({
    clipId: CLIP_ID,
    channelId: CHANNEL_ID,
    platform,
    caption: "That was close #clips",
    title: "The close call",
    ...(platform === "youtube" ? { settings: { privacy: "public", kids: "no" } } : {}),
});

/** The person looks again and clicks, or plans it with a time. */
async function click(asked: PostRequest) {
    const { preview } = await previewPost(at.posting.deps, asked, signal);
    return startPost(at.posting.deps, { ...asked, fingerprint: preview.fingerprint }, run);
}

const later = () => new Date(at.posting.deps.host.now() + HOUR).toISOString();
const sender = (asked: PostRequest | null) => at.spawn("danger-sender.ts", [SafeJSON.stringify(asked)]);

/** The request of each site that makes the video exist there, and how many exist. */
const SITES = [
    ["x", /\/2\/tweets$/, () => at.posting.sites.x.posts.length],
    ["youtube", /\/session\//, () => at.posting.sites.youtube.videos],
    ["tiktok", /\/tt\/upload\//, () => at.posting.sites.tiktok.uploads],
    ["instagram", /\/media_publish$/, () => at.posting.sites.instagram.published],
] as const;

// A true kill leaves the lock of a dead process behind, which the matrix only imitates. Two sites show that. Every site
// and both clicks are played in the matrix, at "the last request arrived, its answer is lost".
describe("the sender dies between the answer of the site and the record", () => {
    const clicks = [
        { site: SITES[0], isNew: false },
        { site: SITES[2], isNew: true },
    ];

    for (const { site, isNew } of clicks) {
        const [platform, path, made] = site;

        test(`${platform}: another click ${isNew ? "with a new text " : ""}makes no second one`, async () => {
            await connect(platform);
            const hold = at.posting.sites.holdAt(path, "lose");
            const child = sender(wanted(platform));
            await hold.reached;
            child.kill("SIGKILL");
            await child.exited;
            hold.release();
            expect(made()).toBe(1);
            expect(readPost(CLIP_ID, platform)?.state).not.toBe("published");

            // Going on with it, or a refusal. Both are right; a second video is not.
            const other = { ...wanted(platform), caption: "Another text #clips", title: "Another title" };
            await click(isNew ? other : wanted(platform)).catch((error: unknown) => error);
            expect(made()).toBe(1);
            expect(readPost(CLIP_ID, platform)?.message ?? readPost(CLIP_ID, platform)?.url).toBeTruthy();
        }, 30_000);
    }
});

describe("TikTok has the whole file, and then something goes wrong", () => {
    const direct = { settings: { way: "direct", privacy: "PUBLIC_TO_EVERYONE" } };
    const uploads = () => at.posting.sites.tiktok.uploads;

    /** The clock hands the post to the service, and the first question about its state is held. */
    async function firstQuestion() {
        const { posting } = at;
        const values = { clientKey: "fake-key", clientSecret: "fake-client-secret", direct: "yes" };
        const place = { publisher: "tiktok", channelId: CHANNEL_ID, platform: "tiktok" as const, method: "browser" };
        await connectAccount(posting.deps, { ...place, values }, { signal, say: () => {} });
        await click({ ...wanted("tiktok"), ...direct, at: later() });
        at.sleepUntil(HOUR + 60_000);
        const hold = posting.sites.holdAt(/status\/fetch\/$/, "drop");
        const minute = at.clock().catch((error: unknown) => error);
        await hold.reached;
        posting.sites.tiktok.status = "PROCESSING_DOWNLOAD";
        return { hold, minute };
    }

    /** The minutes after it, then TikTok is ready. */
    async function goesOn() {
        await at.clock();
        await at.clock();
        expect(uploads()).toBe(1);
        at.posting.sites.tiktok.status = "PUBLISH_COMPLETE";
        at.sleepUntil(HOUR + 20 * 60_000);
        await at.clock();
        expect(uploads()).toBe(1);
        expect(readPost(CLIP_ID, "tiktok")?.state).toBe("published");
    }

    test("a question that is answered with 503 sends nothing again", async () => {
        const { hold, minute } = await firstQuestion();
        hold.release();
        await minute;
        await goesOn();
    }, 60_000);

    test("a service that is killed while it asks sends nothing again", async () => {
        const { hold, minute } = await firstQuestion();
        at.children[0]?.kill("SIGKILL");
        await at.children[0]?.exited;
        hold.release();
        await minute;
        await goesOn();
    }, 60_000);
});

describe("the service dies between the answer of the site and the record", () => {
    const jobs = () => new JobStore(clipsDir("jobs")).list();

    // YouTube keeps the time itself, so the clock sends nothing there. X cannot say what became of a post, TikTok can.
    // Instagram's kill at this moment is a cell of the matrix.
    for (const [platform, path, made] of SITES.filter(([name]) => name === "x" || name === "tiktok")) {
        test(`${platform}: the next service goes on with the job on the disk, and there is one post`, async () => {
            await connect(platform);
            await click({ ...wanted(platform), at: later() });
            at.sleepUntil(HOUR + 60_000);
            const hold = at.posting.sites.holdAt(path, "lose");
            const minute = at.clock().catch((error: unknown) => error);
            await hold.reached;
            const [service] = at.children;
            service?.kill("SIGKILL");
            await service?.exited;
            hold.release();
            await minute;
            expect(made()).toBe(1);
            expect(readPost(CLIP_ID, platform)?.state).toBe("uploading");
            const params = { clipId: CLIP_ID, platform };
            expect(jobs()).toMatchObject([{ params, job: { kind: "post.due", state: "running" } }]);

            // Nobody asks the next service for anything. The file in jobs/ is all that it gets.
            expect(await at.startService()).toBe(true);
            const end = Date.now() + 15_000;

            while (jobs().some(isOpen) && Date.now() < end) {
                await Bun.sleep(50);
            }

            expect(jobs().map(({ job }) => job.state)).toEqual(["done"]);
            expect(made()).toBe(1);
            const record = readPost(CLIP_ID, platform);
            expect(["published", "needs-person", "unknown"]).toContain(record?.state ?? "");
            expect(record?.message ?? record?.url).toBeTruthy();
            await at.clock();
            expect(made()).toBe(1);
        }, 40_000);
    }
});

describe("two processes at once", () => {
    const posts = () => at.posting.sites.x.posts.length;

    test("while one sends, a second clock, a third run and a click leave it alone", async () => {
        await connect("x");
        await click({ ...wanted("x"), at: later() });
        at.sleepUntil(HOUR + 60_000);
        const hold = at.posting.sites.holdAt(/\/2\/tweets$/, "lose");
        const first = sender(null);
        await hold.reached;
        expect(await sender(null).exited).toBe(0);
        await runDuePosts(at.posting.deps, run);
        await click(wanted("x")).catch((error: unknown) => error);
        expect(posts()).toBe(1);
        hold.release();
        expect(await first.exited).toBe(0);
        expect(posts()).toBe(1);
        expect(readPost(CLIP_ID, "x")?.state).toBe("published");
    }, 60_000);

    test("three clocks that start together send it once", async () => {
        await connect("x");
        await click({ ...wanted("x"), at: later() });
        at.sleepUntil(HOUR + 60_000);
        const clocks = [sender(null), sender(null), sender(null)];
        expect(await Promise.all(clocks.map((child) => child.exited))).toEqual([0, 0, 0]);
        expect(posts()).toBe(1);
    }, 60_000);
});

describe("the clock wakes after a day", () => {
    test("nothing goes out, each post says why, and the clock ends itself", async () => {
        await connect("x");
        await connect("instagram");
        await click({ ...wanted("x"), at: later() });
        await click({ ...wanted("instagram"), at: later() });
        at.sleepUntil(25 * HOUR);
        const calls = at.posting.sites.calls.length;
        await runDuePosts(at.posting.deps, run);
        await runDuePosts(at.posting.deps, run);
        expect(at.posting.sites.calls.length).toBe(calls);
        expect(listPosts().map((post) => post.state)).toEqual(["late", "late"]);
        expect(listPosts().every((post) => post.message?.includes("nothing was sent"))).toBe(true);
        expect(at.posting.mac.disarmed).toBeGreaterThan(0);
    });

    test("an upload that stopped yesterday does not go on by itself", async () => {
        await connect("x");
        await click({ ...wanted("x"), at: later() });
        at.sleepUntil(HOUR + 60_000);
        const hold = at.posting.sites.holdAt(/\/append$/, "drop");
        const child = sender(null);
        await hold.reached;
        child.kill("SIGKILL");
        await child.exited;
        hold.release();
        at.sleepUntil(25 * HOUR);
        const calls = at.posting.sites.calls.length;
        await runDuePosts(at.posting.deps, run);
        expect(at.posting.sites.calls.length).toBe(calls);
        expect(at.posting.sites.x.posts).toHaveLength(0);
        const records = listPosts();
        const facts = planFacts({ records, jobs: [], now: at.posting.deps.host.now(), paused: false });
        const [row] = planRows(records, facts);
        expect(row?.group).toBe("you");
        expect(row?.acts.length).toBeGreaterThan(0);
    }, 30_000);
});
