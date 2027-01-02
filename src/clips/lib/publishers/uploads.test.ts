import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { changeClip } from "../clip";
import { clipDir } from "../paths";
import { contentOf, noteMade } from "../studio/made-files";
import { scriptKey } from "../studio/script-key";
import { changeVideo, newVideo, readVideo } from "../studio/store";
import { connectAccount } from "./accounts";
import { createManual } from "./manual";
import { changePlan, runDuePosts } from "./plan-run";
import { type PostRequest, previewPost } from "./post-preview";
import { readPost, savePost } from "./post-record";
import { textCounters, xLength, youtubeTagsLength } from "./post-text";
import { forgetPost, type PostRun, refreshPosts, startPost } from "./posting";
import { CHANNEL_ID, CLIP_ID, fakePosting, saveTestClip, type TestPosting, testHome } from "./test-posting";
import type { Platform, Publisher } from "./types";

const signal = new AbortController().signal;
const run: PostRun = { signal, progress: () => {} };
const quiet = { signal, say: () => {} };
const MB = 1024 * 1024;
let home = "";
let restore: (() => void) | undefined;
let posting: TestPosting;

beforeEach(() => {
    home = testHome();
    const before = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", home);
    restore = () => env.testing.set("GENESIS_TOOLS_HOME", before);
    posting = fakePosting();
});

afterEach(async () => {
    await posting.sites.stop();
    restore?.();
    rmSync(home, { recursive: true, force: true });
});

function connect(platform: "youtube" | "x", values: Record<string, string> = {}) {
    const given: Record<string, string> =
        platform === "youtube" ? { clientId: "fake-id", clientSecret: "fake-secret" } : { clientId: "fake-id" };
    const request = { publisher: platform, channelId: CHANNEL_ID, platform, method: "browser" };
    return connectAccount(posting.deps, { ...request, values: { ...given, ...values } }, quiet);
}

const request = (platform: Platform, more: Partial<PostRequest> = {}): PostRequest => ({
    clipId: CLIP_ID,
    channelId: CHANNEL_ID,
    platform,
    caption: "That was close #clips",
    title: "The close call",
    ...(platform === "youtube" ? { settings: { privacy: "public", kids: "no" } } : {}),
    ...more,
});
const look = async (asked: PostRequest) => (await previewPost(posting.deps, asked, signal)).preview;

async function post(asked: PostRequest) {
    const { fingerprint } = await look(asked);
    return startPost(posting.deps, { ...asked, fingerprint }, run);
}

const stops = (preview: Awaited<ReturnType<typeof look>>) =>
    preview.findings.filter((finding) => finding.status === "missing").map((finding) => finding.message);
const soon = () => new Date(posting.deps.host.now() + 3_600_000).toISOString();
const due = () => runDuePosts(posting.deps, run);

describe("counting a text", () => {
    test("follows X's weights: a link is 23, an emoji 2, a CJK character 2", () => {
        expect(xLength("abc")).toBe(3);
        expect(xLength("ž je krátké")).toBe(11);
        expect(xLength("a https://example.com/very/long/path?x=1.")).toBe(2 + 23 + 1);
        expect(xLength("👨‍👩‍👧 漢")).toBe(2 + 1 + 2);
    });

    test("counts YouTube's tags with commas and quotes", () => {
        expect(youtubeTagsLength(["Foo-Baz", "Foo Baz"])).toBe(7 + 1 + 9);
        const [, description] = textCounters({ platform: "youtube", title: "t", caption: "ž", tags: [] });
        expect(description).toEqual({ field: "description", used: 2, max: 5000, unit: "bytes" });
    });
});

