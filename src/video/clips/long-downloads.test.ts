import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hlsInputArgs } from "@genesiscz/utils/hls/ffmpeg-input";
import { type HlsMediaPlaylist, parsePlaylist } from "@genesiscz/utils/hls/playlist";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { atomicWriteIo } from "@genesiscz/utils/storage/atomic-file";
import { firstPictureSec, holesOf } from "@genesiscz/utils/video/holes";
import * as videoProcess from "@genesiscz/utils/video/process";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { Command } from "commander";
import { readVttCues, rollingWords } from "../kick/captions";
import { kickProvider } from "../kick/provider";
import { fetchTwitchClip } from "../twitch/api";
import { chatRecordPath, downloadChat, recordLiveChat } from "./chat";
import { CHAT_SOURCES, pickChatSource } from "./chat-sources";
import { readChatterinoLog } from "./chat-sources/chatterino";
import { fileChatSource, readChatFile } from "./chat-sources/file";
import { parseIrcLine, twitchTagMessage } from "./chat-sources/irc";
import { readKickEmotes } from "./chat-sources/kick-replay";
import { type ChatSocket, liveChatSource, uncovered } from "./chat-sources/live";
import { daysOf, twitchLogReader } from "./chat-sources/twitch-log";
import { twitchReplayReader } from "./chat-sources/twitch-replay";
import { checkClipFiles, repairClipFiles, sayCheck } from "./check";
import { registerClipCommands } from "./command";
import { clipFileName, downloadClip } from "./download";
import { copyToMp4Command } from "./files";
import { readStreamSpan } from "./hls";
import { providerSection, readManifest, recordClips, updateManifestFile } from "./manifest";
import type { ChatMessage, ChatSource, Clip, ClipProvider, Vod } from "./types";
import { cutPlaylist, downloadVodPart, unexplained } from "./vod";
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
        expect(readdirSync(dir).sort()).toEqual([".chat.jsonl.source.json", "chat.jsonl"]);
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
            pace: async () => {},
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

