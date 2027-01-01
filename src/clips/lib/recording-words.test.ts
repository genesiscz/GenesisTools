import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { setPaused } from "./auto";
import { saveCandidates } from "./candidates";
import { clipsDir } from "./paths";
import { noteChatFile, noteRecording } from "./recording";
import { NearLooks } from "./recording-near";
import { chatBook, type KnownVod, knownVod, recordingWords } from "./recording-words";
import { WordBook } from "./strong-words";

const before = env.tools.getHome();
const URL = "https://www.twitch.tv/videos/1000001";
const ID = "twitch-1000001";
let folder = "";

const line = (offsetSec: number, name: string, text: string, emotes: Array<{ id: string; name: string }> = []) =>
    SafeJSON.stringify({ offsetSec, type: "message", user: { id: name, name }, text, emotes });

beforeEach(() => {
    rmSync(folder || join(tmpdir(), "nothing-here"), { recursive: true, force: true });
    folder = mkdtempSync(join(tmpdir(), "clips-words-"));
    env.testing.set("GENESIS_TOOLS_HOME", folder);
    const chat = clipsDir("vods", ID, "chat.jsonl");
    mkdirSync(clipsDir("vods", ID), { recursive: true });
    const viewers = Array.from({ length: 12 }, (_, index) => `viewer${index}`);
    const lines = [
        ...viewers.map((name) => line(20, name, "hello")),
        ...Array.from({ length: 300 }, (_, index) => line(30 + index * 11, viewers[index % 12], "it is what it is")),
        ...viewers.map((name, index) =>
            line(1810 + index / 4, name, index % 3 ? "KEKW" : "KEKWWW", [{ id: "7", name: "KEKW" }])
        ),
        ...viewers.slice(0, 4).map((name) => line(2100, name, "kekw")),
        ...viewers.map((name) => line(1500, name, "alice @bob !clip https://a.test/x")),
        line(1505, "Alice", "is"),
        ...Array.from({ length: 40 }, () => line(2400, "viewer1", "me me me me")).slice(0, 5),
    ];
    writeFileSync(chat, lines.join("\n"));
    const vod = {
        id: ID,
        url: URL,
        site: "twitch" as const,
        title: "Night",
        streamer: "streamer-a",
        durationSec: 3600,
        chat,
    };
    saveCandidates({ version: 1, vod, foundAt: "2026-01-01T00:00:00.000Z", candidates: [] });
    noteRecording({ id: ID, site: "twitch", url: URL, title: "Night" });
    noteChatFile(ID, { file: "chat.jsonl", reader: "twitch-replay", version: 2, fromSec: 0, toSec: 3600 });
});

afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", before);
    rmSync(folder, { recursive: true, force: true });
});

const vod = (): KnownVod => {
    const known = knownVod(ID);

    if (!known) {
        throw new Error("the recording is not known");
    }

    return known;
};

test("a word counts by its peaks: a greeting is one, and a name, an address and what stands in a sentence are none", () => {
    mkdirSync(clipsDir("emotes", "twitch"), { recursive: true });
    writeFileSync(clipsDir("emotes", "twitch", "7.png"), "picture");
    const { words, messages, stepSec } = recordingWords(vod());
    const picture = clipsDir("emotes", "twitch", "7.png");
    expect({ stepSec, words }).toEqual({
        stepSec: 900,
        words: [
            { word: "KEKW", who: "chat", picture, counts: [0, 0, 2, 0] },
            { word: "hello", who: "chat", picture: null, counts: [1, 0, 0, 0] },
        ],
    });
    expect(messages).toBeGreaterThan(300);
    // The page Moments asks the same book, so both pages say the same number.
    expect(chatBook(vod())?.book.peaksOf("kekw")).toHaveLength(2);
});

test("one person alone makes no peak, and a phrase counts like a word", () => {
    const say = (atSec: number, who: string, text: string) => ({ atSec, who, text });
    const book = new WordBook([
        ...[1, 2, 3, 4].map((sec) => say(sec, "a", "me me")),
        ...["a", "b", "c"].map((who, index) => say(100 + index, who, "Clip it now")),
        ...["a", "b", "c"].map((who, index) => say(104 + index, who, "clip IT")),
        ...["a", "b", "c"].map((who, index) => say(200 + index * 8, who, "clip it")),
    ]);
    expect(book.peaksOf("me")).toEqual([]);
    expect(book.peaksOf("clip it")).toEqual([100]);
    expect(new WordBook([say(5, "a", "x")].map(({ atSec }) => ({ atSec, text: "now" }))).peaksOf("now")).toEqual([5]);
});

test("a close look answers at once, loads a sound that nobody measured, and says when it is there", async () => {
    const asked: Array<[number, number]> = [];
    const told: string[] = [];
    let done = () => {};
    const heard = new Promise<void>((resolve) => {
        done = resolve;
    });
    const looks = new NearLooks(
        async ({ fromSec, toSec }) => {
            asked.push([fromSec, toSec]);
            const db = Array.from({ length: (toSec - fromSec) * 4 }, (_, i) => (fromSec + i / 4 >= 1810 ? -8 : -50));
            return { fromSec, stepSec: 0.25, db };
        },
        (id) => {
            told.push(id);
            done();
        }
    );
    const part = { fromSec: 1790, toSec: 1830 };
    const first = await looks.look(vod(), part);
    expect(first).toMatchObject({ sound: null, loading: true });
    expect(first.chat).toHaveLength(40);
    // The chat is dated back to the moment that it answers.
    expect(first.chat?.indexOf(1)).toBeGreaterThan(10);
    await heard;
    const second = await looks.look(vod(), part);
    expect(second.loading).toBe(false);
    expect(second.sound).toHaveLength(160);
    expect(second.sound?.[78]).toBe(0);
    expect(second.sound?.[81]).toBe(1);
    await looks.look(vod(), { fromSec: 1780, toSec: 1840 });
    expect({ asked, told }).toEqual({ asked: [[1770, 1850]], told: [ID] });
});

test("nothing is loaded while all work is stopped, from a recording that is gone, or again right after a failure", async () => {
    let tries = 0;
    const told: string[] = [];
    const looks = new NearLooks(
        async () => {
            tries += 1;
            throw new Error("the network is away");
        },
        (id) => told.push(id)
    );
    const part = { fromSec: 100, toSec: 130 };
    await setPaused(true);
    expect((await looks.look(vod(), part)).loading).toBe(false);
    await setPaused(false);
    expect((await looks.look(vod(), part)).loading).toBe(true);
    await Bun.sleep(1);
    expect((await looks.look(vod(), part)).loading).toBe(false);
    expect({ tries, told }).toEqual({ tries: 1, told: [ID] });

    noteRecording({ id: ID, site: "twitch", url: URL, title: "Night", goneAt: "2026-01-02T00:00:00.000Z" });
    const gone = new NearLooks(
        async () => Promise.reject(new Error("never")),
        () => undefined
    );
    expect((await gone.look(vod(), part)).loading).toBe(false);
});

test("two looks at once load one part, and the second does not take the place of the first", async () => {
    let loads = 0;
    const looks = new NearLooks(
        () => {
            loads += 1;
            return new Promise<never>(() => {});
        },
        () => undefined
    );
    const other = { ...vod(), id: "twitch-1000002" };
    const part = { fromSec: 100, toSec: 130 };
    const [first, second] = await Promise.all([looks.look(vod(), part), looks.look(other, part)]);
    expect([first.loading, second.loading, loads]).toEqual([true, false, 1]);
});
