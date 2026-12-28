import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hlsInputArgs } from "@genesiscz/utils/hls/ffmpeg-input";
import { type HlsMediaPlaylist, parsePlaylist } from "@genesiscz/utils/hls/playlist";
import { SafeJSON } from "@genesiscz/utils/json";
import { firstPictureSec, holesOf } from "@genesiscz/utils/video/holes";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { readVttCues, rollingWords } from "../kick/captions";
import { kickProvider } from "../kick/provider";
import { fetchTwitchClip } from "../twitch/api";
import { downloadChat } from "./chat";
import { pickChatSource } from "./chat-sources";
import { readChatterinoLog } from "./chat-sources/chatterino";
import { readChatFile } from "./chat-sources/file";
import { parseIrcLine, twitchTagMessage } from "./chat-sources/irc";
import { readKickEmotes } from "./chat-sources/kick-replay";
import { uncovered } from "./chat-sources/live";
import { twitchReplayReader } from "./chat-sources/twitch-replay";
import { checkClipFiles } from "./check";
import { clipFileName, downloadClip } from "./download";
import { copyToMp4Command } from "./files";
import { readStreamSpan } from "./hls";
import { providerSection, readManifest, recordClips, updateManifestFile } from "./manifest";
import type { ChatMessage, ChatSource, Clip, Vod } from "./types";
import { cutPlaylist } from "./vod";
import { downloadVodParts, partCandidates } from "./vod-parts";

let dir: string;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "video-long-"));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

function stubFetch(run: (url: string, init?: RequestInit) => Response) {
    const fake = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => run(String(input), init);
    return spyOn(globalThis, "fetch").mockImplementation(Object.assign(fake, { preconnect: fetch.preconnect }));
}

const VOD: Vod = {
    provider: "twitch",
    id: "123456",
    streamId: "123456",
    title: "stream",
    channel: "desk",
    startedAt: "2026-01-01T00:00:00Z",
    durationSec: 1200,
    live: false,
    access: "public",
    pageUrl: null,
};

describe("downloadChat", () => {
    const message = (offsetSec: number): ChatMessage => ({
        id: `m${offsetSec}`,
        offsetSec,
        sentAt: "2026-01-01T00:00:00Z",
        type: "message",
        user: null,
        text: "hi",
        emotes: [],
    });

    /** One message a minute; `failFrom` makes the ranges from there on fail. */
    function minuteReader(reads: number[], failFrom = Number.POSITIVE_INFINITY): ChatSource {
        return {
            id: "twitch-replay",
            title: "one a minute",
            kind: "replay",
            version: 1,
            speed: 1,
            stretchSec: 300,
            jobs: 4,
            can: async () => ({ ok: true, why: "test" }),
            read: async ({ fromSec, toSec }) => {
                reads.push(fromSec);

                if (fromSec >= failFrom) {
                    throw new Error("the site is down");
                }

                return Array.from({ length: (toSec - fromSec) / 60 }, (_, minute) => message(fromSec + minute * 60));
            },
        };
    }

    const run = (source: ChatSource, output: string, toSec = 1200) =>
        downloadChat({ recording: { vod: VOD }, source, fromSec: 0, toSec, output, force: false, jobs: 1 });

    it("goes on after the last saved stretch, also when the run was killed in the middle of a write", async () => {
        const output = join(dir, "chat.jsonl");
        await expect(run(minuteReader([], 600), output)).rejects.toThrow("the site is down");
        expect(existsSync(output)).toBe(false);
        writeFileSync(`${output}.part`, `${readFileSync(`${output}.part`, "utf8")}{"id":"m600","offs`);

        const reads: number[] = [];
        const result = await run(minuteReader(reads), output);

        expect(reads).toEqual([600, 900]);
        const offsets = readFileSync(output, "utf8")
            .trim()
            .split("\n")
            .map((line) => SafeJSON.parse(line, { strict: true }).offsetSec);
        expect(offsets).toEqual(Array.from({ length: 20 }, (_, minute) => minute * 60));
        expect(result.messages).toBe(20);
        expect(readdirSync(dir)).toEqual(["chat.jsonl"]);
    });

    it("refuses to go on with a stopped download of another range", async () => {
        const output = join(dir, "chat.jsonl");
        await expect(run(minuteReader([], 600), output)).rejects.toThrow("the site is down");
        await expect(run(minuteReader([]), output, 900)).rejects.toThrow("another chat or range");
    });
});

