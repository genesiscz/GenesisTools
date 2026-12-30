import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { fetchWithCheckedRedirects, readResponseTextBounded } from "@genesiscz/utils/http/checked-response";
import { withScope } from "@genesiscz/utils/process/child-scope";
import { chooseQuality } from "@genesiscz/utils/video/choose-quality";
import { redactUrlQueries } from "@genesiscz/utils/video/process";
import {
    fetchKickClip,
    fetchKickText,
    fetchKickVod,
    kickTimeSchema,
    parseKickTarget,
    retryAfterMs,
    siteOffset,
} from "../kick/api";
import { firstStampSec, vodStartFromStamp } from "../kick/clock";
import { fitVodStart, kickProvider, placeBySpan } from "../kick/provider";
import { listTwitchVods, parseTwitchTarget } from "../twitch/api";
import { liveChatSource } from "./chat-sources/live";
import { rowsFromFiles, unresolvedLine } from "./command";
import { clipFileName, downloadClip } from "./download";
import { requireProviderMediaUrl, requireRemoteHttpsUrl, validateProviderPlaylist, writeThenPublish } from "./files";
import { type FetchText, readVodPlayback, spanOf, variantName } from "./hls";
import {
    type ClipsManifest,
    findOverlaps,
    type ManifestClip,
    providerSection,
    recordClips,
    recordVods,
} from "./manifest";
import { CLIP_PROVIDERS } from "./providers";
import type { ChatSource, Clip, ClipSource, Vod } from "./types";
import { vodPartFileName } from "./vod";

const CLIP = "clip_01M7RY9637GFHTX1SEQE9EWJ88";

function stubFetch(
    run: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>
): typeof fetch {
    return Object.assign(run, { preconnect: fetch.preconnect });
}

describe("remaining review regressions", () => {
    it("checks redirects before following them and bounds successful and error bodies", async () => {
        const calls: string[] = [];
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async (input) => {
                calls.push(String(input));
                return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } });
            })
        );
        try {
            await expect(
                fetchWithCheckedRedirects({
                    url: "https://cdn.example.com/a",
                    validate: (value) => {
                        requireRemoteHttpsUrl(value, "fixture");
                    },
                })
            ).rejects.toThrow("not https");
            expect(calls).toEqual(["https://cdn.example.com/a"]);
            await expect(readResponseTextBounded({ response: new Response("12345"), maxBytes: 4 })).rejects.toThrow(
                "exceeds 4"
            );
            expect(
                await readResponseTextBounded({ response: new Response("12345"), maxBytes: 4, truncate: true })
            ).toBe("1234");
        } finally {
            fake.mockRestore();
        }
    });

    it("keeps completed undefined pool values and stops scheduling after cancellation", async () => {
        expect(await mapPool({ items: [1, 2], jobs: 2, task: async () => undefined })).toEqual([undefined, undefined]);
        const stop = new AbortController();
        const values = await mapPool({
            items: [1, 2, 3],
            jobs: 1,
            signal: stop.signal,
            task: async () => {
                stop.abort();
                return undefined;
            },
        });
        expect(values).toEqual([undefined]);
    });

    it("accepts a falsy option and disambiguates playlist files sharing a folder", () => {
        expect(
            chooseQuality({
                options: [1, 0],
                quality: "zero",
                names: (value) => [value === 0 ? "zero" : "one"],
                height: (value) => value,
            })
        ).toBe(0);
        expect(
            chooseQuality({ options: [1, 0], quality: "0", names: () => ["source"], height: (value) => value })
        ).toBe(0);
        const variants = ["a.m3u8", "b.m3u8"].map((name) => ({
            uri: `https://cdn.example.com/720p/${name}`,
            bandwidth: 1000,
            height: 720,
            frameRate: 30,
        }));
        expect(variantName(variants[0], variants)).not.toBe(variantName(variants[1], variants));
    });

    it("refuses unsupported Twitch paths and trailing clip or VOD components", () => {
        for (const url of [
            "https://clips.twitch.tv/LongClipSlug/extra",
            "https://www.twitch.tv/videos/123456/extra",
            "https://www.twitch.tv/desk/clip/LongClipSlug/extra",
            "https://www.twitch.tv/desk/settings",
        ]) {
            expect(() => parseTwitchTarget(url)).toThrow();
        }
    });

    it("paginates Twitch VODs and rejects malformed timestamps with the shape diagnostic", async () => {
        const queries: string[] = [];
        const raw = (id: string) => ({ id, title: id, createdAt: "2026-01-01T00:00:00Z", lengthSeconds: 20 });
        let count = 0;
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async (_input, init) => {
                queries.push(String(init?.body));
                count++;
                return Response.json({
                    data: {
                        user: {
                            videos: {
                                edges: [{ cursor: `cursor${count}`, node: raw(String(count)) }],
                                pageInfo: { hasNextPage: count < 2 },
                            },
                        },
                    },
                });
            })
        );
        try {
            expect((await listTwitchVods("desk")).map((vod) => vod.id)).toEqual(["1", "2"]);
            expect(queries[1]).toContain("cursor1");
            fake.mockImplementation(
                stubFetch(async () =>
                    Response.json({
                        data: {
                            user: {
                                videos: {
                                    edges: [{ cursor: "last", node: { ...raw("3"), createdAt: "tomorrow" } }],
                                    pageInfo: { hasNextPage: false },
                                },
                            },
                        },
                    })
                )
            );
            await expect(listTwitchVods("desk")).rejects.toThrow("changed shape");
        } finally {
            fake.mockRestore();
        }
    });

    it("stops a bounded Twitch clip listing at its limit when the next cursor is missing", async () => {
        const raw = (id: string) => ({
            id,
            slug: id,
            title: id,
            url: `https://www.twitch.tv/desk/clip/${id}`,
            viewCount: 1,
            durationSeconds: 20,
            createdAt: "2026-01-01T00:00:00Z",
        });
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () =>
                Response.json({
                    data: {
                        user: {
                            clips: {
                                edges: [{ node: raw("a") }, { node: raw("b") }],
                                pageInfo: { hasNextPage: true },
                            },
                        },
                    },
                })
            )
        );
        try {
            const twitch = CLIP_PROVIDERS.twitch;
            const clips = await twitch.listClips({ channel: "desk", sort: "view", range: "all", limit: 2 });
            expect(clips.map((clip) => clip.id)).toEqual(["a", "b"]);
            await expect(twitch.listClips({ channel: "desk", sort: "view", range: "all", limit: 0 })).rejects.toThrow(
                "names no cursor"
            );
        } finally {
            fake.mockRestore();
        }
    });
    it("keeps the access word of a closed Kick VOD and falls back to the site offset after a CDN failure", async () => {
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () =>
                Response.json({
                    data: {
                        id: "a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e",
                        is_live: false,
                        duration: 100,
                        start_time: "2026-01-01T00:00:00Z",
                        recording_url: "https://cdn.example.com/video.m3u8",
                        status: "private",
                        channel: { slug: "desk" },
                    },
                })
            )
        );
        try {
            const info = await fetchKickVod("a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e");
            expect(info.vod.access).toBe("private");
            expect(info.playlistUrl).toBeNull();
            fake.mockImplementation(stubFetch(async () => new Response("unavailable", { status: 503 })));
            await expect(fetchKickText("https://clips.kick.com/a.m3u8?token=fixture-secret")).rejects.toThrow(
                "https://clips.kick.com/a.m3u8?[redacted]"
            );
            const c = { ...kickClip(), vodOffsetSec: 25, streamId: "100" };
            const placed = await kickProvider.placeClips({
                clips: [c],
                jobs: 1,
                vod: {
                    vod: info.vod,
                    playback: {
                        variantUrl: "https://cdn.example.com/v.m3u8",
                        variantName: "source",
                        startAt: null,
                        bandwidth: 1000,
                        durationSec: 100,
                    },
                },
            });
            expect(placed.sources.get(c.id)).toMatchObject({ offsetFrom: "site", vodOffsetSec: 25, startAt: null });
        } finally {
            fake.mockRestore();
        }
    });
});

