import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { wholeProject } from "@genesiscz/utils/recording-editor/project";
import { transcriptPathFor } from "../paths";
import type { PartPlan } from "./parts";
import { spokenLines, writeWholeWords } from "./sound";
import type { BuiltPart } from "./types";

const line = (start: number, end: number, text = "said") => ({ start, end, text });
const whole = (toSec: number) => [{ fromSec: 0, toSec, speed: 1 }];

describe("the words of the whole movie", () => {
    let dir: string;

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "compilation-sound-"));
    });
    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("the words of each clip stand where it plays, and nothing is said between them", () => {
        const said = spokenLines([
            { fromSec: 0, plays: whole(10), lines: [line(1, 3)] },
            { fromSec: 10, plays: [{ fromSec: 4, toSec: 12, speed: 2 }], lines: [line(6, 8), line(20, 22)] },
        ]);
        expect(said.map(({ start, end }) => [start, end])).toEqual([
            [1, 3],
            [11, 12],
        ]);
    });

    test("a cut inside a clip moves the words behind it, and a word outside the cut goes", () => {
        const words = [
            { start: 1, end: 2, word: "one" },
            { start: 7, end: 8, word: "two" },
        ];
        const [first, second] = spokenLines([
            {
                fromSec: 5,
                plays: [
                    { fromSec: 0, toSec: 3, speed: 1 },
                    { fromSec: 6, toSec: 9, speed: 1 },
                ],
                lines: [
                    { ...line(1, 2), words: [words[0]] },
                    { ...line(7, 8), words: [words[1]] },
                ],
            },
        ]);
        expect([first.start, second.start, second.words?.[0]?.start]).toEqual([6, 9, 9]);
    });

    test("a clip without words keeps the music low under all of it", () => {
        const part = { entry: "e9", fromSec: 2, toSec: 6, plays: whole(4) } as BuiltPart;
        const plan = {
            entry: { id: "e9" },
            edit: wholeProject({ video: join(dir, "mute.mp4"), durationUs: 4e6, width: 640, height: 360 }),
        } as PartPlan;
        const movie = join(dir, "other.mp4");
        writeWholeWords(movie, [part], [plan]);
        const saved = SafeJSON.parse(readFileSync(transcriptPathFor(movie), "utf8")) as { segments: unknown[] };
        expect(saved.segments).toEqual([line(2, 6, "\u2063")]);
    });

    test("it writes them beside the movie, and leaves an unchanged file alone", () => {
        const clip = join(dir, "clip.mp4");
        writeFileSync(transcriptPathFor(clip), SafeJSON.stringify({ segments: [line(1, 2, "hello")] }));
        const movie = join(dir, "draft.mp4");
        const part = { entry: "e2", fromSec: 4, toSec: 8, plays: whole(4) } as BuiltPart;
        const plan = {
            entry: { id: "e2" },
            edit: wholeProject({ video: clip, durationUs: 4e6, width: 640, height: 360 }),
        } as PartPlan;
        writeWholeWords(movie, [part], [plan]);
        const path = transcriptPathFor(movie);
        expect(SafeJSON.parse(readFileSync(path, "utf8"))).toEqual({ segments: [line(5, 6, "hello")] });
        const at = statSync(path).mtimeMs;
        writeWholeWords(movie, [part], [plan]);
        expect(statSync(path).mtimeMs).toBe(at);
    });
});

test("a line that a cut took words from says only the words that play", () => {
    const words = [
        { start: 1, end: 2, word: "one" },
        { start: 4, end: 5, word: "two" },
    ];
    const plays = [{ fromSec: 0, toSec: 3, speed: 1 }];
    const [timed, untimed] = spokenLines([
        { fromSec: 0, plays, lines: [{ start: 1, end: 5, text: "one two", words }, line(2, 6, "three four")] },
    ]);
    expect([timed.text, untimed.text]).toEqual(["one", "\u2063"]);
});