describe("chat messages", () => {
    it("shows a Kick emote as its name", () => {
        expect(readKickEmotes("ok [emote:37226:KEKW][emote:1:x]")).toEqual({
            text: "ok KEKWx",
            emotes: [
                { id: "37226", name: "KEKW" },
                { id: "1", name: "x" },
            ],
        });
    });

    it("reads Twitch pages until the range ends, and keeps only the range", async () => {
        const edge = (at: number) => ({
            cursor: `c${at}`,
            node: {
                id: `m${at}`,
                contentOffsetSeconds: at,
                createdAt: "2026-01-01T00:00:00Z",
                commenter: null,
                message: { fragments: [{ text: "hi " }, { text: "Kappa", emote: { emoteID: "25" } }] },
            },
        });
        const pages = [
            [edge(95), edge(100)],
            [edge(110), edge(120)],
        ];
        const queries: string[] = [];
        const fake = stubFetch((_url, init) => {
            queries.push(String(init?.body));
            const edges = pages[queries.length - 1];
            return Response.json({ data: { video: { comments: { edges, pageInfo: { hasNextPage: true } } } } });
        });

        try {
            const messages = await twitchReplayReader("123456", { pace: async () => {} })({
                fromSec: 100,
                toSec: 120,
            });
            expect(messages.map(({ offsetSec }) => offsetSec)).toEqual([100, 110]);
            expect(messages[0]).toMatchObject({ text: "hi Kappa", emotes: [{ id: "25", name: "Kappa" }], user: null });
            expect(queries).toHaveLength(2);
            expect(queries[1]).toContain("c100");
        } finally {
            fake.mockRestore();
        }
    });
});

describe("Twitch's silent limit", () => {
    const edge = (at: number) => ({
        cursor: `c${at}`,
        node: {
            id: `m${at}`,
            contentOffsetSeconds: at,
            createdAt: "2026-01-01T00:00:00Z",
            commenter: null,
            message: { fragments: [{ text: "hi" }] },
        },
    });
    const page = (at: number[], hasNextPage: boolean) => ({ edges: at.map(edge), pageInfo: { hasNextPage } });
    const empty = page([], false);

    /** Each answer is the video part of one reply; the queries and waits are kept. */
    function twitch(answers: object[]) {
        const queries: string[] = [];
        const waits: number[] = [];
        const fake = stubFetch((_url, init) => {
            queries.push(String(init?.body));
            return Response.json({ data: { video: answers[queries.length - 1] } });
        });
        const read = twitchReplayReader("123456", {
            wait: async (ms) => {
                waits.push(ms);
            },
        });
        return { queries, waits, read, done: () => fake.mockRestore() };
    }

    it("waits for an empty page that was promised, and loses nothing", async () => {
        const site = twitch([{ comments: page([100], true) }, { comments: empty }, { comments: page([110], false) }]);

        try {
            const messages = await site.read({ fromSec: 100, toSec: 200 });
            expect(messages.map(({ offsetSec }) => offsetSec)).toEqual([100, 110]);
            expect(site.waits).toEqual([10_500]);
        } finally {
            site.done();
        }
    });

    it("takes an empty stretch as the end only while a place with messages still answers", async () => {
        const site = twitch([
            { comments: page([100], false) },
            { comments: empty },
            { comments: empty, canary: empty },
            { comments: empty, canary: { edges: [{}] } },
        ]);

        try {
            await site.read({ fromSec: 100, toSec: 200 });
            expect(await site.read({ fromSec: 500, toSec: 800 })).toEqual([]);
            expect(site.queries[2]).toContain("canary: comments(contentOffsetSeconds: 100)");
            expect(site.waits).toEqual([10_500]);
        } finally {
            site.done();
        }
    });
});