describe("Kick clip pages", () => {
    const raw = (n: number, startedAt = "2026-12-24T17:00:00Z") => ({
        id: `clip_${n}`,
        title: `clip ${n}`,
        playback_url: "https://clips.kick.com/a/playlist.m3u8",
        duration: 30,
        views_count: n,
        created_at: "2026-12-24T17:01:00.5Z",
        started_at: startedAt,
        channel: { username: "Desk", slug: "desk" },
    });
    const vods = {
        data: [
            {
                id: "a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e",
                is_live: false,
                duration: 3600,
                start_time: "2026-12-24T16:30:00Z",
                recording_url: "",
                status: "public",
                channel: { slug: "desk" },
            },
        ],
    };

    /** Answers the channel, its VOD list and `pages`, one clip page for each request. */
    function serveKick(pages: (request: number) => { clips: unknown[]; cursor: string | null }) {
        const clipUrls: URL[] = [];
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async (input) => {
                const url = new URL(String(input));

                if (url.pathname.endsWith("/clips")) {
                    clipUrls.push(url);
                    return Response.json({ data: pages(clipUrls.length) });
                }

                return Response.json(url.pathname.endsWith("/videos") ? vods : { id: 7 });
            })
        );
        return { fake, clipUrls };
    }

    it("reads on after an empty page that has a cursor, and gives each clip the VOD that was recording at its time", async () => {
        const answers = [
            { clips: [], cursor: "a" },
            { clips: [raw(1), raw(2, "2026-12-20T00:00:00Z")], cursor: "b" },
            { clips: [], cursor: "c" },
            { clips: [raw(2, "2026-12-20T00:00:00Z"), raw(3)], cursor: null },
        ];
        const { fake, clipUrls } = serveKick((request) => answers[request - 1]);

        try {
            const clips = await kickProvider.listClips({ channel: "desk", sort: "view", range: "all", limit: 0 });
            expect(clips.map((clip) => [clip.id, clip.views, clip.streamId])).toEqual([
                ["clip_1", 1, vods.data[0].id],
                ["clip_2", 2, null],
                ["clip_3", 3, vods.data[0].id],
            ]);
            expect(clipUrls.map((url) => url.searchParams.get("cursor"))).toEqual(["", "a", "b", "c"]);
            expect(clipUrls[0].searchParams.get("sort")).toBe("views");
        } finally {
            fake.mockRestore();
        }
    });

    it("waits before it asks again when Kick refuses with Retry-After 0", async () => {
        let requests = 0;
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () => {
                requests++;
                return requests === 1
                    ? new Response("blocked", { status: 429, headers: { "retry-after": "0" } })
                    : Response.json(vods);
            })
        );
        const start = performance.now();

        try {
            await fetchKickText("https://clips.kick.com/a.m3u8");
            expect(requests).toBe(2);
            expect(performance.now() - start).toBeGreaterThan(400);
        } finally {
            fake.mockRestore();
        }
    });

    it("fails instead of answering a short list when empty pages never end", async () => {
        const { fake } = serveKick((request) => ({ clips: [], cursor: `cursor${request}` }));

        try {
            await expect(
                kickProvider.listClips({ channel: "desk", sort: "date", range: "all", limit: 5 })
            ).rejects.toThrow("empty clip pages");
        } finally {
            fake.mockRestore();
        }
    });
});

describe("Twitch clip pages", () => {
    const edge = (id: string) => ({
        cursor: `after-${id}`,
        node: {
            id,
            slug: id,
            title: id,
            url: `https://www.twitch.tv/desk/clip/${id}`,
            viewCount: 1,
            durationSeconds: 20,
            createdAt: "2026-01-01T00:00:00Z",
        },
    });
    const list = () => CLIP_PROVIDERS.twitch.listClips({ channel: "desk", sort: "view", range: "all", limit: 0 });

    it("lists a clip once when it moves onto the next page", async () => {
        const pages = [
            { edges: [edge("a"), edge("b")], pageInfo: { hasNextPage: true } },
            { edges: [edge("b"), edge("c")], pageInfo: { hasNextPage: false } },
        ];
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () => Response.json({ data: { user: { clips: pages.shift() } } }))
        );

        try {
            expect((await list()).map((clip) => clip.id)).toEqual(["a", "b", "c"]);
        } finally {
            fake.mockRestore();
        }
    });

    it("fails when Twitch refuses a later page, instead of answering the pages before it", async () => {
        const answers = [
            { data: { user: { clips: { edges: [edge("a")], pageInfo: { hasNextPage: true } } } } },
            { errors: [{ message: "failed integrity check" }], data: { user: { clips: null } } },
        ];
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () => Response.json(answers.shift()))
        );

        try {
            await expect(list()).rejects.toThrow("failed integrity check");
        } finally {
            fake.mockRestore();
        }
    });
});

describe("a Kick clip whose VOD is gone", () => {
    it("keeps the clip when the old call for its stream number fails", async () => {
        const data = {
            id: CLIP,
            title: "kept",
            playback_url: "https://clips.kick.com/a/playlist.m3u8",
            duration: 30,
            views_count: 3,
            created_at: "2026-12-24T17:01:00.5Z",
            channel: { username: "Desk", slug: "desk" },
        };
        let requests = 0;
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () => (++requests === 1 ? Response.json({ data }) : new Response("no", { status: 500 })))
        );

        try {
            expect(await fetchKickClip(CLIP)).toMatchObject({ id: CLIP, mediaUrl: data.playback_url });
            expect(requests).toBe(2);
        } finally {
            fake.mockRestore();
        }
    });
});