describe("chat downloads that are read again", () => {
    const vod: Vod = { ...VOD, id: "777" };
    const message = (offsetSec: number): ChatMessage => ({
        id: `m${offsetSec}`,
        offsetSec,
        sentAt: "2026-01-01T00:00:00Z",
        type: "message",
        user: null,
        text: "hi",
        emotes: [],
    });
    const reader = (version: number, reads: number[] = [], failFrom = Number.POSITIVE_INFINITY): ChatSource => ({
        id: "twitch-replay",
        title: "test",
        kind: "replay",
        version,
        speed: 1,
        stretchSec: 300,
        jobs: 1,
        can: async () => ({ ok: true, why: "test" }),
        read: async ({ fromSec }) => {
            reads.push(fromSec);

            if (fromSec >= failFrom) {
                throw new Error("the site is down");
            }

            return [message(fromSec)];
        },
    });
    const run = (source: ChatSource, output: string) =>
        downloadChat({ recording: { vod }, source, fromSec: 0, toSec: 600, output, force: false, jobs: 1 });
    const current = CHAT_SOURCES["twitch-replay"].version;

    it("replaces a finished file of an older reader, and keeps a current one", async () => {
        const output = join(dir, "chat.jsonl");
        await run(reader(current - 1), output);
        const reads: number[] = [];

        expect((await run(reader(current, reads), output)).status).toBe("saved");
        expect(reads).toEqual([0, 300]);
        expect((await run(reader(current, reads), output)).status).toBe("exists");
        expect(reads).toEqual([0, 300]);
    });

    it("does not go on with a part of an older reader", async () => {
        const output = join(dir, "chat.jsonl");
        await expect(run(reader(current - 1, [], 300), output)).rejects.toThrow("the site is down");
        const reads: number[] = [];
        await run(reader(current, reads), output);
        expect(reads).toEqual([0, 300]);
    });

    it("knows the reader of a finished file whose run stopped before the record", async () => {
        const output = join(dir, "chat.jsonl");
        const write = atomicWriteIo.writeSync;

        for (const [version, status] of [
            [current, "exists"],
            [current - 1, "saved"],
        ] as const) {
            let writes = 0;
            const stopped = spyOn(atomicWriteIo, "writeSync").mockImplementation((...args) => {
                // The first one is the part file, the second one the record.
                if (++writes > 1) {
                    throw new Error("stopped");
                }

                return write(...args);
            });

            try {
                await expect(run(reader(version), output)).rejects.toThrow("stopped");
            } finally {
                stopped.mockRestore();
            }

            expect(readdirSync(dir).sort()).toEqual(["chat.jsonl", "chat.jsonl.part"]);
            expect((await run(reader(current), output)).status).toBe(status);
            expect(readdirSync(dir).sort()).toEqual([".chat.jsonl.source.json", "chat.jsonl"]);
            rmSync(output);
            rmSync(chatRecordPath(output));
        }
    });

    it("copies every message into the finished file as it was saved, also over a stopped run", async () => {
        const output = join(dir, "chat.jsonl");
        // JSON keeps U+2028 raw, so only "\n" may end a line of the part file.
        const said = (offsetSec: number): ChatMessage => ({ ...message(offsetSec), text: "one\u2028two" });
        const source = (failFrom?: number): ChatSource => ({
            ...reader(current, [], failFrom),
            read: async (ask) => {
                await reader(current, [], failFrom).read(ask);
                return [said(ask.fromSec)];
            },
        });
        await expect(run(source(300), output)).rejects.toThrow("the site is down");
        const saved = await run(source(), output);

        expect(saved.messages).toBe(2);
        expect(readFileSync(output, "utf8")).toBe([0, 300].map((at) => `${SafeJSON.stringify(said(at))}\n`).join(""));
    });

    it("keeps the saved chunks when the rewrite of the part stops", async () => {
        const output = join(dir, "chat.jsonl");
        await expect(run(reader(current, [], 300), output)).rejects.toThrow("the site is down");
        const saved = readFileSync(`${output}.part`, "utf8");
        const full = spyOn(atomicWriteIo, "writeSync").mockImplementation(() => {
            throw new Error("ENOSPC");
        });

        try {
            await expect(run(reader(current), output)).rejects.toThrow("ENOSPC");
        } finally {
            full.mockRestore();
        }

        expect(readFileSync(`${output}.part`, "utf8")).toBe(saved);
    });
});

describe("recording a running chat", () => {
    const vod: Vod = { ...VOD, live: true };
    const message = (offsetSec: number): ChatMessage => ({
        id: `m${offsetSec}`,
        offsetSec,
        sentAt: "2026-01-01T00:00:00Z",
        type: "message",
        user: null,
        text: "hi",
        emotes: [],
    });
    /** One message at the start of every stretch. */
    const source: ChatSource = {
        id: "twitch-live",
        title: "test",
        kind: "live",
        version: 1,
        speed: 1,
        stretchSec: 30,
        jobs: 1,
        can: async () => ({ ok: true, why: "test" }),
        read: async ({ fromSec }) => [message(fromSec + 1)],
    };
    const record = (output: string, durationSec: number) =>
        recordLiveChat({
            recording: { vod },
            source,
            output,
            lookUp: async () => ({ live: false, durationSec }),
        });
    const offsets = (path: string) =>
        readFileSync(path, "utf8")
            .trim()
            .split("\n")
            .map((line) => SafeJSON.parse(line, { strict: true }).offsetSec);

    it("reads an ended stream up to its end", async () => {
        const output = join(dir, "live.jsonl");
        await record(output, 100);
        expect(offsets(output)).toEqual([1, 31, 61, 91]);
    });

    it("drops a line cut off by a stopped run before it goes on", async () => {
        const output = join(dir, "live.jsonl");
        writeFileSync(`${output}.live`, `${SafeJSON.stringify(message(5))}\n{"id":"m9","offs`);
        await record(output, 30);
        expect(offsets(output)).toEqual([5, 6]);
    });

    it("refuses to go on in the saved lines of another recording, and leaves them as they are", async () => {
        const output = join(dir, "live.jsonl");
        const theirs = `${SafeJSON.stringify(message(500))}\n{"id":"cut`;
        writeFileSync(`${output}.live`, theirs);
        writeFileSync(
            chatRecordPath(`${output}.live`),
            SafeJSON.stringify({ chatOf: "twitch:999", fromSec: 0, toSec: null, source: "twitch-live", version: 1 })
        );
        await expect(record(output, 30)).rejects.toThrow("another recording");
        expect(readFileSync(`${output}.live`, "utf8")).toBe(theirs);
    });

    it("does not replace a finished file", async () => {
        const output = join(dir, "live.jsonl");
        writeFileSync(output, "mine\n");
        expect((await record(output, 30)).status).toBe("exists");
        expect(readFileSync(output, "utf8")).toBe("mine\n");
    });

    it("leaves a file that took the name while the stream was recorded", async () => {
        const output = join(dir, "live.jsonl");
        const saved = await recordLiveChat({
            recording: { vod },
            source,
            output,
            lookUp: async () => {
                writeFileSync(output, "mine\n");
                return { live: false, durationSec: 30 };
            },
        });

        expect(saved.status).toBe("exists");
        expect(readFileSync(output, "utf8")).toBe("mine\n");
        expect(offsets(`${output}.live`)).toEqual([1]);
    });

    it("reads a stopped recording of an older reader again, and keeps what it had", async () => {
        const output = join(dir, "live.jsonl");
        writeFileSync(`${output}.live`, `${SafeJSON.stringify(message(40))}\n`);
        writeFileSync(
            chatRecordPath(`${output}.live`),
            SafeJSON.stringify({ chatOf: "twitch:123456", fromSec: 0, toSec: null, source: "twitch-live", version: 0 })
        );
        await record(output, 60);
        expect(offsets(output)).toEqual([1, 31, 40]);
        expect(readdirSync(dir).sort()).toEqual([".live.jsonl.source.json", "live.jsonl"]);
    });
});

