import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dangerPosts, HOUR, signal, wanted } from "./__fixtures__/danger-posts";
import { type DangerWorld, openWorld } from "./__fixtures__/danger-world";
import { connectAccount } from "./accounts";
import { readPost } from "./post-record";
import { CHANNEL_ID, CLIP_ID } from "./test-posting";

// A crash of the sender between "the site got it" and "it is written down".

let at: DangerWorld;

beforeEach(() => {
    at = openWorld();
});

afterEach(async () => {
    await at.close();
});

const { sites: SITES, connect, click, later, sender } = dangerPosts(() => at);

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