describe("clip pages whose cursor leads nowhere new", () => {
    const node = {
        id: "a",
        slug: "a",
        title: "a",
        url: "https://www.twitch.tv/desk/clip/a",
        viewCount: 1,
        durationSeconds: 20,
        createdAt: "2026-01-01T00:00:00Z",
    };

    async function answering<T>(data: unknown, run: () => Promise<T>): Promise<T> {
        const fake = spyOn(globalThis, "fetch").mockImplementation(stubFetch(async () => Response.json({ data })));

        try {
            return await run();
        } finally {
            fake.mockRestore();
        }
    }

    const twitch = (edges: unknown[]) => ({ user: { clips: { edges, pageInfo: { hasNextPage: true } } } });
    const page = (sort: "views" | "newest", cursor: string | null) =>
        CLIP_PROVIDERS.twitch.clipPage({ channel: "desk", sort, range: "all", cursor });

    it("says that a newest Twitch list is cut when the cursor is missing or comes again", async () => {
        expect((await answering(twitch([{ node }]), () => page("newest", null))).partial).toBe(1);
        expect((await answering(twitch([{ cursor: "c1", node }]), () => page("newest", null))).partial).toBe(1);
    });

    it("refuses a Twitch page that hands out the cursor it was asked with", async () => {
        await expect(answering(twitch([{ cursor: "c1", node }]), () => page("views", "c1"))).rejects.toThrow(
            "no new cursor"
        );
    });

    it("refuses a Twitch VOD page that is empty and says that more follow", async () => {
        const videos = { user: { videos: { edges: [], pageInfo: { hasNextPage: true } } } };
        await expect(answering(videos, () => listTwitchVods("desk"))).rejects.toThrow("omit the next cursor");
    });

    it("says that a Kick list is cut when Kick repeats the cursor", async () => {
        const answered = await answering({ clips: [], cursor: "a" }, () =>
            kickProvider.clipPage({ channel: "desk", sort: "views", range: "all", cursor: "7:a" })
        );

        expect(answered).toEqual({ clips: [], next: null, partial: 0 });
    });
});

describe("Kick clip details", () => {
    it("reads the detail of a clip once, although both placing steps need it", async () => {
        const stream = "a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e";
        let details = 0;
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async (input) => {
                if (!new URL(String(input)).pathname.includes("/clips/")) {
                    return new Response("unavailable", { status: 404 });
                }

                details++;
                return Response.json({
                    data: {
                        id: CLIP,
                        title: "a clip",
                        playback_url: "https://clips.kick.com/a/playlist.m3u8",
                        duration: 30,
                        views_count: 1,
                        created_at: "2026-12-24T17:01:00Z",
                        started_at: "2026-12-24T17:00:00Z",
                        channel: { username: "Desk", slug: "desk" },
                        video: { id: stream },
                    },
                });
            })
        );

        try {
            await kickProvider.placeClips({
                clips: [{ ...kickClip(), streamId: null }],
                jobs: 1,
                vod: {
                    vod: { ...knownVod(), streamId: stream },
                    playback: {
                        variantUrl: "https://cdn.example.com/v.m3u8",
                        variantName: "source",
                        startAt: null,
                        bandwidth: 1000,
                        durationSec: 100,
                    },
                },
            });
            expect(details).toBe(1);
        } finally {
            fake.mockRestore();
        }
    });
});

describe("clip timestamps", () => {
    it("reports a Twitch clip with an unreadable creation time as a changed shape", async () => {
        const node = {
            id: "a",
            slug: "a",
            title: "a",
            url: "https://www.twitch.tv/desk/clip/a",
            viewCount: 1,
            durationSeconds: 20,
            createdAt: "tomorrow",
        };
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () =>
                Response.json({
                    data: { user: { clips: { edges: [{ cursor: "c1", node }], pageInfo: { hasNextPage: false } } } },
                })
            )
        );
        try {
            await expect(
                CLIP_PROVIDERS.twitch.listClips({ channel: "desk", sort: "view", range: "all", limit: 5 })
            ).rejects.toThrow("changed shape");
        } finally {
            fake.mockRestore();
        }
    });
});

describe("parseKickTarget", () => {
    it("reads a VOD page and a bare VOD uuid", () => {
        const uuid = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
        expect(parseKickTarget(`https://kick.com/somechannel/videos/${uuid}`)).toEqual({ kind: "vod", id: uuid });
        expect(parseKickTarget(uuid.toUpperCase())).toEqual({ kind: "vod", id: uuid });
    });

    it("reads a clip from its page URL, its query form and its bare id", () => {
        expect(parseKickTarget(`https://kick.com/somechannel/clips/${CLIP}`)).toEqual({ kind: "clip", id: CLIP });
        expect(parseKickTarget(`https://kick.com/somechannel?clip=${CLIP}`)).toEqual({ kind: "clip", id: CLIP });
        expect(parseKickTarget(CLIP.toLowerCase())).toEqual({ kind: "clip", id: CLIP });
    });

    it("reads a clips page with the page's own sort and range", () => {
        expect(parseKickTarget("https://kick.com/SomeChannel/clips?sort=date&range=day")).toEqual({
            kind: "channel",
            channel: "somechannel",
            sort: "date",
            range: "day",
        });
    });

    it("reads a channel page and a bare slug, and ignores unknown filter values", () => {
        expect(parseKickTarget("kick.com/somechannel?sort=hot")).toEqual({ kind: "channel", channel: "somechannel" });
        expect(parseKickTarget("some_channel")).toEqual({ kind: "channel", channel: "some_channel" });
    });

    it("refuses another site and a kick.com path that names no channel", () => {
        expect(() => parseKickTarget("https://example.com/somechannel/clips")).toThrow("not a kick.com URL");
        expect(() => parseKickTarget("https://kick.com/categories/games")).toThrow("names no Kick channel");
    });

    it("refuses a clip id inside another site's URL and a malformed clip or VOD path", () => {
        expect(() => parseKickTarget(`https://example.com/x?clip=${CLIP}`)).toThrow("not a kick.com URL");
        expect(() => parseKickTarget("https://kick.com/somechannel/clips/clip_INVALID")).toThrow("names no Kick clip");
        expect(() => parseKickTarget("https://kick.com/somechannel/videos/not-a-uuid")).toThrow("names no Kick VOD");
        expect(() => parseKickTarget("https://kick.com/somechannel?clip=nope")).toThrow("names no Kick clip");
        expect(() => parseKickTarget(`https://kick.com/somechannel/about/${CLIP}`)).toThrow("is not a Kick");
        expect(parseKickTarget("https://kick.com/somechannel/videos")).toEqual({
            kind: "channel",
            channel: "somechannel",
        });
    });
});