describe("chat sources", () => {
    const ORIGIN = Date.parse("2026-01-02T10:00:00Z");

    it("reads a Twitch IRC line with its emotes, and a sub notice as the replay shows it", () => {
        const line = parseIrcLine(
            "@display-name=Alice;emotes=25:6-10;id=m1;user-id=7;tmi-sent-ts=1 :alice!alice@alice.tmi.twitch.tv PRIVMSG #streamer_a :hello Kappa"
        );
        expect([line.command, line.nick, line.trailing]).toEqual(["PRIVMSG", "alice", "hello Kappa"]);
        const said = twitchTagMessage({
            tags: line.tags,
            text: "hello Kappa",
            sentAtMs: ORIGIN + 61_400,
            originMs: ORIGIN,
        });
        expect(said).toMatchObject({
            offsetSec: 61,
            text: "hello Kappa",
            user: { id: "7", name: "Alice" },
            emotes: [{ id: "25", name: "Kappa" }],
        });

        const notice = parseIrcLine(
            "@id=m2;system-msg=bob\\ssubscribed.;emotes= :tmi.twitch.tv USERNOTICE #streamer_a :yo"
        );
        const sub = twitchTagMessage({
            tags: notice.tags,
            text: notice.trailing ?? "",
            sentAtMs: ORIGIN,
            originMs: ORIGIN,
        });
        expect(sub?.text).toBe("bob subscribed. yo");
        expect(twitchTagMessage({ tags: { "ban-duration": "5" }, text: "x", sentAtMs: 0, originMs: 0 })).toBeNull();
    });

    it("asks the replay for every stretch that no open connection saw", () => {
        const covered = [
            { from: 40, to: 70 },
            { from: 80, to: null },
        ];
        expect(uncovered(covered, 0, 100)).toEqual([
            { from: 0, to: 40 },
            { from: 70, to: 80 },
        ]);
        expect(uncovered([], 5, 9)).toEqual([{ from: 5, to: 9 }]);
        expect(uncovered(covered, 85, 200)).toEqual([]);
    });

    it("reads a Chatterino log in local time with its sessions", () => {
        const origin = new Date("2026-01-02T10:00:00").getTime();
        const read = readChatterinoLog(
            "# Start logging at 2026-01-02 10:00:00 CET\n[10:00:05] alice: hi\n[10:00:09] Šárka sarka: ahoj: ty\n[10:00:10] bob subscribed with Prime.\n# Stop logging at 2026-01-02 10:30:00 CET\n",
            "2026-01-02",
            origin
        );
        expect(read.sessions).toEqual([{ from: origin, to: origin + 1_800_000 }]);
        expect(read.messages.map((m) => [m.offsetSec, m.user?.name ?? null, m.text])).toEqual([
            [5, "alice", "hi"],
            [9, "sarka", "ahoj: ty"],
            [10, null, "bob subscribed with Prime."],
        ]);
    });

    it("reads a TwitchDownloader file and a saved chat", () => {
        const downloaded = readChatFile(
            SafeJSON.stringify({
                comments: [
                    {
                        _id: "a",
                        created_at: "2026-01-02T10:00:03Z",
                        content_offset_seconds: 3,
                        commenter: { _id: "1", display_name: "alice" },
                        message: { body: "Kappa", fragments: [{ text: "Kappa", emoticon: { emoticon_id: "25" } }] },
                    },
                ],
            })
        );
        expect(downloaded[0]).toMatchObject({ offsetSec: 3, text: "Kappa", emotes: [{ id: "25", name: "Kappa" }] });
        const saved = `${SafeJSON.stringify(downloaded[0])}\n`;
        expect(readChatFile(saved)).toEqual(downloaded);
    });

    it("takes the fastest source that can and says why the faster ones cannot", async () => {
        const source = (id: "file" | "twitch-log" | "twitch-replay", speed: number, ok: boolean): ChatSource => ({
            id,
            title: id,
            kind: "replay",
            version: 1,
            speed,
            stretchSec: 1,
            jobs: 1,
            can: async () => ({ ok, why: `${id} ${ok}` }),
            read: async () => [],
        });
        const sources = [
            source("twitch-replay", 20, true),
            source("twitch-log", 60, false),
            source("file", 100, false),
        ];
        const picked = await pickChatSource({ vod: VOD }, { sources });
        expect([picked.source.id, picked.why]).toEqual(["twitch-replay", "twitch-replay true"]);
        expect(picked.refused.map((r) => r.id)).toEqual(["file", "twitch-log"]);
        await expect(pickChatSource({ vod: VOD }, { sources, prefer: "twitch-log" })).rejects.toThrow("cannot read");
    });
});

