import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { testChildEnv } from "@genesiscz/utils/test/child-env";
import { Command } from "commander";
import { registerExportCommand } from "../../commands/export";
import { registerPostCommands } from "../../commands/post";
import { pickMethod } from "../../commands/publishers";
import { registerPublishingCommands } from "../../commands/publishing";
import { setPaused } from "../auto";
import { readChannels, saveChannels } from "../channels";
import { readClip, saveClip } from "../clip";
import { newCompilation } from "../compilation/store";
import { startClipsService } from "../service/service";
import { QUIET_MAC, quietClock } from "../service/test-service";
import { profilesDir, setProfilesDir } from "../settings";
import { connectAccount, disconnectAccount, listPublishers } from "./accounts";
import { hashtagsOf, mentionsOf } from "./caption-parts";
import { indexFirst } from "./clip-file";
import { loginFault, withoutSecrets } from "./http";
import { type PostRequest, previewPost } from "./post-preview";
import { changePost, postHeld, postLockPath, readPost } from "./post-record";
import { parseTime } from "./post-request";
import { finishByHand, forgetPost, type PostRun, refreshPosts, startPost } from "./posting";
import { addViews, listPublications, recordPublished } from "./publications";
import { CHANNEL_ID, CLIP_ID, fakePosting, saveTestClip, type TestPosting, testHome } from "./test-posting";
import { quoteLongIds } from "./tiktok/api";
import { nextPart, partRange, planParts, sendParts } from "./tiktok/upload";
import type { Platform } from "./types";
import { countDueViews } from "./view-counts";

const signal = new AbortController().signal;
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

const run: PostRun = { signal, progress: () => {} };
const quiet = { signal, say: () => {} };

function connect(platform: "tiktok" | "instagram", values: Record<string, string> = {}) {
    const method = platform === "tiktok" ? "browser" : "token";
    const given =
        platform === "tiktok"
            ? { clientKey: "fake-key", clientSecret: "fake-client-secret", direct: "yes", ...values }
            : { accessToken: posting.sites.instagram.token, ...values };
    return connectAccount(
        posting.deps,
        { publisher: platform, channelId: CHANNEL_ID, platform, method, values: given },
        quiet
    );
}

const request = (platform: Platform, more: Partial<PostRequest> = {}): PostRequest => ({
    clipId: CLIP_ID,
    channelId: CHANNEL_ID,
    platform,
    caption: "That was close #clips",
    ...more,
});
const look = async (asked: PostRequest) => (await previewPost(posting.deps, asked, signal)).preview;

async function post(asked: PostRequest, use = run) {
    const { fingerprint } = await look(asked);
    return startPost(posting.deps, { ...asked, fingerprint }, use);
}

const stops = (preview: Awaited<ReturnType<typeof look>>) =>
    preview.findings.filter((finding) => finding.status === "missing").map((finding) => finding.message);

/** Everything the tool saved outside the vault, as one text. */
function savedText(dir = home): string {
    return readdirSync(dir)
        .map((name) => {
            const path = join(dir, name);

            if (statSync(path).isDirectory()) {
                return savedText(path);
            }

            return name.endsWith(".mp4") ? "" : readFileSync(path, "utf8");
        })
        .join("\n");
}

describe("the parts of a TikTok upload", () => {
    test("follow the documented sizes, with the rest in the last part", () => {
        // The example of the document: 50 000 123 bytes are five parts, and the last one has 10 000 123.
        expect(planParts(50_000_123)).toEqual({ chunkSize: 10_000_000, count: 5 });
        expect(partRange(50_000_123, 4)).toEqual({ from: 40_000_000, to: 50_000_123 });
        expect(planParts(4_194_304)).toEqual({ chunkSize: 4_194_304, count: 1 });
    });

    test("go on after the received bytes and never in the middle of a part", () => {
        expect(nextPart(50_000_123, 20_000_000)).toBe(2);
        expect(nextPart(50_000_123, 19_999_999)).toBe(2);
        expect(nextPart(50_000_123, 50_000_123)).toBe(5);
        expect(nextPart(50_000_123, 23_000_000)).toBeNull();
    });

    test("keep every digit of a post id", () => {
        const text = '{"publicaly_available_post_id":[7584037896080918529, 7584037896080918531]}';
        expect(quoteLongIds(text)).toBe(
            '{"publicaly_available_post_id":["7584037896080918529", "7584037896080918531"]}'
        );
        expect(quoteLongIds('{"publicaly_available_post_id":[]}')).toBe('{"publicaly_available_post_id":[]}');
    });
});

