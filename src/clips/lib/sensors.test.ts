import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import blocklist from "./chat-blocklist.json";
import { withSafeChat } from "./chat-messages";
import { mayShow } from "./chat-safety";
import type { ChatEvent } from "./chat-signal";
import * as loudness from "./loudness";
import { makeMatte, matteMovieOf, mattePathFor } from "./matte";
import { holesPathFor, knownHoles } from "./movie-holes";
import { movieMark } from "./movie-mark";
import * as nativeScan from "./native-scan";
import { assertRan, readScan, scanReader } from "./native-scan";
import { transcriptPathFor } from "./paths";
import { canRun, chatSpikes, loudnessFacts, SENSORS } from "./sensors";
import { factsWith, WEBCAM } from "./test-facts";
import { levelsOf, levelsPathFor } from "./trim-levels";

const event = (atSec: number, who: string, text = "KEKW"): ChatEvent => ({ atSec, who, text, kinds: [] });

describe("the sensors on this side", () => {
    test("a chat spike counts different people against the hour before, from the clip's start", () => {
        const calm = Array.from({ length: 700 }, (_, i) => event(i * 5, `viewer-${i % 3}`));
        const burst = Array.from({ length: 12 }, (_, i) => event(3510 + i * 0.2, `viewer-${i}`, `haha ${i}`));
        const oneLoudViewer = Array.from({ length: 40 }, (_, i) => event(3530 + i * 0.1, "viewer-1"));
        const events = [...calm, ...burst, ...oneLoudViewer].sort((a, b) => a.atSec - b.atSec);
        const spikes = chatSpikes(events, 3500, 3560);
        expect(spikes).toHaveLength(1);
        expect(spikes[0].people).toBeGreaterThanOrEqual(12);
        expect(spikes[0].fromSec).toBeLessThanOrEqual(10);
        expect(spikes[0].toSec).toBeGreaterThan(10);
        expect(spikes[0].sample).toContain("haha 3");
        // The events are dated six seconds earlier than they were written.
        expect(spikes[0].messages).toContainEqual({ atSec: 16.6, text: "haha 3" });
        expect(chatSpikes([], 3500, 3560)).toEqual([]);
    });

    test("a chat file that starts shortly before the clip is not a silent hour before it", () => {
        // Eight people in every five seconds, from 3400 s on: the usual level of this stream, not a spike.
        const steady = Array.from({ length: 256 }, (_, i) => event(3400 + i * 0.625, `viewer-${i % 40}`));
        expect(chatSpikes(steady, 3500, 3560)).toEqual([]);
    });
    test("loudness is measured against the audible rest, so silence does not make every word loud", () => {
        const facts = loudnessFacts([-90, -90, -90, -90, -24, -25, -24, -8, -25], 0.25);
        expect(facts[4].z).toBeCloseTo(0, 1);
        expect(facts[7]).toMatchObject({ atSec: 1.875 });
        expect(facts[7].z).toBeGreaterThan(4);
        expect(facts[0].z).toBeLessThan(-10);
        expect(loudnessFacts([])).toEqual([]);
    });

    test("words come from the transcript beside the movie; a spread time says so, and no transcript is no sensor", async () => {
        const movie = join(mkdtempSync(join(tmpdir(), "clips-sensors-")), "clip.mp4");
        const words = SENSORS.find((sensor) => sensor.id === "words");

        if (!words) {
            throw new Error("the words sensor is missing");
        }

        expect(canRun(words, { movie, clip: null })).toBe(false);
        writeFileSync(
            transcriptPathFor(movie),
            SafeJSON.stringify({
                segments: [
                    { text: "ahoj lidi", start: 1, end: 3 },
                    { text: "dobrý", start: 4, end: 5, words: [{ word: "dobrý", start: 4.1, end: 4.6 }] },
                ],
            })
        );
        expect(canRun(words, { movie, clip: null })).toBe(true);
        const native = () => Promise.reject(new Error("no app is needed for words"));
        const facts = await words.run({ movie, durationSec: 10, clip: null, streamer: null, maxLoad: 100, native });
        expect(facts).toMatchObject([
            { kind: "word", fromSec: 1, text: "ahoj", estimated: true },
            { kind: "word", toSec: 3, text: "lidi", estimated: true },
            { kind: "word", fromSec: 4.1, toSec: 4.6, text: "dobrý", estimated: false },
        ]);
    });

    test("the app's lines arrive in any pieces, and its error is the reason", () => {
        const head = { kind: "head", atSec: 0.2, box: { x: 0.1, y: 0.1, width: 0.1, height: 0.2 }, mouthOpen: null };
        const text = [
            { type: "movie", durationSec: 30, width: 1920, height: 1080 },
            { type: "fact", fact: head },
            { type: "done", seconds: 4.2, frames: 150, framesWithHead: 149, framesTracked: 3 },
        ]
            .map((line) => `${SafeJSON.stringify(line)}\n`)
            .join("");
        const bytes = new TextEncoder().encode(text);
        const reader = scanReader();

        for (let at = 0; at < bytes.length; at += 7) {
            reader.push(bytes.slice(at, at + 7));
        }

        expect(reader.result()).toMatchObject({
            facts: [head],
            movie: { width: 1920 },
            stats: { framesWithHead: 149 },
        });
        const failed = scanReader();
        const line = new TextEncoder().encode('{"type":"error","error":"there is no movie at /x.mp4"}\n');
        expect(() => failed.push(line)).toThrow("there is no movie at /x.mp4");
        expect(() => failed.result()).toThrow("ended before");
    });

    test("a line that makes the result unusable ends the command and is the reason", async () => {
        const after = join(mkdtempSync(join(tmpdir(), "clips-scan-")), "went-on");
        const script = `echo '{"type":"error","error":"no movie"}'; sleep 3; touch "$1"`;

        await expect(readScan({ command: ["sh", "-c", script, "sh", after] })).rejects.toThrow("no movie");
        expect(existsSync(after)).toBe(false);
    });

    test("one sensor that gives up is named, and the facts of the others stay", () => {
        const reader = scanReader();
        const lines = [
            { type: "movie", durationSec: 30, width: 1920, height: 1080 },
            { type: "failed", sensor: "text", error: "no reader" },
            { type: "fact", fact: { kind: "beat", atSec: 1 } },
            { type: "done", seconds: 4.2 },
        ];
        reader.push(new TextEncoder().encode(lines.map((line) => `${SafeJSON.stringify(line)}\n`).join("")));
        expect(reader.result()).toMatchObject({
            facts: [{ kind: "beat" }],
            failed: [{ sensor: "text", error: "no reader" }],
        });
    });
});