describe("Twitch clip places", () => {
    it("stands a clip at its start, because Twitch names its end", async () => {
        const fake = stubFetch(() =>
            Response.json({
                data: {
                    clip: {
                        id: "1",
                        slug: "Abc",
                        title: "t",
                        url: "https://www.twitch.tv/a/clip/Abc",
                        viewCount: 1,
                        durationSeconds: 47,
                        createdAt: "2026-01-01T00:00:00Z",
                        videoOffsetSeconds: 9482,
                        video: { id: "12345" },
                    },
                },
            })
        );

        try {
            expect((await fetchTwitchClip("Abc")).vodOffsetSec).toBe(9435);
        } finally {
            fake.mockRestore();
        }
    });
});

describe("Kick's rolling subtitles", () => {
    it("gives each word the time of the first cue that shows it, on the clock of the saved file", () => {
        const cues = readVttCues(
            "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:20.000 --> 00:00:20.500\nso we\n\n00:00:20.500 --> 00:00:21.000\nso we go\n\n00:00:21.000 --> 00:00:21.500\ngo\nhome\n"
        );

        expect(rollingWords(cues, 30).map(({ word, start }) => [word, start])).toEqual([
            ["so", 0],
            ["we", 0],
            ["go", 0.5],
            ["home", 1],
        ]);
    });
});

describe("downloadVodParts", () => {
    const BASE = "https://vod.ttvnw.net/x/";
    const packet = Uint8Array.from({ length: 188 }, (_, index) => (index === 0 ? 0x47 : 0));

    function playlistOf(text: string): HlsMediaPlaylist {
        const playlist = parsePlaylist(`#EXTM3U\n#EXT-X-TARGETDURATION:10\n${text}`, `${BASE}index.m3u8`);

        if (playlist.kind !== "media") {
            throw new Error("not a media playlist");
        }

        return playlist;
    }

    const playlist = playlistOf(
        "#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:10,\n2-unmuted.ts\n#EXTINF:10,\n3.ts\n"
    );
    const run = (partsDir: string) =>
        downloadVodParts({ playlist, provider: "twitch", fromSec: 0, toSec: 40, partsDir, jobs: 1 });

    it("names the lost and the muted stretches, and asks only for the parts that are not on disk", async () => {
        const partsDir = join(dir, "vod.mp4.parts");
        mkdirSync(partsDir);
        writeFileSync(join(partsDir, "000000-0.ts"), packet);
        // Cut off in the middle of a packet, as a crash of the Mac leaves it.
        writeFileSync(join(partsDir, "000003-3.ts"), packet.slice(0, 100));
        const asked: string[] = [];
        const fake = stubFetch((url) => {
            const name = url.slice(BASE.length);
            asked.push(name);
            return name === "3.ts" || name === "2-muted.ts"
                ? new Response(packet)
                : new Response("no", { status: name === "1.ts" ? 404 : 403 });
        });

        try {
            const parts = await run(partsDir);
            expect(asked).toEqual(["1.ts", "2.ts", "2-unmuted.ts", "2-muted.ts", "3.ts"]);
            expect(parts.holes).toEqual([
                { kind: "lost", fromSec: 10, toSec: 20 },
                { kind: "muted", fromSec: 20, toSec: 30 },
            ]);
            expect(readFileSync(parts.playlistPath, "utf8").split("\n").slice(4, -1)).toEqual([
                "#EXTINF:10,",
                "000000-0.ts",
                "#EXT-X-DISCONTINUITY",
                "#EXTINF:10,",
                "000002-2-muted.ts",
                "#EXTINF:10,",
                "000003-3.ts",
                "#EXT-X-ENDLIST",
            ]);
        } finally {
            fake.mockRestore();
        }
    });

    it("asks for the silent file only when the ones with sound are gone", () => {
        expect(partCandidates(`${BASE}12-unmuted.ts?a=1`)).toEqual([
            `${BASE}12.ts?a=1`,
            `${BASE}12-unmuted.ts?a=1`,
            `${BASE}12-muted.ts?a=1`,
        ]);
        expect(partCandidates(`${BASE}12.ts`)).toEqual([`${BASE}12.ts`]);
    });

    it("tries a broken part again", async () => {
        const answers = [
            new Response(packet),
            new Response("<html>"),
            new Response(packet),
            ...Array.from({ length: 4 }, () => new Response(packet)),
        ];
        let asked = 0;
        const fake = stubFetch(() => answers[asked++]);

        try {
            const parts = await run(join(dir, "again.parts"));
            // Part 1 took two requests; part 2 came with its sound at the first name.
            expect(asked).toBe(5);
            expect(parts.holes).toEqual([]);
        } finally {
            fake.mockRestore();
        }
    });
});