test("a caption's hashtags and tagged names are counted, and a name in an address is none", () => {
    const caption = "Zas to #klip #ještě_jeden @alice.b https://www.tiktok.com/@bob mail@example.com";
    expect(hashtagsOf(caption)).toEqual(["#klip", "#ještě_jeden"]);
    expect(mentionsOf(caption)).toEqual(["@alice.b"]);
});

test("a movie with its index at the end is seen", async () => {
    const box = (kind: string, size: number) => {
        const bytes = Buffer.alloc(size);
        bytes.writeUInt32BE(size, 0);
        bytes.write(kind, 4, "latin1");
        return bytes;
    };
    const path = join(home, "a.mp4");
    writeFileSync(path, Buffer.concat([box("ftyp", 24), box("free", 8), box("mdat", 40), box("moov", 16)]));
    expect(await indexFirst(path)).toBe(false);
    writeFileSync(path, Buffer.concat([box("ftyp", 24), box("moov", 16), box("mdat", 40)]));
    expect(await indexFirst(path)).toBe(true);
    writeFileSync(path, "no movie at all, only text");
    expect(await indexFirst(path)).toBeNull();
});

test("a site's sentence loses the addresses and codes it repeats", () => {
    expect(withoutSecrets("See https://example.com/cb?code=abc123 or code=abc123.")).toBe("See ... or code=...");
});

test("a login that was not renewed says it in the app's own words", () => {
    const fault = loginFault("X", "invalid_client", "Go to https://example.com/cb?code=abc123");
    expect(fault.message).toBe("X did not renew your login: it does not know the app of this login. Sign in again.");
    expect(loginFault("X", "see https://example.com", undefined).message).toBe(
        "X did not renew your login. Sign in again."
    );
});

test("a day or an hour that the calendar does not have is no time", () => {
    expect(() => parseTime("2026-02-30 10:00")).toThrow("is no time");
    expect(() => parseTime("2026-12-29 24:00")).toThrow("is no time");
    expect(() => parseTime("2026-04-31T10:00:00+02:00")).toThrow("is no time");
    expect(parseTime("2028-02-29T10:00:00+01:00")).toBe("2028-02-29T09:00:00.000Z");
});

test("a lock of a post that cannot be read any more holds nothing", () => {
    mkdirSync(postLockPath(CLIP_ID, "tiktok"), { recursive: true });
    expect(postHeld(CLIP_ID, "tiktok")).toBe(false);
});

test("a site's sentence loses a token it repeats", () => {
    expect(withoutSecrets(`Malformed access token ${"E".repeat(60)}`)).toBe("Malformed access token ...");
});

describe("connecting an account", () => {
    test("keeps tokens and the app's secret in the vault only", async () => {
        saveTestClip(10);
        const account = await connect("tiktok");
        expect(account.connection).toMatchObject({ publisher: "tiktok", handle: "mixed.one", accountId: "open-1" });
        expect([...posting.secrets.keys()].sort()).toEqual(["clips/tiktok/app", "clips/tiktok/mixed-one/tiktok"]);
        const text = savedText();
        expect(text).toContain('"accountId": "open-1"');
        expect(text).not.toContain("fake-access-token");
        expect(text).not.toContain("fake-client-secret");
        const [row] = await listPublishers(posting.deps);
        expect(row).toMatchObject({ id: "tiktok", savedAppFields: ["clientKey", "clientSecret"] });
        expect(SafeJSON.stringify(row)).not.toContain("fake-client-secret");

        expect(await disconnectAccount(posting.deps, { channelId: CHANNEL_ID, platform: "tiktok" })).toBe(true);
        expect([...posting.secrets.keys()]).toEqual(["clips/tiktok/app"]);
        expect(readChannels().channels[0]?.accounts.find((a) => a.platform === "tiktok")?.connection).toBeUndefined();
    });

    test("saves nothing when another account signed in", async () => {
        saveTestClip(10);
        posting.sites.tiktok.handle = "somebody.else";
        await expect(connect("tiktok")).rejects.toThrow(
            "@somebody.else, but the tiktok account of Mixed one is @mixed.one"
        );
        expect(posting.secrets.size).toBe(0);
    });

    test("takes the account's number when Instagram lists no account", async () => {
        saveTestClip(10);
        posting.sites.instagram.listed = false;
        await expect(connect("instagram")).rejects.toThrow("give the account number");
        expect((await connect("instagram", { accountId: "178410001" })).connection?.handle).toBe("mixed.reels");
    });

    test("never repeats a wrong token that Meta puts into its answer", async () => {
        saveTestClip(10);
        const wrong = "EAAGwrong00000000000000000000000000000000000000009";
        const error = await connect("instagram", { accessToken: wrong }).catch((e: Error) => e);
        expect(String(error)).toContain("signed you out. Sign in again");
        expect(String(error)).not.toContain(wrong);
    });
});