describe("a pass of its own", () => {
    test("is not kept as done when its sensor gave up, and does not mind another one", () => {
        const failed = [{ sensor: "voice", error: "no model" }];
        expect(() => assertRan({ failed }, "voice", "The voice")).toThrow("The voice could not be made: no model");
        expect(() => assertRan({ failed }, "matte", "The mask")).not.toThrow();
    });
});

describe("chat that may stand in a picture", () => {
    const listed = Object.values(blocklist.hate)
        .flat()
        .map((entry) => entry.replace(/\*$/u, ""));
    const lookalike = (word: string) =>
        word.replace(/i/g, "1").replace(/a/g, "4").replace(/e/g, "3").replace(/o/g, "0");

    test("every listed word is refused, as written, with digits and in a sentence", () => {
        const shown = listed.flatMap((word) =>
            [word, word.toUpperCase(), lookalike(word), `hele ${word} jo`].filter((text) => mayShow(text))
        );
        expect(shown).toEqual([]);
    });

    test("a listed word broken apart by spaces or dots is refused too", () => {
        const shown = listed.flatMap((word) =>
            [
                [...word].join(" "),
                [...word].join("."),
                `${word.slice(0, 2)} ${word.slice(2)}`,
                [...lookalike(word)].join(" "),
            ].filter((text) => mayShow(text))
        );
        expect(shown).toEqual([]);
    });

    test("ordinary words stay, and swearing stays unless the clip has to be clean", () => {
        const plain = ["to je židle", "negativní test", "dobrá hra", "kurva to je gól", "spicy", "homogenní", "nigdy"];
        expect(plain.filter((text) => !mayShow(text))).toEqual([]);
        expect(mayShow("kurva to je gól", { clean: true })).toBe(false);
        expect(mayShow("dobrá hra", { clean: true })).toBe(true);
    });

    test("facts of an older scan lose such a message before any effect reads them", () => {
        const spike = {
            kind: "chat-spike" as const,
            fromSec: 1,
            toSec: 5,
            people: 6,
            z: 4,
            sample: ["dobrá hra", listed[0]],
            messages: [
                { atSec: 2, text: listed[0] },
                { atSec: 3, text: "dobrá hra" },
            ],
        };
        const written = { kind: "chat-line" as const, by: 1, emotes: [] };
        const facts = {
            version: 1 as const,
            movie: "/tmp/a.mp4",
            durationSec: 10,
            sensors: [],
            facts: [spike, { ...written, atSec: 6, text: listed[0] }, { ...written, atSec: 7, text: "dobrá hra" }],
        };
        const [safe, ...lines] = withSafeChat(facts).facts;
        expect(safe).toMatchObject({ sample: ["dobrá hra"], messages: [{ atSec: 3, text: "dobrá hra" }] });
        expect(lines).toEqual([{ ...written, atSec: 7, text: "dobrá hra" }]);
    });
});