describe("a clip that was made from a script", () => {
    test("is stopped by a voice that may not be published, and its label for AI cannot be taken away", async () => {
        const movie = saveTestClip(MB);
        await connect("youtube");
        const { id } = await newVideo({ series: "science", question: "Why?" });
        const { provider, model, name } = readVideo(id).series.voice;
        const [voices, script] = [[{ provider, model, name }], scriptKey(readVideo(id))];
        const built = { clipId: CLIP_ID, key: "k", script, edit: "", editState: null, scenes: [], voices };
        noteMade({ video: id, sha: contentOf(movie), is: "export", build: "k", voices, edited: false, parts: [] });
        await changeVideo(id, { change: (video) => ({ ...video, built }) });
        changeClip(CLIP_ID, () => ({ origin: { kind: "studio", video: id } }));
        const shown = await look(request("youtube", { madeByAi: { made: false } }));
        expect(stops(shown)).toEqual([expect.stringContaining("forbids to publish them")]);
        expect(shown.madeByAi).toMatchObject({ made: true, reason: expect.stringContaining("a generated voice") });
        expect(shown.ready).toBe(false);
        changeClip(CLIP_ID, () => ({ origin: { kind: "studio", video: "gone" } }));
        expect(stops(await look(request("youtube")))).toEqual([expect.stringContaining('"gone" of this clip is gone')]);
    });
});

describe("YouTube", () => {
    test("connects, uploads in parts and names the choices a person made", async () => {
        saveTestClip(17 * MB);
        const account = await connect("youtube");
        expect(account.connection).toMatchObject({ handle: "mixed.clips", accountId: "UC1" });
        const record = await post(request("youtube", { madeByAi: { made: true, reason: "a generated voice" } }));
        const { youtube } = posting.sites;
        expect(youtube.parts).toEqual([8 * MB, 8 * MB, MB]);
        expect(youtube.body?.status).toMatchObject({
            privacyStatus: "public",
            selfDeclaredMadeForKids: false,
            containsSyntheticMedia: true,
        });
        expect(youtube.body?.snippet).toMatchObject({ title: "The close call", categoryId: "24", tags: ["clips"] });
        expect(record).toMatchObject({ state: "published", url: "https://youtu.be/vid1" });
        expect(record.message).toContain("as you asked");
        expect(youtube.videos).toBe(1);
        const saved = readPost(CLIP_ID, "youtube");
        expect(SafeJSON.stringify(saved)).not.toContain("ya29");
        expect(SafeJSON.stringify(saved)).not.toContain("/session/");
    });

    test("sends the movie that was seen to its end, also when the clip is exported again meanwhile", async () => {
        const movie = saveTestClip(17 * MB);
        await connect("youtube");
        const asked = request("youtube");
        const { fingerprint } = await look(asked);
        let isNew = false;
        const progress = () => {
            if (!isNew && posting.sites.youtube.parts.length > 0) {
                isNew = true;
                writeFileSync(`${movie}.new`, "a new export");
                renameSync(`${movie}.new`, movie);
            }
        };
        const record = await startPost(posting.deps, { ...asked, fingerprint }, { signal, progress });
        expect([isNew, record.state, posting.sites.youtube.parts]).toEqual([true, "published", [8 * MB, 8 * MB, MB]]);
        expect(readdirSync(join(clipDir(CLIP_ID), "posts"))).toEqual(["youtube.json"]);
    });

    test("says so when the site kept the video private", async () => {
        saveTestClip(100);
        await connect("youtube");
        posting.sites.youtube.keepsPrivate = true;
        const record = await post(request("youtube"));
        expect(record.message).toContain("YouTube made it private");
    });

    test("asks who it is made for and sends nothing before", async () => {
        saveTestClip(100);
        await connect("youtube");
        const preview = await look(request("youtube", { settings: { privacy: "public" } }));
        expect(stops(preview)).toEqual(["Choose: Is it made for children? (no, yes)"]);
        expect(posting.sites.youtube.sessions).toBe(0);
    });

    test("refuses a sign-in with another channel", async () => {
        saveTestClip(100);
        posting.sites.youtube.handle = "@someone.else";
        await expect(connect("youtube")).rejects.toThrow("@someone.else");
        expect(posting.secrets.size).toBe(0);
    });

    test("goes on after a cut and after a token that ends in the middle, with one video", async () => {
        saveTestClip(17 * MB);
        await connect("youtube");
        posting.sites.youtube.cutUploads = 1;
        posting.sites.youtube.expiresAfterParts = 1;
        const record = await post(request("youtube"));
        expect(record.state).toBe("published");
        expect(posting.sites.youtube.sessions).toBe(1);
        expect(posting.sites.youtube.videos).toBe(1);
        expect(posting.sites.youtube.refreshes).toBeGreaterThan(0);
    });

    test("keeps an upload that was cut too often, and the next run sends only the rest", async () => {
        saveTestClip(17 * MB);
        await connect("youtube");
        posting.sites.youtube.lostUploads = 4;
        await expect(post(request("youtube"))).rejects.toThrow("Run it again");
        expect(readPost(CLIP_ID, "youtube")?.state).toBe("uploading");
        const record = await post(request("youtube"));
        expect(record.state).toBe("published");
        expect(posting.sites.youtube.sessions).toBe(1);
        expect(posting.sites.youtube.videos).toBe(1);
    });

    test("an end of an upload that is no JSON is not counted as refused, so nothing is sent twice", async () => {
        saveTestClip(100);
        await connect("youtube");
        posting.sites.youtube.unreadableEnd = true;
        await expect(post(request("youtube"))).rejects.toThrow("the post may be out");
        expect(posting.sites.youtube.videos).toBe(1);
    });

    test("tells when the day's quota is used up, and when YouTube refuses the upload", async () => {
        saveTestClip(100);
        await connect("youtube");
        posting.sites.youtube.insertError = "quotaExceeded";
        await expect(post(request("youtube"))).rejects.toThrow("midnight Pacific");
        posting.sites.youtube.insertError = "uploadLimitExceeded";
        await expect(post(request("youtube"))).rejects.toThrow("no more videos today");
        expect(posting.sites.youtube.videos).toBe(0);
        expect(readPost(CLIP_ID, "youtube")?.state).toBe("failed");
    });

    test("leaves a time to the site, and moves or cancels it only with the wide permission", async () => {
        saveTestClip(100);
        await connect("youtube", { manage: "yes" });
        const at = soon();
        const preview = await look(request("youtube", { at }));
        expect(preview.waits).toBe("site");
        const record = await post(request("youtube", { at }));
        expect(record.state).toBe("scheduled");
        expect(posting.sites.youtube.body?.status).toMatchObject({ privacyStatus: "private", publishAt: at });
        // YouTube keeps the time, so nothing on this Mac looks each minute after the upload.
        expect(await posting.deps.clock.read()).toMatchObject({ armed: false });
        const later = new Date(Date.parse(at) + 3_600_000).toISOString();
        const moved = await changePlan(posting.deps, { clipId: CLIP_ID, platform: "youtube", at: later, signal });
        expect(moved.plan?.at).toBe(later);
        const gone = await changePlan(posting.deps, { clipId: CLIP_ID, platform: "youtube", at: null, signal });
        expect(gone.state).toBe("needs-person");
        expect(posting.sites.youtube.updates).toHaveLength(2);
    });

    test("cannot move a time without it, and says where to do it", async () => {
        saveTestClip(100);
        await connect("youtube");
        await post(request("youtube", { at: soon() }));
        const change = changePlan(posting.deps, { clipId: CLIP_ID, platform: "youtube", at: null, signal });
        await expect(change).rejects.toThrow("studio.youtube.com/video/vid1");
    });

    test("is published once its time has passed", async () => {
        saveTestClip(100);
        await connect("youtube");
        await post(request("youtube", { at: soon() }));
        posting.mac.later = 2 * 3_600_000;
        const [record] = await refreshPosts(posting.deps, { signal });
        // The fake site still calls it private, as a real one would until it flips.
        expect(record?.state).toBe("published");
    });

    test("sets the chosen frame as the picture", async () => {
        saveTestClip(100);
        writeFileSync(`${home}/frame.jpg`, "jpg");
        posting.deps.picture = async () => `${home}/frame.jpg`;
        await connect("youtube");
        const record = await post(request("youtube", { coverSec: 3 }));
        expect(record.state).toBe("published");
        expect(posting.sites.youtube.pictures).toBe(1);
    });
});

