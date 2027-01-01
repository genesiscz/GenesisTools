import { beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    projectPathFor,
    transcriptFixKey,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { splitAround } from "@genesiscz/utils/recording-editor/split-text";
import { heardListFor, listedForm } from "./heard-list";
import { looseWords } from "./loose-words";
import { alignWords, correctedWords, currentFacts, type SaidWord, saidLines } from "./said";
import { changedPairs, replaceInLines, replaceWords, vanished } from "./said-pairs";
import { learnWords } from "./streamer-memory";
import { factsWith, SOURCE, speech } from "./test-facts";

const word = (text: string, fromSec: number, toSec: number): SaidWord => ({ text, fromSec, toSec, estimated: false });
const LINE = [
    word("si", 47, 47.16),
    word("vybíráš", 47.16, 47.64),
    word("quér,", 47.64, 48.04),
    word("samozřejmě.", 48.04, 50.8),
];
const span = { fromSec: 47, toSec: 50.8 };
const told = (words: readonly SaidWord[]) => words.map(({ text, fromSec, toSec }) => [text, fromSec, toSec]);

describe("a corrected line keeps its seconds", () => {
    it("a changed word takes the second of the word that it replaces, and the others keep theirs", () => {
        expect(told(alignWords(LINE, "si vybíráš kvér, samozřejmě.", span))).toEqual([
            ["si", 47, 47.16],
            ["vybíráš", 47.16, 47.64],
            ["kvér,", 47.64, 48.04],
            ["samozřejmě.", 48.04, 50.8],
        ]);
    });

    it("an accent alone is a change that keeps the second", () => {
        const words = alignWords([word("Ani", 1, 1.3), word("ja", 1.3, 1.5), word("ne", 1.5, 2)], "Ani já ne", span);
        expect(told(words)[1]).toEqual(["já", 1.3, 1.5]);
    });

    it("another number of words is spread over the time of the replaced ones only", () => {
        const old = [word("jdu", 1, 1.4), word("na", 1.4, 1.6), word("víc", 1.6, 2), word("teď", 2, 2.5)];
        const joined = alignWords(old, "jdu navíc teď", span);
        expect(told(joined)).toEqual([
            ["jdu", 1, 1.4],
            ["navíc", 1.4, 2],
            ["teď", 2, 2.5],
        ]);
        const added = alignWords(old, "jdu na to víc teď", span);
        expect(added.map((item) => item.text)).toEqual(["jdu", "na", "to", "víc", "teď"]);
        expect(added[0]).toMatchObject({ fromSec: 1, toSec: 1.4 });
        expect(added[4]).toMatchObject({ fromSec: 2, toSec: 2.5 });
        expect(added[2].fromSec).toBeGreaterThanOrEqual(added[1].fromSec);
        expect(added[2].toSec).toBeLessThanOrEqual(added[3].toSec);
    });
});

describe("replacing a word everywhere", () => {
    it("takes whole words, keeps the capital and counts the places", () => {
        const lines = [
            { fromSec: 1, text: "Quér je quér, a quéry ne." },
            { fromSec: 2, text: "nic" },
        ];
        expect(replaceInLines(lines, "quér", "kvér")).toEqual({
            count: 2,
            lines: [{ fromSec: 1, text: "Kvér je kvér, a quéry ne." }],
        });
        expect(replaceWords("QUÉR!\nzase quér", new Map([["quér", "kvér"]]))).toBe("Kvér!\nzase kvér");
    });
});

describe("a cut through a caption block", () => {
    const block = {
        from: 1,
        to: 4,
        text: "jedna dva tři",
        words: [
            { from: 1, to: 1.8 },
            { from: 2.1, to: 2.6 },
            { from: 3, to: 3.9 },
        ],
    };

    it("ends at the cut, and the rest starts after it with its own words", () => {
        expect(splitAround(block, { from: 2, to: 2.8 })).toEqual([
            { from: 1, to: 2, text: "jedna", words: [{ from: 1, to: 1.8 }] },
            { from: 2.8, to: 4, text: "tři", words: [{ from: 3, to: 3.9 }] },
        ]);
    });

    it("leaves a block that the cut only reaches into, and drops a flash", () => {
        expect(splitAround(block, { from: 3.5, to: 6 })).toBeNull();
        expect(splitAround(block, { from: 1.1, to: 2 })).toEqual([
            {
                from: 2,
                to: 4,
                text: "dva tři",
                words: [
                    { from: 2.1, to: 2.6 },
                    { from: 3, to: 3.9 },
                ],
            },
        ]);
    });
});

describe("the words of a clip as they are now", () => {
    let movie = "";
    const facts = () => ({
        ...factsWith([
            { kind: "word", fromSec: 1, toSec: 1.4, text: "si", estimated: false },
            { kind: "word", fromSec: 1.5, toSec: 2.1, text: "quér", estimated: false },
        ]),
        movie,
    });
    const transcript = {
        segments: [
            {
                start: 1,
                end: 2,
                text: "si quér",
                words: [
                    { word: "si", start: 1, end: 1.4 },
                    { word: "quér", start: 1.4, end: 2 },
                ],
            },
        ],
    };

    beforeEach(() => {
        const dir = mkdtempSync(join(tmpdir(), "clips-said-"));
        movie = join(dir, "movie.mp4");
        writeFileSync(movie, "");
        writeFileSync(join(dir, "clip.json"), '{"streamer":"streamer-said"}');
        writeFileSync(join(dir, "movie.transcript.json"), SafeJSON.stringify(transcript, { strict: true }));
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
    });

    const fix = (text: string) =>
        writeProject(projectPathFor(movie), {
            ...wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }),
            transcript: { fixes: { [transcriptFixKey(1)]: text } },
        });

    it("are the heard ones until a correction, and then keep the heard times", () => {
        expect(currentFacts(facts(), movie)).toEqual(facts());
        fix("si kvér");
        expect(currentFacts(facts(), movie).facts).toEqual([
            { kind: "word", fromSec: 1, toSec: 1.4, text: "si", estimated: false },
            { kind: "word", fromSec: 1.5, toSec: 2.1, text: "kvér", estimated: false },
        ]);
        expect([...correctedWords(movie)]).toEqual([["quér", "kvér"]]);
    });

    it("take what was corrected for the streamer before, on a transcript written after it", () => {
        const before = new Date(Date.now() - 60_000);
        learnWords("streamer-said", [{ was: "quér", now: "kvér" }], { now: before });
        expect(saidLines(movie)?.[0].fixed).toBe(false);
        learnWords("streamer-said", [{ was: "quér", now: "kvér" }], { now: before });
        // Two corrections are enough for a word that the dictionary lacks. Its own file: only macOS ships one.
        const dictionary = join(movie, "..", "words");
        writeFileSync(dictionary, "house\n");
        const transcriptPath = join(movie, "..", "movie.transcript.json");
        expect(heardListFor("streamer-said", transcriptPath, dictionary)).toHaveLength(1);
        // Asked for with "always", it needs no dictionary, so the lines show it on every system.
        learnWords("streamer-said", [{ was: "quér", now: "kvér" }], { now: before, always: true });
        expect(saidLines(movie)?.[0]).toMatchObject({ text: "si kvér", fixed: "from his list" });

        const old = new Date(before.getTime() - 60_000);
        utimesSync(join(movie, "..", "movie.transcript.json"), old, old);
        expect(saidLines(movie)?.[0].fixed).toBe(false);
    });

    it("replaces nothing by itself where there is no dictionary to ask", () => {
        const before = new Date(Date.now() - 60_000);
        const transcriptPath = join(movie, "..", "movie.transcript.json");
        learnWords("streamer-nodict", [{ was: "quer", now: "kver" }], { now: before });
        learnWords("streamer-nodict", [{ was: "quer", now: "kver" }], { now: before });
        expect(heardListFor("streamer-nodict", transcriptPath, "/nowhere/words")).toEqual([]);
        learnWords("streamer-nodict", [{ was: "quer", now: "kver" }], { now: before, always: true });
        expect(heardListFor("streamer-nodict", transcriptPath, "/nowhere/words")).toHaveLength(1);
    });

    // The list of English words is a file of macOS.
    it.skipIf(!existsSync("/usr/share/dict/words"))(
        "never replace an English word that nobody asked to with always, and a correction back forgets",
        () => {
            const transcriptPath = join(movie, "..", "movie.transcript.json");
            const before = new Date(Date.now() - 60_000);
            learnWords("streamer-words", [{ was: "house", now: "mouse" }], { now: before });
            learnWords("streamer-words", [{ was: "house", now: "mouse" }], { now: before });
            expect(heardListFor("streamer-words", transcriptPath)).toEqual([]);
            learnWords("streamer-words", [{ was: "house", now: "mouse" }], { now: before, always: true });
            const list = heardListFor("streamer-words", transcriptPath);
            expect(listedForm(list, "House,")).toBe("Mouse,");
            learnWords("streamer-words", [{ was: "mouse", now: "house" }]);
            expect(heardListFor("streamer-words", transcriptPath)).toEqual([]);
        }
    );
});