describe("a chat source's check", () => {
    const saved = (offsetSec: number, text = "hi") =>
        SafeJSON.stringify({
            id: `m${offsetSec}`,
            offsetSec,
            sentAt: "2026-01-01T00:00:00Z",
            type: "message",
            user: null,
            text,
            emotes: [],
        });

    it("reads a saved chat whose message says comments", () => {
        expect(readChatFile(`${saved(1, "comments")}\n${saved(2)}\n`)).toHaveLength(2);
    });

    it("looks only at the start of a chat file", async () => {
        const file = join(dir, "chat.jsonl");
        writeFileSync(file, `${`${saved(1)}\n`.repeat(2000)}not a line`);
        expect((await fileChatSource.can({ vod: VOD, file })).ok).toBe(true);
        writeFileSync(file, '{"title":"a video"}\n');
        expect((await fileChatSource.can({ vod: VOD, file })).ok).toBe(false);
    });

    it("makes no message to count Chatterino's sessions", () => {
        const read = readChatterinoLog(
            "# Start logging at 2026-01-02 10:00:00 CET\n[10:00:05] alice: hi\n",
            "2026-01-02",
            new Date("2026-01-02T10:00:00").getTime(),
            () => false
        );
        expect(read.messages).toEqual([]);
        expect(read.sessions).toHaveLength(1);
    });

    it("asks for no day that starts when the recording ends", () => {
        expect(daysOf("2026-01-01T23:00:00Z", 3600)).toEqual([{ year: 2026, month: 1, day: 1 }]);
    });

    it("asks a log service only for the asked stretch, and in parts when it is long", async () => {
        const start = Date.parse("2026-01-01T00:00:00Z");
        const asked: string[][] = [];
        const fake = stubFetch((url, init) => {
            if (url.includes("/list?")) {
                return Response.json({
                    availableLogs: [1, 2, 3].map((day) => ({ year: "2026", month: "1", day: String(day) })),
                });
            }

            if (url.includes("/channel/")) {
                const { pathname, searchParams } = new URL(url);
                const [from, to] = [searchParams.get("from") ?? "", searchParams.get("to") ?? ""];
                expect(pathname).toBe("/channel/desk");
                asked.push([from, to]);
                const messages = [10, 100, 250, 500]
                    .map((at) => ({ at, timestamp: new Date(start + at * 1000).toISOString() }))
                    .filter(({ timestamp }) => timestamp >= from && timestamp < to)
                    .map(({ at, timestamp }) => ({ text: "hi", timestamp, tags: { id: `m${at}` } }));
                // The service says 404 for a stretch without a message.
                return messages.length > 0 ? Response.json({ messages }) : new Response("Not found", { status: 404 });
            }

            expect(String(init?.body)).toContain("comments");
            const node = {
                id: "m100",
                contentOffsetSeconds: 100,
                createdAt: new Date(start + 100_000).toISOString(),
                commenter: null,
                message: { fragments: [{ text: "hi" }] },
            };
            return Response.json({
                data: { video: { comments: { edges: [{ cursor: "c", node }], pageInfo: { hasNextPage: false } } } },
            });
        });
        const source = twitchLogReader({ pace: async () => {} });
        const recording = {
            vod: { ...VOD, startedAt: "2026-01-01T00:00:00Z", durationSec: 200_000 },
            span: { fromSec: 0, toSec: 200 },
        };

        try {
            expect((await source.can(recording)).ok).toBe(true);
            expect(asked).toEqual([["2025-12-31T23:58:00.000Z", "2026-01-01T00:05:20.000Z"]]);
            const messages = await source.read({ recording, fromSec: 0, toSec: 200_000 });
            expect(messages.map((m) => m.offsetSec)).toEqual([10, 100]);

            asked.length = 0;
            const whole = { vod: { ...recording.vod, id: "whole", durationSec: 46_800 } };
            expect((await source.can(whole)).ok).toBe(true);
            expect(asked.map(([from]) => from)).toEqual([
                "2025-12-31T23:58:00.000Z",
                "2026-01-01T05:58:00.000Z",
                "2026-01-01T11:58:00.000Z",
            ]);
            expect(asked.at(-1)?.[1]).toBe("2026-01-01T13:02:00.000Z");
            expect(await source.read({ recording: whole, fromSec: 0, toSec: 46_800 })).toHaveLength(4);
            expect(asked).toHaveLength(3);
        } finally {
            fake.mockRestore();
        }
    });
});