describe("a TikTok draft", () => {
    test("goes out in parts, waits for the person, and gets its link after the person posts it", async () => {
        saveTestClip(25_000_000);
        await connect("tiktok");
        const preview = await look(request("tiktok"));
        expect(preview).toMatchObject({ publisher: "tiktok", ready: true, posts: true, consent: [] });
        expect(preview.account).toMatchObject({ handle: "mixed.one", name: "Mixed One" });
        const sent: Array<number | null> = [];
        const record = await post(request("tiktok"), { signal, progress: (fraction) => void sent.push(fraction) });

        expect(record.state).toBe("needs-person");
        expect(record.afterwards.join(" ")).toContain("Paste the caption");
        expect(posting.sites.tiktok.parts).toEqual([10_000_000, 15_000_000]);
        expect(sent).toContain(0.4);
        expect(listPublications()).toEqual([]);
        // A second try finds the waiting draft.
        expect(stops(await look(request("tiktok"))).join()).toContain("already went to tiktok");

        posting.sites.tiktok.status = "PUBLISH_COMPLETE";
        expect((await refreshPosts(posting.deps, { signal }))[0]).toMatchObject({ state: "published", url: null });
        expect(listPublications()).toMatchObject([{ platform: "tiktok", url: null }]);
        posting.sites.tiktok.postIds = "7584037896080918529";
        const url = "https://www.tiktok.com/@mixed.one/video/7584037896080918529";
        expect((await refreshPosts(posting.deps, { signal }))[0]).toMatchObject({ state: "published", url });
        expect(listPublications()).toMatchObject([{ clipId: CLIP_ID, channelId: CHANNEL_ID, url }]);
        await expect(post(request("tiktok"))).rejects.toThrow("already on tiktok");
        expect(savedText()).not.toContain("fake-upload-token");
    });

    test("that he linked in the file of before is published for the next writer too", async () => {
        saveTestClip(10);
        await connect("tiktok");
        await post(request("tiktok"));
        const url = "https://www.tiktok.com/@mixed.one/video/1";
        const channels = readChannels();
        saveChannels({
            ...channels,
            publications: [
                { clipId: CLIP_ID, channelId: CHANNEL_ID, platform: "tiktok", url, submittedAt: null, views: [] },
            ],
        });
        let seen: string | undefined;
        const saved = changePost({ clipId: CLIP_ID, platform: "tiktok" }, (now) => {
            seen = now?.state;
            return { ...(now as NonNullable<typeof now>), state: "processing" };
        });
        expect(seen).toBe("published");
        expect(saved).toMatchObject({ state: "published", url, afterwards: [] });
        expect(readPost(CLIP_ID, "tiktok")?.state).toBe("published");
    });

    test("asks what arrived when the answer to a part is lost, and sends no part twice", async () => {
        saveTestClip(25_000_000);
        await connect("tiktok");
        posting.sites.cutUploads = 1;
        expect((await post(request("tiktok"))).state).toBe("needs-person");
        expect(posting.sites.tiktok.parts).toEqual([10_000_000, 15_000_000]);
    });

    test("goes on in a later run with the parts that are missing", async () => {
        saveTestClip(35_000_000);
        await connect("tiktok");
        const stop = new AbortController();
        const first = post(request("tiktok"), {
            signal: stop.signal,
            progress: (fraction) => {
                if (fraction !== null && fraction > 0.2) {
                    stop.abort();
                }
            },
        });
        await expect(first).rejects.toThrow();
        expect(readPost(CLIP_ID, "tiktok")).toMatchObject({ state: "uploading", message: "Stopped. It can go on." });
        expect((await look(request("tiktok"))).resumes).toBe(true);
        expect((await post(request("tiktok"))).state).toBe("needs-person");
        expect(posting.sites.tiktok.parts).toEqual([10_000_000, 10_000_000, 15_000_000]);
        expect(posting.sites.tiktok.uploads).toBe(1);
        expect([...posting.secrets.keys()].some((key) => key.includes(CLIP_ID))).toBe(false);
    });

    test("asks for a new upload address when the old one has ended", async () => {
        saveTestClip(12_000_000);
        await connect("tiktok");
        posting.sites.tiktok.endedUpload = 1;
        expect((await post(request("tiktok"))).state).toBe("needs-person");
        expect(posting.sites.tiktok.uploads).toBe(2);
    });

    test("renews an ended login once, although many calls need it", async () => {
        saveTestClip(12_000_000);
        await connect("tiktok");
        posting.mac.later = 3 * 3_600_000;
        await Promise.all([look(request("tiktok")), look(request("tiktok"))]);
        expect(posting.sites.refreshes).toBe(1);
        // The site takes the token away before its time: one more renewal, then it works.
        posting.sites.accessToken = "act.changed-at-the-site";
        expect((await look(request("tiktok"))).ready).toBe(true);
        expect(posting.sites.refreshes).toBe(2);
        posting.sites.refreshToken = "gone";
        posting.sites.accessToken = "gone";
        expect(stops(await look(request("tiktok"))).join()).toContain("signed you out. Sign in again");
    });

    test("says the limit of drafts in words and can be tried again", async () => {
        saveTestClip(10);
        await connect("tiktok");
        posting.sites.tiktok.initError = "spam_risk_too_many_pending_share";
        await expect(post(request("tiktok"))).rejects.toThrow("Five drafts");
        expect(readPost(CLIP_ID, "tiktok")?.state).toBe("failed");
        posting.sites.tiktok.initError = "";
        expect((await post(request("tiktok"))).state).toBe("needs-person");
    });
});