describe("a new transcript", () => {
    test("changes the stamp of the words sensor, so the next scan reads it again", () => {
        const movie = join(mkdtempSync(join(tmpdir(), "clips-stamp-")), "a.mp4");
        const words = SENSORS.find((sensor) => sensor.id === "words");
        expect(words?.stamp?.({ movie, clip: null })).toBeUndefined();
        writeFileSync(transcriptPathFor(movie), '{"segments":[]}');
        const first = words?.stamp?.({ movie, clip: null });
        writeFileSync(transcriptPathFor(movie), '{"segments":[{"text":"ahoj","start":0,"end":1}]}');
        expect(words?.stamp?.({ movie, clip: null })).not.toBe(first);
    });
});

describe("what a scan wrote about a movie", () => {
    const folder = () => mkdtempSync(join(tmpdir(), "clips-beside-"));

    test("the holes are read again when another movie of the same size stands there", () => {
        const movie = join(folder(), "movie.mp4");
        writeFileSync(movie, "aaaa");
        const mark = movieMark(movie);
        writeFileSync(holesPathFor(movie), SafeJSON.stringify({ version: 2, mark, holes: [] }));
        expect(knownHoles(movie)).toEqual([]);
        writeFileSync(movie, "bbbb");
        utimesSync(movie, new Date(0), new Date(0));

        expect(knownHoles(movie)).toBeUndefined();
    });

    test("the levels are heard again when another movie of the same size stands there", async () => {
        const movie = join(folder(), "movie.mp4");
        writeFileSync(movie, "aaaa");
        const mark = movieMark(movie);
        writeFileSync(levelsPathFor(movie), SafeJSON.stringify({ version: 1, mark, stepSec: 0.1, db: [-20] }));
        const heard = spyOn(loudness, "soundLevels").mockResolvedValue([-30]);

        try {
            expect((await levelsOf(movie)).db).toEqual([-20]);
            writeFileSync(movie, "bbbb");
            utimesSync(movie, new Date(0), new Date(0));
            expect((await levelsOf(movie)).db).toEqual([-30]);
        } finally {
            heard.mockRestore();
        }
    });

    test("a matte without anybody to cut out takes the old one away, and only when it is placed", async () => {
        const movie = join(folder(), "movie.mp4");
        const grey = mattePathFor(movie).replace(/\.json$/u, ".mov");
        writeFileSync(grey, "old");
        writeFileSync(mattePathFor(movie), SafeJSON.stringify({ movie: basename(grey) }));
        const made = await makeMatte({ ...factsWith([]), movie }, { maxLoad: 100 });
        expect(matteMovieOf(movie)).toBe(grey);
        made.place();

        expect(matteMovieOf(movie)).toBeNull();
        expect(existsSync(grey)).toBe(false);
    });

    test("a matte scan that fails leaves nothing behind", async () => {
        const dir = folder();
        const movie = join(dir, "movie.mp4");
        const facts = factsWith([{ kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 }]);
        const scan = spyOn(nativeScan, "runNativeScan").mockImplementation(async (input) => {
            const fresh = input.matte?.path ?? "";
            writeFileSync(fresh, "{}");
            writeFileSync(fresh.replace(/\.json$/u, ".mov"), "half");
            writeFileSync(fresh.replace(/\.json$/u, ".part.mov"), "half");
            throw new Error("stopped");
        });

        try {
            await expect(makeMatte({ ...facts, movie }, { maxLoad: 100 })).rejects.toThrow("stopped");
            expect(readdirSync(dir)).toEqual([]);
        } finally {
            scan.mockRestore();
        }
    });
});