describe("X", () => {
    test("sends the file in parts, then the post with its choices", async () => {
        saveTestClip(9 * MB);
        await connect("x");
        const record = await post(request("x", { madeByAi: { made: true }, disclosure: "paid" }));
        const { x } = posting.sites;
        expect(x.lastForm).toEqual([`0:${4 * MB}`, `1:${4 * MB}`, `2:${MB}`]);
        expect(x.posts).toHaveLength(1);
        expect(x.posts[0]?.body).toMatchObject({
            text: "That was close #clips",
            made_with_ai: true,
            paid_partnership: true,
        });
        expect(x.posts[0]?.key).toBeTruthy();
        expect(record).toMatchObject({ state: "published", url: "https://x.com/mixed_x/status/1000000000000000000" });
    });

    test("shows the price, and the far higher one for a link", async () => {
        saveTestClip(100);
        await connect("x");
        const plain = await look(request("x"));
        expect(plain.consent[0]).toContain("$0.015");
        const linked = await look(request("x", { caption: "Look https://example.com/a" }));
        expect(linked.consent[0]).toContain("$0.200");
        expect(linked.findings.some((finding) => finding.rule === "cost")).toBe(true);
    });

    test("refuses a text that is too long for the account", async () => {
        saveTestClip(100);
        await connect("x");
        const preview = await look(request("x", { caption: "a".repeat(281) }));
        expect(stops(preview).join()).toContain("281");
    });

    test("never posts twice when the answer of the post is lost", async () => {
        saveTestClip(100);
        await connect("x");
        posting.sites.x.postFault = "lost";
        await expect(post(request("x"))).rejects.toThrow("Nothing is sent again");
        expect(readPost(CLIP_ID, "x")?.state).toBe("unknown");
        posting.sites.x.postFault = "";
        const [record] = await refreshPosts(posting.deps, { signal });
        expect(record?.state).toBe("published");
        expect(posting.sites.x.posts).toHaveLength(1);
    });

    test("an answer of the post that is no JSON leaves the post unknown, not refused", async () => {
        saveTestClip(100);
        await connect("x");
        posting.sites.x.postFault = "unreadable";
        await expect(post(request("x"))).rejects.toThrow("Nothing is sent again");
        expect(readPost(CLIP_ID, "x")?.state).toBe("unknown");
        expect(posting.sites.x.posts).toHaveLength(1);
    });

    test("goes on after cut parts and a token that ends in the middle", async () => {
        saveTestClip(9 * MB);
        await connect("x");
        posting.sites.x.cutUploads = 1;
        posting.sites.x.expiresAfterParts = 2;
        posting.sites.x.pending = 2;
        const record = await post(request("x"));
        expect(record.state).toBe("published");
        expect(posting.sites.x.uploads).toBe(1);
        expect(posting.sites.x.posts).toHaveLength(1);
        expect(posting.sites.x.refreshes).toBeGreaterThan(0);
    });

    test("says why a post was refused, and it can be asked again", async () => {
        saveTestClip(100);
        await connect("x");
        posting.sites.x.postFault = "duplicate";
        await expect(post(request("x"))).rejects.toThrow("same text already");
        posting.sites.x.postFault = "credits";
        await expect(post(request("x"))).rejects.toThrow("no credit left");
        expect(readPost(CLIP_ID, "x")?.state).toBe("failed");
        posting.sites.x.postFault = "";
        expect((await post(request("x"))).state).toBe("published");
    });

    test("refuses another account", async () => {
        saveTestClip(100);
        posting.sites.x.handle = "someone_else";
        await expect(connect("x")).rejects.toThrow("@someone_else");
    });
});