describe("a direct TikTok post", () => {
    const direct = (settings: Record<string, string>, more: Partial<PostRequest> = {}) =>
        request("tiktok", { settings: { way: "direct", ...settings }, ...more });

    test("has no default audience, and a paid post cannot be private", async () => {
        saveTestClip(10);
        await connect("tiktok");
        const open = await look(direct({}));
        expect(stops(open)).toEqual(["Choose: Who can see it (PUBLIC_TO_EVERYONE, MUTUAL_FOLLOW_FRIENDS, SELF_ONLY)"]);
        expect(open.fields.find((field) => field.id === "comments")?.value).toBe("no");
        expect(open.consent[0]).toBe("By posting, you agree to TikTok's Music Usage Confirmation.");
        const paid = await look(direct({ privacy: "SELF_ONLY" }, { disclosure: "paid" }));
        expect(stops(paid).join()).toContain("A paid partnership cannot be private");
        expect(paid.consent.join()).toContain("Branded Content Policy");
        expect(stops(await look(direct({ privacy: "SELF_ONLY", stitch: "yes" }))).join()).toContain("Switched off");
    });

    test("sends the shown choices, and says what an app without an audit may not do", async () => {
        saveTestClip(10);
        await connect("tiktok");
        posting.sites.tiktok.initError = "unaudited_client_can_only_post_to_private_accounts";
        const chosen = direct({ privacy: "SELF_ONLY", comments: "yes" }, { coverSec: 2 });
        await expect(post(chosen)).rejects.toThrow("Send a draft instead");
        posting.sites.tiktok.initError = "";
        await post(chosen);
        expect(posting.sites.tiktok.body).toMatchObject({
            post_info: {
                title: "That was close #clips",
                privacy_level: "SELF_ONLY",
                disable_comment: false,
                disable_duet: true,
                video_cover_timestamp_ms: 2000,
                brand_content_toggle: false,
            },
        });
    });

    test("is not offered when the login allows drafts only", async () => {
        saveTestClip(10);
        posting.sites.tiktok.scopes = "user.info.basic,user.info.profile,video.upload";
        await connect("tiktok");
        expect(stops(await look(direct({ privacy: "SELF_ONLY" }))).join()).toContain("allows drafts only");
        expect((await look(request("tiktok"))).ready).toBe(true);
    });
});