describe.skipIf(!Bun.which("ffmpeg"))(
    "a cut from a recording whose playlist lags behind the clock of the video",
    () => {
        let dir: string;
        let input: string;

        beforeAll(async () => {
            dir = mkdtempSync(join(tmpdir(), "video-late-cut-"));
            input = join(dir, "vod.m3u8");
            const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:4", "#EXT-X-PLAYLIST-TYPE:VOD"];
            // Each part holds 4 seconds and the playlist says 3.6, so part 5 stands at 18 s there and starts at 20 s.
            const parts = Array.from({ length: 8 }, (_, index) => ["#EXTINF:3.6,", `p${index}.ts`]).flat();
            writeFileSync(input, [...lines, ...parts, "#EXT-X-ENDLIST", ""].join("\n"));
            await runVideoCommand({
                command: [
                    ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=10:d=32"],
                    ...["-f", "lavfi", "-i", "sine=440:d=32", "-c:v", "mpeg2video", "-g", "20", "-c:a", "aac"],
                    ...["-f", "segment", "-segment_time", "4", "-segment_format", "mpegts", join(dir, "p%d.ts")],
                ],
                timeoutMs: 60_000,
            });
        });

        afterAll(() => rmSync(dir, { recursive: true, force: true }));

        it("starts with a picture, although ffmpeg opens a part that begins too late", async () => {
            const cut = { fromSec: 18.5, lengthSec: 4 };
            const late = join(dir, "late.mp4");
            await runVideoCommand({
                command: copyToMp4Command({ input, output: late, cut, local: true }),
                timeoutMs: 60_000,
            });
            expect(await firstPictureSec(late)).toBeCloseTo(1.5, 1);
            expect((await holesOf(late, { lengthSec: 4 })).map((hole) => [hole.kind, hole.fromSec])).toEqual([
                ["picture", 0],
                ["sound", 0],
            ]);

            const output = join(dir, "cut.mp4");
            expect(await cutPlaylist({ input, output, cut, vodFromSec: 18.5, local: true, timeoutMs: 60_000 })).toEqual(
                []
            );
            expect(await firstPictureSec(output)).toBe(0);
            expect(await holesOf(output, { lengthSec: 4 })).toEqual([]);
        });

        it("needs one try when the part begins before the cut", async () => {
            const output = join(dir, "early.mp4");
            const cut = { fromSec: 16.5, lengthSec: 4 };
            await runVideoCommand({
                command: copyToMp4Command({ input, output, cut, local: true }),
                timeoutMs: 60_000,
            });
            expect(await firstPictureSec(output)).toBe(0);
        });
    }
);