describe("a post that waits for its time", () => {
    test("is sent once, when its time has come", async () => {
        saveTestClip(100);
        await connect("x");
        const record = await post(request("x", { at: soon() }));
        expect(record.state).toBe("planned");
        expect(posting.mac.armed).toBe(1);
        expect(posting.sites.x.uploads).toBe(0);
        expect(await due()).toEqual([]);
        posting.mac.later = 3_600_000 + 60_000;
        const [sent] = await due();
        expect(sent?.state).toBe("published");
        expect(posting.mac.disarmed).toBe(1);
        expect(await due()).toEqual([]);
        expect(posting.sites.x.posts).toHaveLength(1);
    });

    test("is not sent late by itself", async () => {
        saveTestClip(100);
        await connect("x");
        await post(request("x", { at: soon() }));
        posting.mac.later = 3_600_000 + 31 * 60_000;
        const [record] = await due();
        expect(record?.state).toBe("late");
        expect(record?.message).toContain("nothing was sent");
        expect(posting.sites.x.uploads).toBe(0);
    });

    test("is not sent when the movie changed after the approval", async () => {
        const movie = saveTestClip(100);
        await connect("x");
        await post(request("x", { at: soon() }));
        writeFileSync(movie, new Uint8Array(200));
        posting.mac.later = 3_600_000 + 60_000;
        const [record] = await due();
        expect(record?.state).toBe("late");
        expect(record?.message).toContain("not the one that was shown");
        expect(posting.sites.x.posts).toHaveLength(0);
    });

    test("goes on after a cut upload within the half hour", async () => {
        saveTestClip(100);
        await connect("x");
        await post(request("x", { at: soon() }));
        posting.sites.x.cutUploads = 4;
        posting.mac.later = 3_600_000 + 60_000;
        const [stopped] = await due();
        expect(stopped?.state).toBe("uploading");
        const [sent] = await due();
        expect(sent?.state).toBe("published");
        expect(posting.sites.x.posts).toHaveLength(1);
    });

    test("can be cancelled, and then nothing goes out", async () => {
        saveTestClip(100);
        await connect("x");
        await post(request("x", { at: soon() }));
        const cancelled = await changePlan(posting.deps, { clipId: CLIP_ID, platform: "x", at: null, signal });
        expect(cancelled.state).toBe("failed");
        expect(posting.mac.disarmed).toBe(1);
        posting.mac.later = 3_600_000 + 60_000;
        expect(await due()).toEqual([]);
        expect(posting.sites.x.uploads).toBe(0);
    });

    test("by hand is only a reminder", async () => {
        saveTestClip(100);
        await post(request("facebook", { at: soon() }));
        posting.mac.later = 3_600_000 + 60_000;
        const [record] = await due();
        expect(record?.state).toBe("late");
        expect(posting.mac.opened).toEqual([]);
    });

    test("refuses a time that is past", async () => {
        saveTestClip(100);
        await connect("x");
        const past = new Date(Date.now() - 60_000).toISOString();
        expect(stops(await look(request("x", { at: past }))).join()).toContain("past");
    });
});