describe("an Instagram reel", () => {
    test("is uploaded, published and recorded with its link", async () => {
        saveTestClip(1000);
        await connect("instagram");
        const record = await post(request("instagram", { settings: { feed: "no" }, disclosure: "paid", coverSec: 1 }));
        expect(record).toMatchObject({ state: "published", url: "https://www.instagram.com/reel/FAKE/" });
        expect(posting.sites.instagram.body).toMatchObject({
            media_type: "REELS",
            upload_type: "resumable",
            thumb_offset: 1000,
            share_to_feed: false,
            is_paid_partnership: true,
        });
        expect(listPublications()).toMatchObject([{ platform: "instagram", url: record.url }]);
    });

    test("goes on after a cut from the byte that Instagram has", async () => {
        saveTestClip(1000);
        await connect("instagram");
        posting.sites.instagram.cutAt = 400;
        await expect(post(request("instagram"))).rejects.toThrow("did not take the file");
        expect(readPost(CLIP_ID, "instagram")?.state).toBe("uploading");
        expect((await post(request("instagram"))).state).toBe("published");
        expect(posting.sites.instagram.received).toBe(1000);
        expect(posting.sites.instagram.published).toBe(1);
    });

    test("is never published twice when the last answer is lost", async () => {
        saveTestClip(1000);
        await connect("instagram");
        posting.sites.instagram.loseAnswer = true;
        await expect(post(request("instagram"))).rejects.toThrow("the reel may be public");
        expect(readPost(CLIP_ID, "instagram")?.state).toBe("unknown");
        expect(stops(await look(request("instagram", { caption: "Another text" }))).join()).toContain("may be public");
        expect(await post(request("instagram"))).toMatchObject({ state: "published", url: null });
        expect(posting.sites.instagram.published).toBe(1);
        const url = "https://www.instagram.com/reel/BYHAND/";
        await finishByHand(CLIP_ID, "instagram", url);
        expect(listPublications()).toMatchObject([{ url }]);
    });

    test("stays unknown while Instagram does not say that it is public, until a person looked", async () => {
        saveTestClip(1000);
        await connect("instagram");
        Object.assign(posting.sites.instagram, { loseAnswer: true, saysFinished: true });
        await expect(post(request("instagram"))).rejects.toThrow("may be public");
        await expect(post(request("instagram"))).rejects.toThrow("may be public");
        expect(posting.sites.instagram.published).toBe(1);
        expect((await refreshPosts(posting.deps, { signal }))[0]?.state).toBe("unknown");
        await forgetPost(CLIP_ID, "instagram");
        Object.assign(posting.sites.instagram, { loseAnswer: false, saysFinished: false });
        expect((await post(request("instagram"))).state).toBe("published");
    });
    test("stops at the limits before anything is sent", async () => {
        saveTestClip(1000);
        await connect("instagram");
        posting.sites.instagram.used = 50;
        const caption = Array.from({ length: 31 }, (_, index) => `#tag${index}`).join(" ");
        const found = stops(await look(request("instagram", { caption }))).join();
        expect(found).toContain("50 posts of the last 24 hours");
        expect(found).toContain("30 hashtags, the caption has 31");
        expect(posting.sites.count("/media")).toBe(0);
    });
});