describe("Twitch clip placement", () => {
    it("reads only the VODs the clips name, never the channel's archive", async () => {
        const queries: string[] = [];
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async (_input, init) => {
                queries.push(String(init?.body));
                return Response.json({
                    data: {
                        video: {
                            id: "1234567",
                            title: "stream",
                            createdAt: "2026-01-01T00:00:00Z",
                            lengthSeconds: 100,
                            owner: { login: "somechannel", displayName: "SomeChannel" },
                        },
                    },
                });
            })
        );
        try {
            const clip: Clip = {
                ...kickClip(),
                provider: "twitch",
                id: "ClipOne",
                streamId: "1234567",
                vodOffsetSec: 10,
            };
            const clips = [clip, { ...clip, id: "ClipTwo" }];
            const placed = await CLIP_PROVIDERS.twitch.placeClips({ clips, jobs: 2 });

            expect(queries).toHaveLength(1);
            expect(queries[0]).toContain("video(id:");
            expect(queries[0]).not.toContain("videos(");
            expect(placed.sources.get("ClipOne")?.startAt).toBe("2026-01-01T00:00:10.000Z");
        } finally {
            fake.mockRestore();
        }
    });
});

describe("a Twitch clip without a named broadcaster", () => {
    it.each([
        ["https://clips.twitch.tv/SomeSlug", ""],
        ["https://www.twitch.tv/somechannel/clip/SomeSlug", "somechannel"],
    ])("takes the channel of %s only from a URL that names it", async (url, channel) => {
        const fake = spyOn(globalThis, "fetch").mockImplementation(
            stubFetch(async () =>
                Response.json({
                    data: {
                        clip: {
                            id: "1",
                            slug: "SomeSlug",
                            title: "a clip",
                            url,
                            durationSeconds: 30,
                            viewCount: 1,
                            createdAt: "2026-01-01T00:00:00Z",
                        },
                    },
                })
            )
        );
        try {
            expect((await CLIP_PROVIDERS.twitch.fetchClip("SomeSlug")).channel).toBe(channel);
        } finally {
            fake.mockRestore();
        }
    });
});