describe.skipIf(!Bun.which("ffmpeg"))("a Kick clip, whose parts are byte ranges of several files", () => {
    const SITE = "https://clips.kick.com/made-up/";
    const PARTS = 9;
    let made: string;
    /** Three files, each with three parts of two seconds, and the playlist that names their bytes. */
    const site = new Map<string, Buffer>();

    beforeAll(() => {
        made = mkdtempSync(join(tmpdir(), "video-ranges-"));
        const pattern = join(made, "p%d.ts");
        const command = [
            ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=10:d=18"],
            ...["-f", "lavfi", "-i", "sine=440:d=18", "-c:v", "mpeg2video", "-g", "20", "-c:a", "aac"],
            ...["-f", "segment", "-segment_time", "2", "-segment_format", "mpegts", pattern],
        ];
        const run = Bun.spawnSync(command, { env: process.env });
        expect(run.stderr.toString()).toBe("");
        const lines = ["#EXTM3U", "#EXT-X-VERSION:4", "#EXT-X-TARGETDURATION:2", "#EXT-X-PLAYLIST-TYPE:VOD"];
        lines.push("#EXT-X-PROGRAM-DATE-TIME:2026-01-02T00:00:00.000Z");

        for (let first = 0; first < PARTS; first += 3) {
            const own = [0, 1, 2].map((i) => readFileSync(join(made, `p${first + i}.ts`)));
            const name = `${324 + first / 3}.ts`;
            let offset = 0;

            for (const part of own) {
                lines.push("#EXTINF:2.0,", `#EXT-X-BYTERANGE:${part.length}@${offset}`, name);
                offset += part.length;
            }

            site.set(name, Buffer.concat(own));
        }

        site.set("clip.m3u8", Buffer.from([...lines, "#EXT-X-ENDLIST", ""].join("\n")));
    });

    afterAll(() => {
        rmSync(made, { recursive: true, force: true });
    });

    /** Serves the files like the CDN; `refuses` answers 404 for one range. */
    function answer(name: string, range: string | null, refuses?: string): Response {
        const bytes = site.get(name);
        const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range ?? "") ?? [];

        if (!bytes || (refuses && refuses === `${name} ${from}`)) {
            return new Response("no", { status: 404 });
        }

        return from === undefined
            ? new Response(new Uint8Array(bytes))
            : new Response(new Uint8Array(bytes.subarray(Number(from), to ? Number(to) + 1 : undefined)), {
                  status: 206,
                  headers: { "content-range": `bytes ${from}-${to || bytes.length - 1}/${bytes.length}` },
              });
    }

    const stubSite = (refuses?: string) => {
        const asked: string[] = [];
        const fake = stubFetch((url, init) => {
            const name = url.slice(SITE.length);
            const range = new Headers(init?.headers).get("range");
            asked.push(name);
            return answer(name, range, refuses);
        });
        return { asked, done: () => fake.mockRestore() };
    };

    const clip = (id: string): Clip => ({
        provider: "kick",
        id: `clip_${id}`,
        title: "made up",
        channel: "streamer-a",
        channelName: "streamer-a",
        creator: null,
        category: null,
        mature: false,
        createdAt: "2026-01-02T00:00:00Z",
        durationSec: 18,
        views: 1,
        likes: 0,
        pageUrl: `https://kick.com/streamer-a/clips/clip_${id}`,
        mediaUrl: `${SITE}clip.m3u8`,
        thumbnailUrl: null,
        streamId: null,
        vodOffsetSec: null,
    });
    const FIRST = "01M7RY9637GFHTX1SEQE9EWJ88";
    const SECOND = "01M7RY9637GFHTX1SEQE9EWJ99";

    /** What ffmpeg saved until 2026-12-28: the first part of the second file is not in it. */
    function fileWithHole(path: string): void {
        const lines = (site.get("clip.m3u8")?.toString() ?? "").split("\n");
        const at = lines.indexOf("325.ts");
        writeFileSync(join(made, "hole.m3u8"), lines.toSpliced(at - 2, 3).join("\n"));

        for (const name of ["324.ts", "325.ts", "326.ts"]) {
            writeFileSync(join(made, name), site.get(name) ?? "");
        }

        const command = copyToMp4Command({ input: join(made, "hole.m3u8"), output: path, local: true });
        expect(Bun.spawnSync(command, { env: process.env }).stderr.toString()).toBe("");
    }

    it("is saved with every part", async () => {
        const server = stubSite();

        try {
            const row = await downloadClip({ provider: kickProvider, clip: clip(FIRST), outDir: dir, force: false });
            expect([row.status, row.error]).toEqual(["saved", undefined]);
            expect(await holesOf(row.output, { lengthSec: 18 })).toEqual([]);
            expect(server.asked.filter((name) => name.endsWith(".ts"))).toHaveLength(PARTS);
            expect(readdirSync(dir)).toHaveLength(1);
        } finally {
            server.done();
        }
    });

    it("is read through the playlist of playlists that Kick gives a clip with subtitles", async () => {
        site.set(
            "master.m3u8",
            Buffer.from(
                [
                    "#EXTM3U",
                    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subtitles_en.m3u8"',
                    '#EXT-X-STREAM-INF:BANDWIDTH=11002085,RESOLUTION=1920x1080,SUBTITLES="subs"',
                    "clip.m3u8",
                    "",
                ].join("\n")
            )
        );
        const server = stubSite();
        const wrapped = { ...clip(FIRST), mediaUrl: `${SITE}master.m3u8` };

        try {
            const span = await readStreamSpan({ url: wrapped.mediaUrl, fetchText: kickProvider.fetchPlaylist });
            expect(span).toMatchObject({ startAt: "2026-01-02T00:00:00.000Z", durationSec: 18 });
            const row = await downloadClip({ provider: kickProvider, clip: wrapped, outDir: dir, force: false });
            expect([row.status, row.quality]).toEqual(["saved", "source"]);
            expect(server.asked.filter((name) => name.endsWith(".ts"))).toHaveLength(PARTS);
        } finally {
            server.done();
        }
    });

    it("is loaded again and then refused when a part is missing", async () => {
        const server = stubSite("325.ts 0");

        try {
            const row = await downloadClip({ provider: kickProvider, clip: clip(FIRST), outDir: dir, force: false });
            expect(row.status).toBe("failed");
            expect(row.error).toMatch(/came with holes 2 times: 2\.\d s are missing at 0:00:0[56]/);
            expect(readdirSync(dir)).toEqual([]);
        } finally {
            server.done();
        }
    });

    it("reaches ffmpeg whole over the network too", async () => {
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: (request) => answer(new URL(request.url).pathname.slice(1), request.headers.get("range")),
        });
        const input = `http://127.0.0.1:${server.port}/clip.m3u8`;
        const output = join(dir, "network.mp4");

        try {
            const command = ["ffmpeg", "-v", "error", ...hlsInputArgs(input), "-i", input, "-c", "copy", output];
            await Bun.spawn(command, { env: process.env }).exited;
            expect(await holesOf(output, { lengthSec: 18 })).toEqual([]);
        } finally {
            server.stop(true);
        }
    });

    it("is found by the check when it was saved with a hole, and repaired only where the site still has it", async () => {
        const names = [FIRST, SECOND].map((id) => clipFileName(kickProvider, clip(id)));
        names.forEach((name) => {
            fileWithHole(join(dir, name));
        });
        const before = readFileSync(join(dir, names[1]));
        await updateManifestFile({
            dir,
            change: (manifest) => {
                recordClips({
                    section: providerSection(manifest, "kick"),
                    rows: [FIRST, SECOND].map((id, i) => ({
                        clip: clip(id),
                        output: join(dir, names[i]),
                        status: "saved",
                        bytes: before.length,
                        quality: "source",
                    })),
                    sources: new Map(),
                    rebaseOnPlaylistStart: true,
                });
            },
        });
        const check = (repair: boolean) => checkClipFiles({ provider: kickProvider, dir, repair, jobs: 1 });
        const seen = await check(false);
        expect(seen.files.map((row) => row.state)).toEqual(["holes", "holes"]);
        expect(seen.files[0].holes.map((hole) => hole.kind).sort()).toEqual(["picture", "sound"]);

        const server = stubSite();
        const page = spyOn(kickProvider, "fetchClip").mockImplementation(async (id) => {
            if (id === `clip_${SECOND}`) {
                throw new Error("Kick has no such clip");
            }

            return clip(FIRST);
        });

        try {
            const repaired = await check(true);
            expect(repaired.files.map(({ state, error }) => [state, error])).toEqual([
                ["repaired", undefined],
                ["kept", "Kick has no such clip"],
            ]);
        } finally {
            page.mockRestore();
            server.done();
        }

        expect(await holesOf(join(dir, names[0]), { lengthSec: 18 })).toEqual([]);
        expect(readFileSync(join(dir, names[1])).equals(before)).toBe(true);
        const record = providerSection(readManifest(dir), "kick").clips[`clip_${FIRST}`];
        expect(record.bytes).toBe(readFileSync(join(dir, names[0])).length);
        expect(readdirSync(dir).filter((name) => name.startsWith("."))).toEqual([]);
    });
});