describe("any post", () => {
    test("by hand copies the caption, shows the file, opens the page and waits for the link", async () => {
        const movie = saveTestClip(10);
        const record = await post(request("tiktok"));
        expect(record).toMatchObject({ publisher: "manual", state: "needs-person" });
        expect(posting.mac).toMatchObject({ copied: "That was close #clips", shown: [movie] });
        expect(posting.mac.opened).toEqual(["https://www.tiktok.com/tiktokstudio/upload"]);
        expect(listPublications()).toEqual([]);
        const url = "https://www.tiktok.com/@mixed.one/video/1";
        expect(await finishByHand(CLIP_ID, "tiktok", url)).toMatchObject({ state: "published", url });
        expect(listPublications()).toMatchObject([{ url }]);
        await expect(forgetPost(CLIP_ID, "tiktok")).rejects.toThrow(url);
    });

    test("is refused when it is not the one that was shown", async () => {
        saveTestClip(10);
        const { fingerprint } = await look(request("tiktok"));
        const other = startPost(posting.deps, { ...request("tiktok", { caption: "Other" }), fingerprint }, run);
        await expect(other).rejects.toThrow("not the one that was shown");
        expect(posting.mac.opened).toEqual([]);
        expect(readPost(CLIP_ID, "tiktok")).toBeNull();
    });

    test("is refused when the programme's rules are not met", async () => {
        saveTestClip(10);
        posting.deps.check = async ({ movie }) => ({
            verdict: "refused",
            findings: [{ rule: "screen", status: "missing", message: "the link is not readable" }],
            suggestedCaption: "",
            movie,
            channel: CHANNEL_ID,
            streamer: "streamer-a",
        });
        const preview = await look(request("tiktok"));
        expect(preview.ready).toBe(false);
        await expect(post(request("tiktok"))).rejects.toThrow("the link is not readable");
        expect(posting.mac.opened).toEqual([]);
    });

    test("of a programme that pays asks for the label, and warns about a link in the picture on TikTok", async () => {
        saveTestClip(10);
        await connect("tiktok");
        const profiles = join(home, "profiles");
        mkdirSync(profiles);
        const rules = { onScreen: ["kick.com/streamera"], pay: { kind: "per-views", czk: 500 } };
        const clippingPolicy = { verdict: "official-program", program: { name: "Bounty", rules } };
        writeFileSync(join(profiles, "streamer-a.json"), SafeJSON.stringify({ slug: "streamer-a", clippingPolicy }));
        await setProfilesDir(profiles);
        const preview = await look(request("tiktok"));
        expect(stops(preview).join()).toContain("Bounty pays for clips");
        expect(preview.findings.map((finding) => finding.rule)).toContain("tiktok-promotion");
        const labelled = await look(request("tiktok", { disclosure: "paid" }));
        expect(labelled.ready).toBe(true);
        expect(labelled.afterwards.join()).toContain("paid partnership");
    });

    test("goes to one channel, also while the first post still waits for the person", async () => {
        saveTestClip(10);
        const file = readChannels();
        const second = { id: "second", name: "Second", scope: { kind: "mixed" as const }, accounts: [] };
        saveChannels({ ...file, channels: [...file.channels, second] });
        await post(request("tiktok"));
        const found = stops(await look(request("facebook", { channelId: "second" }))).join();
        expect(found).toContain("already goes to the channel mixed-one");
        expect(stops(await look(request("facebook")))).toEqual([]);
    });
    test("of a clip without a finished movie is refused", async () => {
        rmSync(saveTestClip(10));
        await expect(look(request("tiktok"))).rejects.toThrow("Export it first");
    });
});