describe("rowsFromFiles", () => {
    it("reads a clip saved in two qualities from the site once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "clips-backfill-"));
        const provider = CLIP_PROVIDERS.twitch;
        const read = spyOn(provider, "fetchClip").mockResolvedValue({ ...kickClip(), provider: "twitch" });
        try {
            writeFileSync(join(dir, "a-tw_SomeSlug.mp4"), "best");
            writeFileSync(join(dir, "a-720p-tw_SomeSlug.mp4"), "lower");

            const rows = await rowsFromFiles({ provider, dir, jobs: 2, signal: new AbortController().signal });

            expect(rows.map((row) => basename(row.output))).toEqual(["a-720p-tw_SomeSlug.mp4", "a-tw_SomeSlug.mp4"]);
            expect(read).toHaveBeenCalledTimes(1);
        } finally {
            read.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("parseTwitchTarget", () => {
    it("reads clip URLs and bare clip slugs", () => {
        const slug = "SomeCamelCaseClipName-a1B2c3D4e5F6g7H8";
        expect(parseTwitchTarget(`https://www.twitch.tv/somechannel/clip/${slug}`)).toEqual({ kind: "clip", id: slug });
        expect(parseTwitchTarget(`https://clips.twitch.tv/${slug}`)).toEqual({ kind: "clip", id: slug });
        expect(parseTwitchTarget(slug)).toEqual({ kind: "clip", id: slug });
        expect(parseTwitchTarget("AnOldClipSlugLongerThanALogin")).toEqual({
            kind: "clip",
            id: "AnOldClipSlugLongerThanALogin",
        });
    });

    it("reads VOD URLs and ids, clips pages with their range, and logins", () => {
        expect(parseTwitchTarget("https://www.twitch.tv/videos/1234567890")).toEqual({ kind: "vod", id: "1234567890" });
        expect(parseTwitchTarget("1234567890")).toEqual({ kind: "vod", id: "1234567890" });
        expect(parseTwitchTarget("https://www.twitch.tv/SomeChannel/clips?filter=clips&range=7d")).toEqual({
            kind: "channel",
            channel: "somechannel",
            range: "week",
        });
        expect(parseTwitchTarget("some_channel")).toEqual({ kind: "channel", channel: "some_channel" });
        expect(() => parseTwitchTarget("https://www.twitch.tv/directory/all")).toThrow("names no Twitch channel");
        expect(() => parseTwitchTarget("https://www.twitch.tv/somechannel/clip/")).toThrow("names no Twitch clip");
        expect(() => parseTwitchTarget("https://www.twitch.tv/somechannel/clip/bad%20slug")).toThrow(
            "names no Twitch clip"
        );
    });
});

describe("Kick API answers", () => {
    it("reads a list time as UTC and keeps the zone of a detail time; a non-date is a schema issue", () => {
        expect(kickTimeSchema.parse("2026-11-19 17:28:55")).toBe("2026-11-19T17:28:55.000Z");
        expect(kickTimeSchema.parse("2026-11-19 17:28:55+00:00")).toBe("2026-11-19T17:28:55.000Z");
        expect(kickTimeSchema.parse("2026-11-19T18:28:55+01:00")).toBe("2026-11-19T17:28:55.000Z");
        expect(kickTimeSchema.safeParse("soon").success).toBe(false);
    });

    it("waits as long as Retry-After asks, and doubles up to 30 s without it", () => {
        expect(retryAfterMs("300", 0)).toBe(300_000);
        expect(retryAfterMs("Thu, 19 Nov 2026 00:01:00 GMT", 0, Date.parse("2026-11-19T00:00:00Z"))).toBe(60_000);
        expect(retryAfterMs("0", 3)).toBe(0);
        expect(retryAfterMs("Thu, 19 Nov 2026 00:00:00 GMT", 3, Date.parse("2026-11-19T00:01:00Z"))).toBe(0);
        expect(retryAfterMs("", 1)).toBe(4000);
        expect(retryAfterMs(null, 1)).toBe(4000);
        expect(retryAfterMs(null, 6)).toBe(30_000);
    });
});

describe("file names from a site's answer", () => {
    it("keep every API part inside the folder", () => {
        const name = clipFileName(CLIP_PROVIDERS.kick, {
            ...kickClip(),
            channel: "../../etc",
            createdAt: "../x/2026-11-19",
            id: "clip_../../a",
        });
        expect(name).not.toContain("/");
        expect(name.startsWith(".")).toBe(false);
    });

    it("name a VOD cut by its exact range, and leave the range out only for the whole VOD", () => {
        const vod: Vod = {
            provider: "kick",
            id: "a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e",
            streamId: "100",
            title: "stream",
            channel: "somechannel",
            startedAt: "2026-11-18T23:28:44.000Z",
            durationSec: 1000,
            live: false,
            access: "public",
            pageUrl: null,
        };
        const name = (fromSec: number, toSec: number) =>
            vodPartFileName({ vod, fromSec, toSec, playbackDurationSec: 1000, quality: "720p60" });

        expect(name(100.1, 110.1)).not.toBe(name(100.9, 110.9));
        expect(name(100.25, 110)).toContain("0-01-40.250_0-01-50");
        expect(name(0, 996)).not.toBe(name(0, 1000));
        expect(name(0, 1000)).toBe("somechannel-2026-11-18-stream-a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e-720p60.mp4");
    });
});

describe("media URLs and logs", () => {
    it("lets ffmpeg open only https on a public host", () => {
        expect(requireRemoteHttpsUrl("https://cdn.example.com/a.m3u8", "clip")).toBe("https://cdn.example.com/a.m3u8");
        expect(() => requireRemoteHttpsUrl("file:///etc/passwd", "clip")).toThrow("not https");
        expect(() => requireRemoteHttpsUrl("http://cdn.example.com/a.m3u8", "clip")).toThrow("not https");
        expect(() => requireRemoteHttpsUrl("https://127.0.0.1/a.m3u8", "clip")).toThrow("not https");
        expect(() => requireRemoteHttpsUrl("https://localhost/a.m3u8", "clip")).toThrow("not https");
    });

    it("restricts provider media and nested HLS requests to the supported CDN hosts", () => {
        expect(requireProviderMediaUrl("https://clips.kick.com/fixture.m3u8", "kick")).toContain("clips.kick.com");
        expect(() => requireProviderMediaUrl("https://example.com/a.m3u8", "kick")).toThrow("outside");
        expect(() =>
            validateProviderPlaylist(
                "#EXTM3U\n#EXTINF:4,\nhttps://127.0.0.1/segment.ts",
                "https://clips.kick.com/a.m3u8",
                "kick"
            )
        ).toThrow("not https");
        expect(() =>
            validateProviderPlaylist(
                '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key"',
                "https://clips.kick.com/a.m3u8",
                "kick"
            )
        ).toThrow("outside");
    });

    it("shows a URL without its query in logs and errors", () => {
        expect(redactUrlQueries("ffmpeg -i https://cdn.example.com/a.mp4?sig=abc&token=xyz -c copy")).toBe(
            "ffmpeg -i https://cdn.example.com/a.mp4?[redacted] -c copy"
        );
    });
});

describe("clip fetch failures", () => {
    it("shows terminal controls in the input and the site's message instead of sending them", () => {
        expect(unresolvedLine({ input: "clip\u001b[2J", error: "gone\r\nsaved" })).toBe(
            "clip\\u001b[2J: gone\\u000d\\u000asaved"
        );
    });
});

describe("writeThenPublish", () => {
    it("refuses exclusive publication when the filesystem cannot link without replacement", async () => {
        const dir = mkdtempSync(join(tmpdir(), "clips-no-link-"));
        const failure = spyOn(fs, "linkSync").mockImplementation(() => {
            throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
        });
        try {
            const output = join(dir, "a.mp4");
            await expect(
                writeThenPublish({
                    output,
                    force: false,
                    write: async (part) => writeFileSync(part, "new"),
                })
            ).rejects.toThrow("cannot publish");
            expect(existsSync(output)).toBe(false);
            expect(readdirSync(dir)).toEqual([]);
        } finally {
            failure.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    });
    it("does not call a folder or an empty file in the way an existing download", async () => {
        const dir = mkdtempSync(join(tmpdir(), "clips-in-the-way-"));

        try {
            mkdirSync(join(dir, "folder.mp4"));
            writeFileSync(join(dir, "empty.mp4"), "");

            for (const name of ["folder.mp4", "empty.mp4"]) {
                await expect(
                    writeThenPublish({
                        output: join(dir, name),
                        force: false,
                        write: async (part) => writeFileSync(part, "new"),
                    })
                ).rejects.toThrow("not a non-empty file");
            }

            expect(readdirSync(dir).sort()).toEqual(["empty.mp4", "folder.mp4"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    it("publishes a finished file, keeps a file that appeared meanwhile, and leaves no part behind on failure", async () => {
        const dir = mkdtempSync(join(tmpdir(), "clips-publish-"));

        try {
            const output = join(dir, "a.mp4");
            const saved = await writeThenPublish({
                output,
                force: false,
                write: async (part) => writeFileSync(part, "new"),
            });
            expect(saved).toBe("saved");

            const kept = await writeThenPublish({
                output,
                force: false,
                write: async (part) => writeFileSync(part, "other"),
            });
            expect([kept, readFileSync(output, "utf8")]).toEqual(["exists", "new"]);

            const forced = await writeThenPublish({
                output,
                force: true,
                write: async (part) => writeFileSync(part, "forced"),
            });
            expect([forced, readFileSync(output, "utf8")]).toEqual(["saved", "forced"]);

            const failed = writeThenPublish({
                output: join(dir, "b.mp4"),
                force: false,
                write: async (part) => {
                    writeFileSync(part, "half");
                    throw new Error("ffmpeg failed");
                },
            });
            await expect(failed).rejects.toThrow("ffmpeg failed");
            expect(existsSync(join(dir, "b.mp4"))).toBe(false);
            expect(readdirSync(dir)).toEqual(["a.mp4"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("VOD playlists", () => {
    const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="audio",URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1280x720,FRAME-RATE=60
720p60/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=30
720p30/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=30
720p30b/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,AUDIO="aud"
360p/index.m3u8
`;
    const MEDIA = `#EXTM3U
#EXTINF:2.000,
0.ts
#EXT-X-PROGRAM-DATE-TIME:2026-11-19T00:00:02.000Z
#EXTINF:2.000,
1.ts
`;

    function site(files: Record<string, string>, redirect: Record<string, string> = {}) {
        const asked: string[] = [];
        const fetchText: FetchText = async (url) => {
            asked.push(url);
            const finalUrl = redirect[url] ?? url;
            const text = files[finalUrl];

            if (text === undefined) {
                throw new Error(`404 ${finalUrl}`);
            }

            return { text, url: finalUrl };
        };
        return { asked, fetchText };
    }

    it("counts the start back from the first program date time", () => {
        const { fetchText } = site({});
        expect(fetchText).toBeDefined();
        const playlist = {
            kind: "media" as const,
            targetDurationSec: 2,
            mediaSequence: 0,
            ended: true,
            usesByteRanges: false,
            segments: [
                { sequence: 0, uri: "a", durationSec: 2 },
                { sequence: 1, uri: "b", durationSec: 2, programDateTime: "2026-11-19T00:00:02.000Z" },
            ],
        };
        expect(spanOf(playlist)?.startAt).toBe("2026-11-19T00:00:00.000Z");
    });

    it("names equal-height variants apart, resolves them against the redirected URL, and refuses separate audio", async () => {
        const { asked, fetchText } = site(
            {
                "https://cdn.example.com/vod/master.m3u8": MASTER,
                "https://cdn.example.com/vod/720p30/index.m3u8": MEDIA,
            },
            { "https://api.example.com/master.m3u8": "https://cdn.example.com/vod/master.m3u8" }
        );
        const playback = await readVodPlayback({
            masterUrl: "https://api.example.com/master.m3u8",
            quality: "720p-720p30",
            fetchText,
        });

        expect([playback.variantName, playback.variantUrl, playback.startAt]).toEqual([
            "720p-720p30",
            "https://cdn.example.com/vod/720p30/index.m3u8",
            "2026-11-19T00:00:00.000Z",
        ]);
        expect(asked).toHaveLength(2);
        await expect(
            readVodPlayback({ masterUrl: "https://api.example.com/master.m3u8", quality: "360p", fetchText })
        ).rejects.toThrow("separate playlist");
    });

    it("reads a VOD URL that is already a media playlist once", async () => {
        const { asked, fetchText } = site({ "https://cdn.example.com/vod/index.m3u8": MEDIA });
        const playback = await readVodPlayback({ masterUrl: "https://cdn.example.com/vod/index.m3u8", fetchText });

        expect([playback.variantName, playback.durationSec, asked.length]).toEqual(["source", 4, 1]);
    });

    it("refuses a quality that a VOD URL which is already a media playlist cannot give", async () => {
        const url = "https://cdn.example.com/vod/index.m3u8";
        const { fetchText } = site({ [url]: MEDIA });

        await expect(readVodPlayback({ masterUrl: url, quality: "720p", fetchText })).rejects.toThrow(
            "matches no variant"
        );
        expect((await readVodPlayback({ masterUrl: url, quality: "worst", fetchText })).variantName).toBe("source");
    });
});

function clip(id: string, fromSec: number, toSec: number, streamId = "s1"): ManifestClip {
    return {
        id,
        title: id,
        pageUrl: `https://example.com/${id}`,
        mediaUrl: `https://example.com/${id}.m3u8`,
        thumbnailUrl: null,
        channel: "somechannel",
        channelName: "SomeChannel",
        creator: null,
        category: null,
        mature: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        durationSec: toSec - fromSec,
        views: 0,
        likes: 0,
        file: `${id}.mp4`,
        bytes: 1,
        files: {},
        status: "saved",
        recordedAt: "2026-01-01T00:00:00.000Z",
        source: {
            streamId,
            vodId: null,
            vodPageUrl: null,
            vodUrlAtClip: null,
            startAt: null,
            endAt: null,
            vodOffsetSec: fromSec,
            vodEndOffsetSec: toSec,
            offsetFrom: "site",
        },
    };
}

describe("findOverlaps", () => {
    it("pairs clips of one stream that overlap, and tells a duplicate from a clip inside a longer one", () => {
        const clips = [
            clip("a", 100, 130),
            clip("b", 101, 130),
            clip("c", 125, 160),
            clip("d", 200, 300),
            clip("f", 210, 240),
            clip("e", 100, 130, "s2"),
        ];
        const manifest: ClipsManifest = {
            version: 1,
            updatedAt: "2026-01-01T00:00:00.000Z",
            providers: {
                kick: { clips: Object.fromEntries(clips.map((entry) => [entry.id, entry])), vods: {}, vodParts: {} },
            },
        };
        const pairs = findOverlaps(manifest).map((overlap) => [
            overlap.a.id,
            overlap.b.id,
            overlap.overlapSec,
            overlap.duplicate ? "duplicate" : overlap.contained ? "contained" : "overlap",
        ]);

        expect(pairs).toEqual([
            ["a", "b", 29, "duplicate"],
            ["a", "c", 5, "overlap"],
            ["b", "c", 5, "overlap"],
            ["d", "f", 30, "contained"],
        ]);
        expect(findOverlaps(manifest).find((overlap) => overlap.contained)?.containedId).toBe("f");
    });

    it("keeps comparing clips with offsets when another clip of the stream has none", () => {
        const wallOnly = clip("w", 0, 0);
        wallOnly.source = {
            ...(wallOnly.source as ClipSource),
            vodOffsetSec: null,
            vodEndOffsetSec: null,
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: "2026-01-01T00:00:30.000Z",
        };
        const timeless = clip("t", 0, 0);
        timeless.source = { ...(timeless.source as ClipSource), vodOffsetSec: null, vodEndOffsetSec: null };
        const clips = [clip("a", 100, 130), clip("b", 100, 130), wallOnly, timeless];
        const manifest: ClipsManifest = {
            version: 1,
            updatedAt: "",
            providers: {
                kick: { clips: Object.fromEntries(clips.map((entry) => [entry.id, entry])), vods: {}, vodParts: {} },
            },
        };

        expect(findOverlaps(manifest).map((overlap) => [overlap.a.id, overlap.b.id])).toEqual([["a", "b"]]);
    });
});

describe("chooseQuality", () => {
    const offered = [
        { name: "1080p60", height: 1080 },
        { name: "720p60", height: 720 },
        { name: "720p", height: 720 },
        { name: "360p", height: 360 },
    ];
    const pick = (quality?: string) =>
        chooseQuality({
            options: offered,
            quality,
            names: (option) => [option.name],
            height: (option) => option.height,
        }).name;

    it("takes the first option for best or no quality, and the last for worst", () => {
        expect(pick()).toBe("1080p60");
        expect(pick("BEST")).toBe("1080p60");
        expect(pick("worst")).toBe("360p");
    });

    it("matches an option's own name before a height, and a height to its best option", () => {
        expect(pick("720p")).toBe("720p");
        expect(pick("720")).toBe("720p60");
        expect(pick("720P60")).toBe("720p60");
    });

    it("names the offered qualities when none matches", () => {
        expect(() => pick("480p")).toThrow("Offered: best, worst, 1080p60, 720p60, 720p, 360p");
    });
});

describe("placeBySpan (Kick)", () => {
    const span = { startAt: "2026-11-19T05:38:33.068Z", endAt: "2026-11-19T05:39:06.402Z", durationSec: 33.334 };
    const vod: Vod = {
        provider: "kick",
        id: "a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e",
        streamId: "100",
        title: "stream",
        channel: "somechannel",
        startedAt: "2026-11-18T23:28:44.000Z",
        durationSec: 30000,
        live: false,
        access: "subscriber_only",
        pageUrl: null,
    };
    const playback = {
        variantUrl: "https://example.com/1080p60/playlist.m3u8",
        variantName: "1080p",
        bandwidth: 1,
        durationSec: 30000,
        startAt: "2026-11-18T23:28:39.600Z",
    };

    it("prefers the VOD playlist, then the start fitted from site offsets, the clock of the stream and the stream start", () => {
        const fittedStartAt = "2026-11-18T23:28:39.500Z";
        const none = { streamId: "100", span, fittedStartAt: null, clockStartAt: null, vod, playback: null };
        const both = placeBySpan({ ...none, fittedStartAt, playback });
        expect([both.vodOffsetSec, both.offsetFrom]).toEqual([22193.468, "vod-playlist"]);

        const closed = placeBySpan({ ...none, fittedStartAt, clockStartAt: "2026-11-18T23:28:39.630Z" });
        expect([closed.vodOffsetSec, closed.vodEndOffsetSec, closed.offsetFrom]).toEqual([
            22193.568,
            22226.902,
            "site",
        ]);

        const clocked = placeBySpan({ ...none, clockStartAt: "2026-11-18T23:28:39.630Z" });
        expect([clocked.vodOffsetSec, clocked.offsetFrom]).toEqual([22193.438, "stream-clock"]);

        const unplaced = placeBySpan(none);
        expect([unplaced.vodOffsetSec, unplaced.offsetFrom]).toEqual([22189.068, "stream-start"]);
    });

    it("reads the first stamp of a clip, also above 32 bits, and says nothing about other bytes", () => {
        const stamp = 6_000_000_123;
        const packet = new Uint8Array(188).fill(0xff);
        packet.set([0x47, 0x41, 0x00, 0x30, 1, 0], 0);
        packet.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5], 6);
        packet.set(
            [
                0x21 | (Math.floor(stamp / 2 ** 30) << 1),
                (stamp >>> 22) & 0xff,
                (((stamp >>> 15) & 0x7f) << 1) | 1,
                (stamp >>> 7) & 0xff,
                ((stamp & 0x7f) << 1) | 1,
            ],
            15
        );
        const table = new Uint8Array(188).fill(0xff);
        table.set([0x47, 0x40, 0x00, 0x10, 0], 0);

        expect(firstStampSec(new Uint8Array([...table, ...packet]))).toBeCloseTo(stamp / 90_000, 5);
        expect(firstStampSec(table)).toBeNull();
        expect(firstStampSec(new TextEncoder().encode("<html>"))).toBeNull();
    });

    it("counts back to the first frame of a closed VOD, also after the stamp starts again", () => {
        const clip = {
            keyframeSec: 2,
            clipStartAt: "2026-11-19T01:00:00.000Z",
            siteStartAt: "2026-11-19T00:00:02.000Z",
        };
        // One hour in, a stream with two seconds between keyframes stands at 62.033 s plus 3600 s.
        expect(vodStartFromStamp({ ...clip, stampSec: 3662.033 })).toBe("2026-11-19T00:00:00.000Z");
        const wrapped = { ...clip, clipStartAt: "2026-11-20T03:00:00.000Z" };
        expect(vodStartFromStamp({ ...wrapped, stampSec: 97262.033 - 2 ** 33 / 90_000 })).toBe(
            "2026-11-19T00:00:00.000Z"
        );
        // A stamp that puts the first frame after the start that the site names follows another rule.
        expect(vodStartFromStamp({ ...clip, stampSec: 3650 })).toBeNull();
    });

    it("fits the VOD start from whole-second offsets into the window every clip allows", () => {
        // True start 00:00:00.300: offsets 10.5 and 20.95 round down to 10 and 20.
        const fitted = fitVodStart([
            { startAt: "2026-11-19T00:00:10.800Z", siteOffsetSec: 10 },
            { startAt: "2026-11-19T00:00:21.250Z", siteOffsetSec: 20 },
        ]);
        // Window: after 00:00:00.250 (the second clip), up to 00:00:00.800 (the first).
        expect(fitted).toBe("2026-11-19T00:00:00.525Z");
        expect(fitVodStart([])).toBeNull();
    });

    it("fits a group larger than a call takes arguments", () => {
        const many = Array.from({ length: 200_000 }, (_, index) => ({
            startAt: new Date(Date.parse("2026-11-19T00:00:00.300Z") + index * 1000).toISOString(),
            siteOffsetSec: index,
        }));
        // Every clip allows the same window, 23:59:59.300 to 00:00:00.300; the fit is its middle.
        expect(fitVodStart(many)).toBe("2026-11-18T23:59:59.800Z");
    });

    it("takes only whole, positive offsets under a week from Kick", () => {
        expect([
            siteOffset(120),
            siteOffset(0),
            siteOffset(-5),
            siteOffset(1.5),
            siteOffset(1e12),
            siteOffset(null),
        ]).toEqual([120, null, null, null, null, null]);
    });
});

function knownVod(): Vod {
    return {
        provider: "kick",
        id: "a1c8e6f0-a768-4ef9-b7bb-c0de5c52d30e",
        title: "a stream",
        durationSec: 100,
        startedAt: "2026-12-24T16:30:00Z",
        channel: "somechannel",
        streamId: "100",
        access: "public",
        live: false,
        pageUrl: null,
    };
}

function kickClip(): Clip {
    return {
        provider: "kick",
        id: CLIP,
        title: "a clip",
        pageUrl: `https://kick.com/somechannel/clips/${CLIP}`,
        mediaUrl: "https://clips.kick.com/clip/playlist.m3u8",
        thumbnailUrl: null,
        durationSec: 33,
        views: 0,
        likes: 0,
        createdAt: "2026-11-19T05:39:48.000Z",
        channel: "somechannel",
        channelName: "SomeChannel",
        creator: null,
        category: null,
        mature: false,
        streamId: "100",
        vodOffsetSec: null,
    };
}

describe("downloadClip", () => {
    it("reports no quality for a skipped best-quality file, whose name does not carry one", async () => {
        const dir = mkdtempSync(join(tmpdir(), "clips-download-"));
        const provider = CLIP_PROVIDERS.twitch;
        const media = spyOn(provider, "clipMedia").mockResolvedValue({
            url: "https://clips.example.com/a.mp4",
            quality: "1080p60",
            best: true,
        });
        try {
            const clip: Clip = { ...kickClip(), provider: "twitch" };
            writeFileSync(join(dir, clipFileName(provider, clip)), "saved earlier");

            const row = await downloadClip({ provider, clip, quality: "1080p60", outDir: dir, force: false });

            expect([row.status, row.quality]).toEqual(["exists", null]);
        } finally {
            media.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("a clip download inside a scope that ends", () => {
    it("stops the run, and does not count the clip as failed", async () => {
        const dir = mkdtempSync(join(tmpdir(), "clips-stop-"));
        const scope = new AbortController();
        const media = spyOn(CLIP_PROVIDERS.twitch, "clipMedia").mockImplementation(async () => {
            scope.abort();
            throw new Error("the load ended");
        });

        try {
            await expect(
                withScope({ onStart: () => undefined, signal: scope.signal }, () =>
                    downloadClip({
                        provider: CLIP_PROVIDERS.twitch,
                        clip: { ...kickClip(), provider: "twitch" },
                        outDir: dir,
                        force: false,
                    })
                )
            ).rejects.toThrow("the load ended");
        } finally {
            media.mockRestore();
        }
    });
});

describe("a live chat inside a scope that ends", () => {
    it("closes its connection", async () => {
        const scope = new AbortController();
        let closed = 0;
        const source = liveChatSource({
            id: "twitch-live",
            title: "chat",
            provider: "twitch",
            fill: {
                version: 1,
                read: async () => [],
            } as unknown as ChatSource,
            originOf: async () => Date.now(),
            isLive: async () => true,
            connect: async () => {
                const over = Promise.withResolvers<void>();
                return {
                    closed: over.promise,
                    heardAt: () => Date.now(),
                    close: () => {
                        closed++;
                        over.resolve();
                    },
                };
            },
        });
        const recording = { vod: knownVod() } as Parameters<typeof source.read>[0]["recording"];

        await withScope({ onStart: () => undefined, signal: scope.signal }, () =>
            source.read({ recording, fromSec: -200, toSec: -100 })
        );
        await Bun.sleep(10);
        scope.abort();
        await Bun.sleep(10);

        expect(closed).toBe(1);
    });
});

describe("recordClips", () => {
    it("keeps each file's own quality, so a skipped best file never takes a lower file's quality", () => {
        const manifest: ClipsManifest = { version: 1, updatedAt: "", providers: {} };
        const section = providerSection(manifest, "twitch");
        const twitchClip = { ...kickClip(), provider: "twitch" as const };
        const record = (output: string, quality: string | null, status: "saved" | "exists") =>
            recordClips({
                section,
                rows: [{ clip: twitchClip, output, status, bytes: 1, quality }],
                sources: new Map(),
                rebaseOnPlaylistStart: false,
            });

        record("/clips/a-720p-tw_x.mp4", "720p", "saved");
        record("/clips/a-tw_x.mp4", null, "exists");

        const saved = section.clips[CLIP];
        expect([saved.file, saved.quality]).toEqual(["a-tw_x.mp4", null]);
        expect(Object.keys(saved.files).sort()).toEqual(["a-720p-tw_x.mp4", "a-tw_x.mp4"]);
        expect(saved.files["a-720p-tw_x.mp4"]?.quality).toBe("720p");
    });

    it("keeps no playlist start for a live VOD, whose playlist lists only a moving window", () => {
        const manifest: ClipsManifest = { version: 1, updatedAt: "", providers: {} };
        const section = providerSection(manifest, "kick");
        const vod: Vod = {
            provider: "kick",
            id: "vod-1",
            streamId: "100",
            title: "stream",
            channel: "somechannel",
            startedAt: "2026-11-18T23:28:44.000Z",
            durationSec: 0,
            live: true,
            access: "public",
            pageUrl: null,
        };
        const playback = {
            variantUrl: "https://cdn.example.com/v.m3u8",
            variantName: "source",
            bandwidth: 0,
            durationSec: 60,
            startAt: "2026-11-19T00:10:00.000Z",
        };

        recordVods(section, [{ vod, playback }]);
        expect(section.vods["100"]?.playlistStartAt).toBeNull();

        recordVods(section, [{ vod: { ...vod, live: false }, playback }]);
        expect(section.vods["100"]?.playlistStartAt).toBe("2026-11-19T00:10:00.000Z");
    });

    it("moves a stream's records to its new id when the site renamed it", () => {
        const manifest: ClipsManifest = { version: 1, updatedAt: "", providers: {} };
        const section = providerSection(manifest, "kick");
        const vod = (id: string, playlistless = false): Parameters<typeof recordVods>[1][number] => ({
            vod: {
                provider: "kick",
                id: `vod-${id}`,
                streamId: id,
                title: "stream",
                channel: "somechannel",
                startedAt: playlistless ? "2026-11-18T23:28:44Z" : "2026-11-18T23:28:44.000Z",
                durationSec: 60,
                live: false,
                access: "public",
                pageUrl: `https://kick.com/somechannel/videos/vod-${id}`,
            },
            playback: playlistless
                ? null
                : {
                      variantUrl: "https://cdn.example.com/v.m3u8",
                      variantName: "source",
                      bandwidth: 0,
                      durationSec: 60,
                      startAt: "2026-11-18T23:28:39.600Z",
                  },
        });
        const source: ClipSource = {
            streamId: "100",
            vodId: "vod-100",
            vodPageUrl: "https://kick.com/somechannel/videos/vod-100",
            vodUrlAtClip: null,
            startAt: null,
            endAt: null,
            vodOffsetSec: 25,
            vodEndOffsetSec: 45,
            offsetFrom: "site",
        };
        recordVods(section, [vod("100")]);
        recordClips({
            section,
            rows: [{ clip: kickClip(), output: "/clips/a.mp4", status: "saved", bytes: 1, quality: "source" }],
            sources: new Map([[kickClip().id, source]]),
            rebaseOnPlaylistStart: true,
        });

        recordVods(section, [vod("new", true)]);

        expect(Object.keys(section.vods)).toEqual(["new"]);
        expect(section.vods.new.playlistStartAt).toBe("2026-11-18T23:28:39.600Z");
        expect(section.clips[kickClip().id].source).toMatchObject({
            streamId: "new",
            vodId: "vod-new",
            vodPageUrl: "https://kick.com/somechannel/videos/vod-new",
            vodOffsetSec: 25,
        });
    });

    it("places a clip from a VOD playlist start recorded before, once the playlist is closed", () => {
        const manifest: ClipsManifest = { version: 1, updatedAt: "", providers: {} };
        const section = providerSection(manifest, "kick");
        section.vods["100"] = {
            id: "vod-1",
            streamId: "100",
            title: "stream",
            channel: "somechannel",
            startedAt: "2026-11-18T23:28:44.000Z",
            durationSec: 30000,
            live: false,
            access: "subscriber_only",
            pageUrl: null,
            playlistStartAt: "2026-11-18T23:28:39.600Z",
            checkedAt: "",
        };
        const clip: Clip = {
            provider: "kick",
            id: "clip_1",
            title: "a clip",
            pageUrl: "https://kick.com/somechannel/clips/clip_1",
            mediaUrl: "https://example.com/clip_1/playlist.m3u8",
            thumbnailUrl: null,
            durationSec: 33,
            views: 0,
            likes: 0,
            createdAt: "2026-11-19T05:39:48.000Z",
            channel: "somechannel",
            channelName: "SomeChannel",
            creator: null,
            category: null,
            mature: false,
            streamId: "100",
            vodOffsetSec: 22193,
        };
        const site: ClipSource = {
            streamId: "100",
            vodId: "vod-1",
            vodPageUrl: null,
            vodUrlAtClip: null,
            startAt: "2026-11-19T05:38:33.068Z",
            endAt: "2026-11-19T05:39:06.402Z",
            vodOffsetSec: 22193,
            vodEndOffsetSec: 22226.334,
            offsetFrom: "site",
        };
        recordClips({
            section,
            rows: [{ clip, output: "/clips/a.mp4", status: "saved", bytes: 1, quality: "source" }],
            sources: new Map([["clip_1", site]]),
            rebaseOnPlaylistStart: true,
        });

        const source = section.clips.clip_1.source;
        expect([source?.vodOffsetSec, source?.vodEndOffsetSec, source?.offsetFrom]).toEqual([
            22193.468,
            22226.802,
            "vod-playlist",
        ]);

        // Twitch's stream time comes from its own offset: a recorded playlist start never moves it.
        recordClips({
            section,
            rows: [{ clip, output: "/clips/a.mp4", status: "saved", bytes: 1, quality: "source" }],
            sources: new Map([["clip_1", site]]),
            rebaseOnPlaylistStart: false,
        });
        expect(section.clips.clip_1.source?.vodOffsetSec).toBe(22193);
    });
});