it("lets a clip lose its pauses and fillers, and only what plays counts", () => {
    const word = (fromSec: number, toSec: number, text: string) => ({ fromSec, toSec, text });
    const words = [
        word(0, 0.4, "No"),
        word(0.4, 0.7, "jako"),
        word(0.7, 1, "Jako,"),
        word(3, 3.4, "ehm"),
        word(3.4, 4, "bridge"),
        word(8, 9, "away"),
    ];
    const plays = [
        { fromSec: 0, toSec: 5 },
        { fromSec: 7.5, toSec: 10 },
    ];
    const loose = looseWords(words, { plays, language: "cs" });
    expect(loose.pauses).toEqual([{ fromSec: 1.12, toSec: 2.88, text: "" }]);
    expect(loose.sounds.map((span) => span.text)).toEqual(["ehm"]);
    expect(loose.fillers).toEqual([{ fromSec: 0.4, toSec: 1, text: "jako Jako," }]);
    expect(looseWords(words, { plays, language: "xx", pauseSec: 5 })).toMatchObject({ pauses: [], fillers: [] });
});

describe("fillers that follow each other", () => {
    it("stay two spans when a pause or a cut stands between them", () => {
        const sounds = (words: SaidWord[], plays: Array<{ fromSec: number; toSec: number }>) =>
            looseWords(words, { plays, language: "cs" }).sounds.map(({ fromSec, toSec }) => [fromSec, toSec]);
        const whole = [{ fromSec: 0, toSec: 10 }];
        expect(sounds([word("ehm", 1, 1.4), word("ehm", 5, 5.4)], whole)).toEqual([
            [1, 1.4],
            [5, 5.4],
        ]);
        const cut = [
            { fromSec: 0, toSec: 1.5 },
            { fromSec: 1.7, toSec: 10 },
        ];
        expect(sounds([word("ehm", 1, 1.4), word("ehm", 1.8, 2.2)], cut)).toEqual([
            [1, 1.4],
            [1.8, 2.2],
        ]);
        expect(sounds([word("ehm", 1, 1.4), word("ehm", 1.6, 2)], whole)).toEqual([[1, 2]]);
    });
});

