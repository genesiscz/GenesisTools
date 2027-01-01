import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProvider, Clip as SiteClip } from "@app/video/clips/types";
import { env } from "@genesiscz/utils/env";
import type { Clip } from "../clip";
import { readTyped } from "./input";
import { BrowseSources, KEPT_MS, Kept } from "./sources";
import { changeTake, createTake, readTake, runTake, type TakeDeps } from "./takes";

let home: string;
const before = env.tools.getHome();

beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "browse-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
});

afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", before);
    rmSync(home, { recursive: true, force: true });
});

const siteClip = (id: string): SiteClip => ({
    provider: "kick",
    id,
    title: `Clip ${id}`,
    pageUrl: `https://kick.com/streamer-a/clips/${id}`,
    mediaUrl: `https://example.com/${id}.m3u8`,
    thumbnailUrl: null,
    durationSec: 30,
    views: 5,
    likes: 0,
    createdAt: "2026-12-27T12:00:00.000Z",
    channel: "streamer-a",
    channelName: "Streamer A",
    creator: "alice",
    category: null,
    mature: false,
    streamId: null,
    vodOffsetSec: null,
});

describe("what the field holds", () => {
    test("a name, a channel, and addresses with the refused lines", () => {
        expect(readTyped("  Streamer-A ")).toEqual({ kind: "name", name: "streamer-a" });
        expect(readTyped("kick.com/streamer-a")).toEqual({ kind: "channel", site: "kick", channel: "streamer-a" });
        const typed = readTyped(
            "https://kick.com/streamer-a/clips/clip_01ARZ3NDEKTSV4RRFFQ69G5FAV\nhttps://www.twitch.tv/videos/2700000001\nsomething else\nhttps://kick.com/streamer-a"
        );
        expect(typed.kind).toBe("addresses");

        if (typed.kind !== "addresses") {
            return;
        }

        expect(typed.items.map((item) => item.kind)).toEqual(["clip", "stream"]);
        expect(typed.refused.map((row) => row.line)).toEqual(["something else", "https://kick.com/streamer-a"]);
        expect(readTyped("\n  \n")).toEqual({ kind: "empty" });
        const inOneLine = readTyped(
            "https://www.twitch.tv/videos/2700000001, https://www.twitch.tv/videos/2700000002?t=1h"
        );
        expect(inOneLine).toMatchObject({ items: [{ kind: "stream" }, { kind: "stream" }], refused: [] });
    });
});

/** A stand-in for Kick: it counts what was asked of it. */
function standIn() {
    const asked: string[] = [];
    const kick: ClipProvider = {
        ...CLIP_PROVIDERS.kick,
        channelHead: async (channel) => {
            asked.push(`head ${channel}`);

            if (channel === "nobody") {
                throw new Error("Kick has no such channel or clip (https://example.com/api/nobody)");
            }

            return { provider: "kick", channel, name: "Streamer A", picture: null, followers: 3, live: false, url: "" };
        },
        clipPage: async ({ cursor }) => {
            asked.push(`page ${cursor}`);
            return { clips: [siteClip("a"), siteClip("b")], next: cursor ? null : "2", partial: null };
        },
    };
    return { asked, providers: { ...CLIP_PROVIDERS, kick } };
}

describe("the lists of a site", () => {
    test("one request for one page, kept for five minutes, and a wrong name in plain words", async () => {
        const { asked, providers } = standIn();
        let now = 1_000;
        const sources = new BrowseSources({ ...providers, twitch: providers.kick }, () => now);
        const ask = () =>
            sources.clips({ site: "kick", channel: "streamer-a", range: "week", sort: "views", cursor: null });
        const first = await ask();
        await ask();
        expect(asked).toEqual(["page null"]);
        expect(first.clips.map((clip) => [clip.id, clip.play, clip.clipId])).toEqual([
            ["a", "https://example.com/a.m3u8", null],
            ["b", "https://example.com/b.m3u8", null],
        ]);
        now += 6 * 60_000;
        await ask();
        expect(asked).toHaveLength(2);
        const found = await new BrowseSources(providers, () => now).find("nobody");
        expect(found.missing.find((row) => row.site === "kick")?.why).toBe('Kick has no channel "nobody".');
    });
});

describe("the movie under the pointer", () => {
    test("a kept address asks the site about the clip no second time", async () => {
        const { asked, providers } = standIn();
        const sources = new BrowseSources(
            {
                ...providers,
                kick: {
                    ...providers.kick,
                    fetchClip: async (id) => {
                        asked.push(`clip ${id}`);
                        return siteClip(id);
                    },
                    clipMedia: async () => ({ url: "https://example.com/movie.m3u8", quality: "source", best: true }),
                },
            },
            () => 1_000
        );
        await sources.play("kick", "z");
        expect(await sources.play("kick", "z")).toBe("https://example.com/movie.m3u8");
        expect(asked).toEqual(["clip z"]);
    });
});