describe("publications", () => {
    const now = "2026-01-01T00:00:00.000Z";
    const where = { clipId: CLIP_ID, channelId: CHANNEL_ID, platform: "tiktok" as const, submitted: false, now };
    const url = "https://www.tiktok.com/@mixed.one/video/1";

    test("one clip goes to one channel, and the same place keeps its link", () => {
        saveTestClip(10);
        const file = readChannels();
        saveChannels({ ...file, channels: [...file.channels, { ...file.channels[0], id: "second" }] });
        recordPublished({ ...where, url });
        expect(recordPublished({ ...where, url: null, submitted: true })).toMatchObject({ url, submittedAt: now });
        expect(listPublications()).toHaveLength(1);
        expect(() => recordPublished({ ...where, channelId: "second", url: null })).toThrow("one clip goes to one");
    });

    test("an older row moves into the post record at its next write, with its views", () => {
        saveTestClip(10);
        const old = { clipId: CLIP_ID, channelId: CHANNEL_ID, platform: "tiktok" as const, url, submittedAt: now };
        saveChannels({ ...readChannels(), publications: [{ ...old, views: [{ at: now, count: 5 }] }] });
        expect(listPublications()).toMatchObject([{ url, views: [{ count: 5 }] }]);
        addViews(where, 9, "2026-01-02T00:00:00.000Z");
        expect(readChannels().publications).toEqual([]);
        expect(listPublications()).toMatchObject([{ url, submittedAt: now, views: [{ count: 5 }, { count: 9 }] }]);
    });

    test("the views of a due link are read once, one bad link stops nothing, and Stop all reads none", async () => {
        saveTestClip(10);
        const other = "clip-other";
        saveClip({ ...readClip(CLIP_ID), id: other });
        recordPublished({ ...where, url });
        recordPublished({ ...where, clipId: other, url: "https://www.tiktok.com/@mixed.one/video/2" });
        const seen: string[] = [];
        const read = async (link: string) => {
            seen.push(link);

            if (link.endsWith("/1")) {
                throw new Error("the site did not answer");
            }

            return 70;
        };
        const at = Date.parse("2026-02-01T00:00:00.000Z");

        await setPaused(true);
        expect(await countDueViews({ read, now: () => at })).toEqual({ asked: 0, counted: 0 });
        await setPaused(false);
        expect(await countDueViews({ read, now: () => at })).toEqual({ asked: 2, counted: 1 });
        // A link that gave nothing is not asked again before its day is over.
        expect(await countDueViews({ read, now: () => at + 60 * 60_000 })).toEqual({ asked: 0, counted: 0 });
        expect(await countDueViews({ read, now: () => at + 21 * 60 * 60_000 })).toEqual({ asked: 2, counted: 1 });
        const counts = listPublications().find((row) => row.clipId === other)?.views;
        expect(seen).toHaveLength(4);
        expect(counts?.map(({ count }) => count)).toEqual([70, 70]);
    });

    test("a number is not written to a link that was given while the site was asked", async () => {
        saveTestClip(10);
        recordPublished({ ...where, url });
        const read = async () => {
            recordPublished({ ...where, url: `${url}9` });
            return 70;
        };

        const at = Date.parse("2026-02-01T00:00:00.000Z");
        expect(await countDueViews({ read, now: () => at })).toEqual({ asked: 1, counted: 0 });
        expect(listPublications().flatMap((row) => row.views)).toEqual([]);
    });

    test("the service looks at the network when the views are due, also when no job made it look", async () => {
        saveTestClip(10);
        recordPublished({ ...where, url });
        let isOffline = true;
        const mac = {
            read: async () => ({ ...QUIET_MAC, at: Date.now(), offline: isOffline }),
            forget: () => undefined,
        };
        const asked = Promise.withResolvers<string>();
        const start = await startClipsService({
            dir: join(home, "svc"),
            idleMs: 0,
            mac,
            viewsAfterMs: 500,
            viewsEveryMs: 100,
            deps: {
                clock: quietClock,
                posting: posting.deps,
                readViews: async (link) => {
                    asked.resolve(link);
                    return 5;
                },
            },
        });

        if (start.status !== "started") {
            throw new Error("another service answered");
        }

        try {
            isOffline = false;
            expect(await asked.promise).toBe(url);
        } finally {
            start.service.stop("test");
            await start.service.stopped;
        }
    });

    test("that two programs record at once are all there", async () => {
        saveTestClip(10);
        const ids = Array.from({ length: 40 }, (_, at) => `clip-${at}`);
        const clip = readClip(CLIP_ID);

        for (const id of ids) {
            saveClip({ ...clip, id });
        }

        const script = join(import.meta.dir, "publications.ts");
        const write = (half: number) => {
            const list = SafeJSON.stringify(ids.filter((_, at) => at % 2 === half));
            const code = `const { recordPublished } = await import(${SafeJSON.stringify(script)}); for (const clipId of ${list}) { recordPublished({ ...${SafeJSON.stringify(where)}, clipId, url: null }); await Bun.sleep(2); }`;
            return Bun.spawn([process.execPath, "-e", code], { env: testChildEnv({ GENESIS_TOOLS_HOME: home }) })
                .exited;
        };
        expect(await Promise.all([write(0), write(1)])).toEqual([0, 0]);
        expect(listPublications()).toHaveLength(ids.length);
    });
});

test("the preview of a video of many clips has no note about the title, the credit or the profile of one clip", async () => {
    saveTestClip(10);
    const notes = async () =>
        (await look(request("youtube", { caption: undefined }))).findings
            .filter(({ rule }) => rule === "caption")
            .map(({ message }) => message);
    expect(await notes()).toContain("No title is saved. Write one, or ask Claude for titles first.");

    const { id } = newCompilation({ title: "A week", format: "16x9" });
    saveClip({ ...readClip(CLIP_ID), streamer: null, origin: { kind: "compilation", compilation: id } });
    // Nothing is in this video yet, so its text is empty, and that is all there is to say.
    expect(await notes()).toEqual(["the caption is empty"]);
});