describe("which words a correction replaced", () => {
    const timed = (text: string, fromSec: number, toSec: number) => ({ text, fromSec, toSec });

    it("a word that became two, or two that became one, replace nothing elsewhere", () => {
        const split = changedPairs(
            [timed("alot", 1, 2), timed("end", 2, 3)],
            [timed("a", 1, 1.3), timed("lot", 1.3, 2), timed("end", 2, 3)]
        );
        const joined = changedPairs([timed("na", 1, 1.4), timed("víc", 1.4, 2)], [timed("navíc", 1, 2)]);
        expect([split, joined]).toEqual([[], []]);
    });

    it("a word that was corrected in two ways is not replaced anywhere", () => {
        const pair = (fromSec: number, was: string, now: string) => ({ fromSec, toSec: fromSec + 1, was, now });
        const found = vanished([pair(1, "tam", "tan"), pair(3, "tam", "sám"), pair(5, "quér", "kvér")], []);
        expect([...found]).toEqual([["quér", "kvér"]]);
    });
});

it("does not put the saved times on the words of a transcript that was written again", () => {
    const movie = join(mkdtempSync(join(tmpdir(), "clips-again-")), "movie.mp4");
    writeFileSync(movie, "");
    const words = [
        { word: "nový", start: 5, end: 5.5 },
        { word: "text", start: 5.5, end: 6 },
    ];
    const transcript = { segments: [{ start: 5, end: 6, text: "nový text", words }] };
    writeFileSync(movie.replace(".mp4", ".transcript.json"), SafeJSON.stringify(transcript, { strict: true }));
    const stale = factsWith(speech(1, "starý přepis"));
    expect(saidLines(movie, { fixes: {}, facts: stale })?.[0].words.map(({ fromSec }) => fromSec)).toEqual([5, 5.5]);
});

it("takes no pause out that is all air", () => {
    const words = [
        { fromSec: 0, toSec: 0.4, text: "a" },
        { fromSec: 0.6, toSec: 0.8, text: "b" },
    ];
    const loose = looseWords(words, { plays: [{ fromSec: 0, toSec: 1 }], language: "cs", pauseSec: 0.1 });
    expect(loose.pauses).toEqual([]);
});