describe("what cannot be taken", () => {
    test("a stream for subscribers is told in the list, and no network in plain words", async () => {
        const { providers } = standIn();
        const vod = {
            ...{ provider: "kick" as const, id: "v1", streamId: "v1", title: "Evening", channel: "streamer-a" },
            ...{ startedAt: "2026-12-27T18:00:00.000Z", durationSec: 3600, live: false, pageUrl: null },
        };
        const sources = new BrowseSources({
            ...providers,
            kick: {
                ...providers.kick,
                listVods: async () => [{ ...vod, access: "subscribers" }],
                clipPage: async () => {
                    throw new TypeError("fetch failed");
                },
            },
        });
        const [stream] = await sources.streams("kick", "streamer-a");
        expect(stream.locked).toContain("for subscribers only");
        await expect(
            sources.clips({ site: "kick", channel: "streamer-a", range: "week", sort: "views", cursor: null })
        ).rejects.toThrow("did not answer");
    });
});

describe("a take", () => {
    const deps = (made: string[], broken: ReadonlySet<string>): TakeDeps => ({
        addClip: async (url) => {
            if (broken.has(url)) {
                throw new Error("fetch failed");
            }

            return { id: url.slice(-1) } as Clip;
        },
        cutPart: async () => ({ id: "part" }) as Clip,
        prepare: (clip) => made.push(`prepare ${clip.id}`),
        startVideo: async (ids) => {
            made.push(`video ${ids.join(",")}`);
            return "video-1";
        },
        addToVideo: async (video, ids, before) => {
            made.push(`${video} gets ${ids.join(",")}${before ? ` before ${before}` : ""}`);
        },
        changed: () => {},
    });

    const videoTake = () => createTake({ want: "video", format: "16x9", items: [{ url: "https://x/1", title: "1" }] });
    const runWith = (id: string, change: Partial<TakeDeps>, made: string[]) =>
        runTake({
            id,
            by: { kind: "app", name: null, session: null },
            signal: new AbortController().signal,
            deps: { ...deps(made, new Set()), ...change },
            progress: () => {},
        });
    const broken = () => Promise.reject(new Error("no room"));

    test("a video that did not start is made by the next run, which loads nothing", async () => {
        const made: string[] = [];
        const take = videoTake();
        await expect(runWith(take.id, { startVideo: broken }, made)).rejects.toThrow("no room");
        await runWith(take.id, {}, made);
        expect(made).toEqual(["prepare 1", "video 1"]);
        expect(readTake(take.id)?.video).toBe("video-1");
    });

    test("a clip that did not get into the video goes in by the next run", async () => {
        const made: string[] = [];
        const take = videoTake();
        await runWith(take.id, {}, made);
        const two = { url: "https://x/2", title: "2" };
        changeTake(take.id, (now) => ({
            ...now,
            items: [...now.items, { ...now.items[0], ...two, key: "i2", state: "waiting", clipId: null }],
        }));
        await expect(runWith(take.id, { addToVideo: broken }, made)).rejects.toThrow("no room");
        await runWith(take.id, {}, made);
        expect(made).toEqual(["prepare 1", "video 1", "prepare 2", "video-1 gets 2"]);
    });

    test("one that fails does not stop the others, and again puts it into the video", async () => {
        const made: string[] = [];
        const take = createTake({
            want: "video",
            format: "16x9",
            items: ["1", "2", "3"].map((name) => ({ url: `https://x/${name}`, title: name })),
        });
        const run = (broken: ReadonlySet<string>, keys?: string[]) =>
            runTake({
                id: take.id,
                keys,
                by: { kind: "app", name: null, session: null },
                signal: new AbortController().signal,
                deps: deps(made, broken),
                progress: () => {},
            });
        expect(await run(new Set(["https://x/2"]))).toEqual({ done: 2, failed: 1 });
        expect(readTake(take.id)?.items.map((item) => item.state)).toEqual(["done", "failed", "done"]);
        expect(readTake(take.id)?.items[1].error).toContain("The site did not answer");
        await run(new Set(), ["i2"]);
        expect(made).toEqual(["prepare 1", "prepare 3", "video 1,3", "prepare 2", "video-1 gets 2 before 3"]);
        expect(readTake(take.id)?.video).toBe("video-1");
    });
});

describe("the answers that are kept", () => {
    test("an old one is forgotten when another is asked for", async () => {
        let now = 0;
        const kept = new Kept<string>(() => now);
        const read = (value: string) => async () => value;
        await kept.get("a", read("a"));
        now = 1000;
        await kept.get("b", read("b"));
        now = KEPT_MS + 500;
        await kept.get("c", read("c"));
        // "a" is too old, "b" is not yet.
        expect(kept.size).toBe(2);
        expect(await kept.get("b", read("new"))).toBe("b");
    });
});