describe("the live chat socket", () => {
    const vod: Vod = { ...VOD, live: true };

    function setup({ live = async () => true, lookLiveMs = 3_600_000 } = {}) {
        const asked: Array<{ from: number; to: number }> = [];
        const closed = Promise.withResolvers<void>();
        const connected = Promise.withResolvers<ChatSocket>();
        let isClosed = false;
        let heardAt = 0;
        const socket: ChatSocket = {
            closed: closed.promise,
            close: () => {
                isClosed = true;
                closed.resolve();
            },
            heardAt: () => heardAt,
        };
        const fill: ChatSource = {
            id: "twitch-replay",
            title: "fill",
            kind: "replay",
            version: 1,
            speed: 1,
            stretchSec: 30,
            jobs: 1,
            can: async () => ({ ok: true, why: "test" }),
            read: async ({ fromSec, toSec }) => {
                asked.push({ from: fromSec, to: toSec });
                return [];
            },
        };
        const source = liveChatSource({
            id: "twitch-live",
            title: "test",
            provider: "twitch",
            fill,
            originOf: async () => 0,
            isLive: live,
            lookLiveMs,
            connect: () => connected.promise,
        });
        return {
            source,
            asked,
            connect: () => connected.resolve(socket),
            isClosed: () => isClosed,
            hear: (ms: number) => {
                heardAt = ms;
            },
        };
    }

    const clock = (ms: number) => spyOn(Date, "now").mockReturnValue(ms);

    it("closes a connection that is made after the stop", async () => {
        const site = setup();
        const stop = new AbortController();
        const now = clock(100_000);

        try {
            await site.source.read({ recording: { vod }, fromSec: 0, toSec: 1, signal: stop.signal });
            stop.abort();
            site.connect();
            await Bun.sleep(5);
            expect(site.isClosed()).toBe(true);
        } finally {
            now.mockRestore();
        }
    });

    it("closes the socket when the stream has ended", async () => {
        const site = setup({ live: async () => false, lookLiveMs: 20 });
        const stop = new AbortController();
        const now = clock(100_000);

        try {
            site.connect();
            await site.source.read({ recording: { vod }, fromSec: 0, toSec: 1, signal: stop.signal });
            await Bun.sleep(100);
            expect(site.isClosed()).toBe(true);
        } finally {
            stop.abort();
            now.mockRestore();
        }
    });

    it("fills from the replay what follows the last thing an open socket heard", async () => {
        const site = setup();
        const stop = new AbortController();
        const recording = { vod };
        const now = clock(10_000);

        try {
            site.connect();
            await site.source.read({ recording, fromSec: 0, toSec: 1, signal: stop.signal });
            await Bun.sleep(5);
            site.hear(100_000);
            now.mockReturnValue(400_000);
            site.asked.length = 0;
            await site.source.read({ recording, fromSec: 20, toSec: 300, signal: stop.signal });
            expect(site.asked).toEqual([{ from: 95, to: 300 }]);
        } finally {
            stop.abort();
            now.mockRestore();
        }
    });
});