describe("clips posts", () => {
    test("takes a link or the word that it is not there, never both at once", async () => {
        const program = new Command();
        registerPostCommands(program);
        const run = program.parseAsync(["posts", CLIP_ID, "--link", "https://x.com/a/status/1", "--forget"], {
            from: "user",
        });
        await expect(run).rejects.toThrow("Give one of them");
    });
});

describe("clips export", () => {
    test.each(["--platform", "--level", "--loudness"])("%s without a value names the choices", async (flag) => {
        const said = spyOn(out, "printlnErr").mockImplementation(() => {});
        const program = new Command().exitOverride();
        registerExportCommand(program);

        try {
            await program.parseAsync(["export", "no-such-clip", flag], { from: "user" });
            expect(said.mock.calls.flat().join("\n")).toContain(flag);
            expect(process.exitCode).toBe(1);
        } finally {
            process.exitCode = 0;
            said.mockRestore();
        }
    });
});

describe("clips config", () => {
    test("saves nothing when one of the values is wrong", async () => {
        const program = new Command();
        registerPublishingCommands(program);
        const before = await profilesDir();
        const run = program.parseAsync(["config", "--profiles-dir", "/tmp/elsewhere", "--clean-chat", "maybe"], {
            from: "user",
        });
        await expect(run).rejects.toThrow("--clean-chat takes on or off");
        expect(await profilesDir()).toBe(before);
    });
});

test("a time without an offset is checked against the clock of this Mac, with a T too", () => {
    const zone = env.get("TZ");
    env.testing.set("TZ", "Europe/Prague");

    try {
        // That hour is skipped in the night of the change to summer time.
        expect(() => parseTime("2027-03-28T02:30")).toThrow("is no time");
        expect(() => parseTime("2027-03-28 02:30")).toThrow("is no time");
        expect(parseTime("2027-03-28T02:30:00+01:00")).toBe("2027-03-28T01:30:00.000Z");
        expect(parseTime("2027-03-28T04:00")).toBe("2027-03-28T02:00:00.000Z");
    } finally {
        if (zone === undefined) {
            env.testing.unset("TZ");
        } else {
            env.testing.set("TZ", zone);
        }
    }
});

test("a login method that nobody has is refused, also when there is only one", async () => {
    const methods = [{ id: "token", title: "Token", about: "", redirectUrl: null, fields: [] }];
    await expect(pickMethod(methods, "oauth")).rejects.toThrow("Use one of: token");
    await expect(pickMethod(methods, "token")).resolves.toBe(methods[0]);
});

test("a reconnect without a handle keeps the account that was connected", async () => {
    saveTestClip(10);
    await connect("tiktok");
    posting.sites.tiktok.handle = undefined as unknown as string;
    posting.sites.tiktok.openId = "open-2";
    await expect(connect("tiktok")).rejects.toThrow("not the account that is connected");
    expect(readChannels().channels[0]?.accounts.find((a) => a.platform === "tiktok")?.connection).toMatchObject({
        accountId: "open-1",
    });
});

test("one refused part opens one new upload, also when the question after it opened it already", async () => {
    const path = join(home, "part.mp4");
    writeFileSync(path, "0123456789");
    let puts = 0;
    let opened = 0;
    const done = { status: "PROCESSING_UPLOAD", uploaded_bytes: 5 };
    const http = async ({ method }: { method?: string }) => ({
        status: method === "PUT" ? (++puts === 1 ? 403 : 201) : 200,
        headers: new Headers(),
        text: SafeJSON.stringify({ data: done, error: { code: "ok" } }),
    });
    const context = {
        http,
        signal,
        host: { sleep: async () => {} },
        withToken: <T>(call: (token: string) => Promise<T>) => call("token"),
    };
    const remote = { id: "p1", data: {}, secret: "https://upload.example/1" };

    await sendParts({
        context: context as unknown as Parameters<typeof sendParts>[0]["context"],
        endpoints: { api: "https://api.example", isUploadUrl: () => true } as unknown as Parameters<
            typeof sendParts
        >[0]["endpoints"],
        clip: { path, bytes: 10 } as Parameters<typeof sendParts>[0]["clip"],
        remote,
        io: {
            resumed: false,
            mayBeWhole: false,
            progress: () => {},
            moved: async () => {},
            sending: async () => {},
            refused: async () => {},
            has: async () => {},
        },
        again: async () => {
            opened++;
            return { ...remote, id: "p2" };
        },
    });

    expect([opened, puts]).toEqual([1, 2]);
});