describe("an earlier try that reached the site", () => {
    /** A site that already holds "remote-1", and a record of that try in the given state, with another text. */
    function cutTry(state: "uploading" | "late" | "failed", status?: Publisher["status"]) {
        saveTestClip(2_000_000);
        const site = ["remote-1"];
        const publisher: Publisher = {
            ...createManual(),
            id: "test",
            capabilities: { ...createManual().capabilities, posts: true },
            prepare: async () => ({ id: `remote-${site.length + 1}`, data: {}, secret: null }),
            upload: async () => {},
            publish: async (_context, remote) => {
                site.push(remote.id);
                return remote;
            },
            status:
                status ??
                (async (_context, remote) => ({
                    state: site.includes(remote.id) ? "published" : "uploading",
                    message: null,
                    postId: remote.id,
                })),
            link: async () => null,
            afterwards: () => [],
        };
        posting.deps.publishers = [publisher];
        const asked = request("tiktok", { publisher: "test" });
        const at = new Date(Date.now() - 40 * 60_000).toISOString();
        savePost({
            version: 1,
            clipId: CLIP_ID,
            channelId: CHANNEL_ID,
            platform: "tiktok",
            publisher: "test",
            state,
            message: "cut",
            url: null,
            afterwards: [],
            movie: "movie.mp4",
            caption: "older text",
            fingerprint: "older",
            remote: { id: "remote-1", data: {} },
            plan: { ...asked, at },
            startedAt: at,
            updatedAt: at,
        });
        return { site, asked };
    }

    for (const state of ["uploading", "late", "failed"] as const) {
        test(`is not sent twice when the ${state} try had reached the site`, async () => {
            const { site, asked } = cutTry(state);
            await expect(post(asked)).rejects.toThrow("went through after all");
            expect(site).toEqual(["remote-1"]);
            expect(readPost(CLIP_ID, "tiktok")?.state).toBe("published");
        });
    }

    test('is not sent while the site cannot say, and goes out after "It is not out"', async () => {
        // Only the old try cannot be asked about; the new one answers.
        const { site, asked } = cutTry("late", async (_context, remote) => {
            if (remote.id === "remote-1") {
                throw new Error("the network is down");
            }

            return { state: "published", message: null, postId: remote.id };
        });
        await expect(post(asked)).rejects.toThrow("--forget");
        expect(site).toEqual(["remote-1"]);
        expect(await forgetPost(CLIP_ID, "tiktok")).toMatchObject({ remote: null });
        await post(asked);
        expect(site).toEqual(["remote-1", "remote-2"]);
    });
});