describe("download-chat of a running stream", () => {
    const run = async (args: string[], file?: string) => {
        let isLive = true;
        const provider: ClipProvider = {
            ...kickProvider,
            refusal: async () => null,
            parseTarget: () => ({ kind: "vod", id: "1" }),
            fetchVod: async () => {
                const vod: Vod = { ...VOD, provider: "kick", durationSec: 20, live: isLive };
                isLive = false;
                return vod;
            },
        };
        const program = new Command().exitOverride();
        registerClipCommands(program, provider);
        const chat = file ? ["--source", "file", "--chat-file", file] : [];
        await program.parseAsync(["kick", "download-chat", "1", ...args, ...chat], { from: "user" });
    };

    it("refuses a range", async () => {
        // A file source and an --out in the test folder keep a run that does not refuse away from the network.
        const file = join(dir, "in.jsonl");
        writeFileSync(file, "");
        const args = ["--from", "1:00", "--out", join(dir, "out.jsonl")];
        await expect(run(args, file)).rejects.toThrow("after it ends");
    });

    it("reports how far the recording is with --json --progress", async () => {
        const file = join(dir, "in.jsonl");
        writeFileSync(file, "");
        const result = spyOn(out, "result").mockImplementation(() => {});
        const errors = spyOn(process.stderr, "write").mockImplementation(() => true);

        try {
            await run(["--json", "--progress", "--out", join(dir, "out.jsonl")], file);
            expect(errors.mock.calls.map(([line]) => String(line)).join("")).toContain('"doneToSec":30');
        } finally {
            result.mockRestore();
            errors.mockRestore();
        }
    });

    it("answers --json with JSON", async () => {
        const file = join(dir, "in.jsonl");
        const line = { id: "a", offsetSec: 1, sentAt: "x", type: "message", user: null, text: "hi", emotes: [] };
        writeFileSync(file, `${SafeJSON.stringify(line)}\n`);
        const result = spyOn(out, "result").mockImplementation(() => {});

        try {
            await run(["--json", "--out", join(dir, "out.jsonl")], file);
            expect(result.mock.calls[0]?.[0]).toMatchObject({ status: "saved", messages: 1 });
        } finally {
            result.mockRestore();
        }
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

describe("Kick's subtitles across the wrap of the time stamps", () => {
    it("keeps the words in the order of the video, and says each one once", () => {
        const wrap = 2 ** 33 / 90_000;
        const cues = [
            { at: wrap - 1, words: ["so", "we"] },
            { at: 0.5, words: ["so", "we", "go"] },
        ];

        expect(rollingWords(cues, wrap - 2).map(({ word }) => word)).toEqual(["so", "we", "go"]);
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

    it("starts the playlist at the first part the site still has", async () => {
        const fake = stubFetch((url) => new Response(packet, { status: url.endsWith("/0.ts") ? 404 : 200 }));

        try {
            const parts = await run(join(dir, "first-lost.parts"));
            expect(parts.startSec).toBe(10);
            expect(parts.holes).toEqual([{ kind: "lost", fromSec: 0, toSec: 10 }]);
        } finally {
            fake.mockRestore();
        }
    });

    it("leaves out what lies before a part that is lost ahead of the cut", async () => {
        const fake = stubFetch((url) => new Response(packet, { status: url.endsWith("/1.ts") ? 404 : 200 }));

        try {
            const parts = await downloadVodParts({
                playlist,
                provider: "twitch",
                fromSec: 0,
                toSec: 40,
                partsDir: join(dir, "lead-lost.parts"),
                jobs: 1,
                cutFromSec: 22,
            });
            expect(parts.startSec).toBe(20);
            expect(readFileSync(parts.playlistPath, "utf8")).not.toContain("000000-0.ts");
        } finally {
            fake.mockRestore();
        }
    });

    it("keeps what a lost part does not explain of a gap", () => {
        const known = [{ kind: "lost", fromSec: 10, toSec: 20 }] as const;
        expect(unexplained({ kind: "gap", fromSec: 9, toSec: 22 }, known)).toEqual([
            { kind: "gap", fromSec: 9, toSec: 10 },
            { kind: "gap", fromSec: 20, toSec: 22 },
        ]);
        expect(unexplained({ kind: "gap", fromSec: 9.6, toSec: 20.4 }, known)).toEqual([]);
        expect(unexplained({ kind: "gap", fromSec: 30, toSec: 30.5 }, known)).toEqual([
            { kind: "gap", fromSec: 30, toSec: 30.5 },
        ]);
    });

    it("refuses a manifest that names a file outside its folder", async () => {
        const record = { bytes: 1, quality: null, recordedAt: "2026-01-01T00:00:00Z" };

        for (const name of ["../other.mp4", "sub/other.mp4", ".."]) {
            const clips = {
                c: {
                    ...{ id: "c", title: "t", pageUrl: "p", mediaUrl: null, thumbnailUrl: null, channel: "streamer-a" },
                    ...{ channelName: "streamer-a", creator: null, category: null, mature: false, createdAt: "x" },
                    ...{ durationSec: 1, views: 0, likes: 0, bytes: 1, status: "saved", recordedAt: "x", source: null },
                    file: null,
                    files: { [name]: record },
                },
            };
            const folder = mkdtempSync(join(dir, "manifest-"));
            const manifest = { version: 1, updatedAt: "x", providers: { kick: { clips, vods: {}, vodParts: {} } } };
            writeFileSync(join(folder, "clips-manifest.json"), SafeJSON.stringify(manifest));
            expect(() => readManifest(folder)).toThrow("is not a clips manifest");
            writeFileSync(
                join(folder, "clips-manifest.json"),
                SafeJSON.stringify({
                    ...manifest,
                    providers: {
                        kick: { clips: { c: { ...clips.c, file: name, files: {} } }, vods: {}, vodParts: {} },
                    },
                })
            );
            expect(() => readManifest(folder)).toThrow("leaves the folder");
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

describe.skipIf(!Bun.which("ffmpeg"))("a long cut whose first part the site no longer has", () => {
    const BASE = "https://d1.cloudfront.net/made-up/";
    let made: string;

    beforeAll(async () => {
        made = mkdtempSync(join(tmpdir(), "video-lost-start-"));
        await runVideoCommand({
            command: [
                ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=2:d=660"],
                ...["-f", "lavfi", "-i", "sine=440:d=660", "-c:v", "mpeg2video", "-g", "4", "-c:a", "aac"],
                ...["-f", "segment", "-segment_time", "10", "-segment_format", "mpegts", join(made, "%d.ts")],
            ],
            timeoutMs: 60_000,
        });
    }, 90_000);

    afterAll(() => rmSync(made, { recursive: true, force: true }));

    it("begins at the first part there is and reports no other gap", async () => {
        const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:10", "#EXT-X-PLAYLIST-TYPE:VOD"];
        lines.push(...Array.from({ length: 66 }, (_, index) => ["#EXTINF:10,", `${index}.ts`]).flat());
        const text = [...lines, "#EXT-X-ENDLIST", ""].join("\n");
        const fake = stubFetch((url) => {
            const name = url.slice(BASE.length);
            return name === "0.ts"
                ? new Response("no", { status: 404 })
                : new Response(new Uint8Array(readFileSync(join(made, name))));
        });

        try {
            const ask = () =>
                downloadVodPart({
                    vod: { ...VOD, durationSec: 660 },
                    playback: {
                        variantUrl: `${BASE}index.m3u8`,
                        variantName: "small",
                        bandwidth: 100_000,
                        durationSec: 660,
                        startAt: null,
                    },
                    fromSec: 5,
                    toSec: 650,
                    outDir: dir,
                    force: false,
                    fetchPlaylist: async (url) => ({ text, url }),
                    jobs: 4,
                });
            const saved = await ask();
            const lost = [{ kind: "lost" as const, fromSec: 0, toSec: 10 }];
            expect(saved.holes).toEqual(lost);
            // The second run finds the file, and knows its holes as well as the first.
            expect(await ask()).toMatchObject({ status: "exists", holes: lost });
            // A file from before the holes were written down: nobody knows, which is not "none".
            rmSync(`${saved.output}.holes.json`);
            expect((await ask()).holes).toBeNull();
        } finally {
            fake.mockRestore();
        }
    });
});

describe.skipIf(!Bun.which("ffmpeg"))("a Kick clip, whose parts are byte ranges of several files", () => {
    const SITE = "https://clips.kick.com/made-up/";
    const PARTS = 9;
    let made: string;
    /** Three files, each with three parts of two seconds, and the playlist that names their bytes. */
    const site = new Map<string, Buffer>();

    beforeAll(async () => {
        made = mkdtempSync(join(tmpdir(), "video-ranges-"));
        const pattern = join(made, "p%d.ts");
        const command = [
            ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=10:d=18"],
            ...["-f", "lavfi", "-i", "sine=440:d=18", "-c:v", "mpeg2video", "-g", "20", "-c:a", "aac"],
            ...["-f", "segment", "-segment_time", "2", "-segment_format", "mpegts", pattern],
        ];
        await runVideoCommand({ command, timeoutMs: 60_000 });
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
    async function fileWithHole(path: string): Promise<void> {
        const lines = (site.get("clip.m3u8")?.toString() ?? "").split("\n");
        const at = lines.indexOf("325.ts");
        writeFileSync(join(made, "hole.m3u8"), lines.toSpliced(at - 2, 3).join("\n"));

        for (const name of ["324.ts", "325.ts", "326.ts"]) {
            writeFileSync(join(made, name), site.get(name) ?? "");
        }

        const command = copyToMp4Command({ input: join(made, "hole.m3u8"), output: path, local: true });
        await runVideoCommand({ command, timeoutMs: 60_000 });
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
            await runVideoCommand({ command, timeoutMs: 60_000 });
            expect(await holesOf(output, { lengthSec: 18 })).toEqual([]);
        } finally {
            server.stop(true);
        }
    });

    it("is found by the check when it was saved with a hole, and repaired only where the site still has it", async () => {
        const names = [FIRST, SECOND].map((id) => clipFileName(kickProvider, clip(id)));
        for (const name of names) {
            await fileWithHole(join(dir, name));
        }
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
        const run = { provider: kickProvider, dir, jobs: 1 };
        const seen = await checkClipFiles(run);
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
            const repaired = await repairClipFiles(run);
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

    /** One clip saved under its name, recorded as `durationSec` long with `bytes` bytes. */
    async function recordOne(durationSec: number, bytes: number): Promise<string> {
        const name = clipFileName(kickProvider, clip(FIRST));
        await updateManifestFile({
            dir,
            change: (manifest) => {
                recordClips({
                    section: providerSection(manifest, "kick"),
                    rows: [
                        {
                            clip: { ...clip(FIRST), durationSec },
                            output: join(dir, name),
                            status: "saved",
                            bytes,
                            quality: "source",
                        },
                    ],
                    sources: new Map(),
                    rebaseOnPlaylistStart: true,
                });
            },
        });
        return join(dir, name);
    }

    const recordedBytes = () => providerSection(readManifest(dir), "kick").clips[`clip_${FIRST}`].bytes;

    it("is whole when it has all that the site has, also when its page names more", async () => {
        const long = { ...clip(FIRST), durationSec: 42 };
        const server = stubSite();
        const page = spyOn(kickProvider, "fetchClip").mockResolvedValue(long);
        const run = { provider: kickProvider, dir, jobs: 1 };

        try {
            await downloadClip({ provider: kickProvider, clip: clip(FIRST), outDir: dir, force: false });
            const path = await recordOne(42, 1);
            await recordOne(42, readFileSync(path).length);
            expect((await checkClipFiles(run)).files[0].state).toBe("holes");
            const [repaired] = (await repairClipFiles(run)).files;
            expect(repaired.state).toBe("repaired");
            expect(repaired.siteSec).toBeCloseTo(18, 0);
            expect(sayCheck(repaired)).toContain("The site has only its first 18.0 s");
        } finally {
            page.mockRestore();
            server.done();
        }

        // The next check knows it, and no repair loads the same clip again and again.
        expect((await checkClipFiles(run)).files[0].state).toBe("whole");
        expect((await repairClipFiles(run)).files[0].state).toBe("whole");
    });

    it("finds a file that stops before the end the site names", async () => {
        const server = stubSite();

        try {
            await downloadClip({ provider: kickProvider, clip: clip(FIRST), outDir: dir, force: false });
        } finally {
            server.done();
        }

        await recordOne(30, 1);
        const seen = await checkClipFiles({ provider: kickProvider, dir, jobs: 1 });
        expect(seen.files.map((row) => row.state)).toEqual(["holes"]);
        expect(seen.files[0].holes[0].toSec).toBe(30);
    });

    it("brings a stale size up to date on repair, and check leaves it", async () => {
        const server = stubSite();

        try {
            await downloadClip({ provider: kickProvider, clip: clip(FIRST), outDir: dir, force: false });
        } finally {
            server.done();
        }

        const path = await recordOne(18, 1);
        await checkClipFiles({ provider: kickProvider, dir, jobs: 1 });
        expect(recordedBytes()).toBe(1);
        const repaired = await repairClipFiles({ provider: kickProvider, dir, jobs: 1 });
        expect(repaired.files.map((row) => row.state)).toEqual(["whole"]);
        expect(recordedBytes()).toBe(readFileSync(path).length);
    });

    it("refuses a direct MP4 that stops before the length the site names", async () => {
        const short = join(made, "short.mp4");
        await runVideoCommand({
            command: ["ffmpeg", "-v", "error", "-y", "-i", join(made, "p0.ts"), "-c", "copy", short],
            timeoutMs: 60_000,
        });
        const real = videoProcess.runVideoCommand;
        // The CDN serves 2 of the 18 seconds, and ffmpeg ends with exit 0.
        const ffmpeg = spyOn(videoProcess, "runVideoCommand").mockImplementation(async (options) => {
            if (options.command[0] !== "ffmpeg") {
                return real(options);
            }

            copyFileSync(short, options.command.at(-1) ?? "");
            return "";
        });
        const provider = {
            ...kickProvider,
            clipMedia: async () => ({ url: `${SITE}short.mp4`, quality: "source", best: true }),
        };

        try {
            const row = await downloadClip({ provider, clip: clip(FIRST), outDir: dir, force: false });
            expect(row.status).toBe("failed");
            expect(row.error).toMatch(/came with holes/);
        } finally {
            ffmpeg.mockRestore();
        }
    });

    it("repairs a record from before qualities were kept per file in the quality it was saved with", async () => {
        const path = await recordOne(18, 1);
        await fileWithHole(path);
        await updateManifestFile({
            dir,
            change: (manifest) => {
                const record = providerSection(manifest, "kick").clips[`clip_${FIRST}`];
                record.quality = "720p60";
                record.files = {};
            },
        });
        const asked: Array<string | undefined> = [];
        const provider = {
            ...kickProvider,
            clipQualities: true,
            fetchClip: async () => clip(FIRST),
            clipMedia: async ({ quality }: { quality?: string }) => {
                asked.push(quality);
                throw new Error("enough");
            },
        };
        await repairClipFiles({ provider, dir, jobs: 1 });
        expect(asked).toEqual(["720p60"]);
    });
});
