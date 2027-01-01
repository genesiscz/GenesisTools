import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clipsDir } from "../paths";
import { isOpen, JobStore } from "../service/job-store";
import { dangerPosts, HOUR, run, wanted } from "./__fixtures__/danger-posts";
import { type DangerWorld, openWorld } from "./__fixtures__/danger-world";
import { planFacts } from "./plan-facts";
import { runDuePosts } from "./plan-run";
import { planRows } from "./post-place";
import { listPosts, readPost } from "./post-record";
import { CLIP_ID } from "./test-posting";

// A crash of the service in the middle of a post, two processes at once, and a clock that wakes a day late.

let at: DangerWorld;

beforeEach(() => {
    at = openWorld();
});

afterEach(async () => {
    await at.close();
});

const { sites: SITES, connect, click, later, sender } = dangerPosts(() => at);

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
