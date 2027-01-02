import { describe, expect, test } from "bun:test";
import { snapCut } from "./cut-edges";

/** Words one after the other from `atSec`, a third of a second each; the last one ends the sentence. */
const sentence = (atSec: number, text: string) =>
    text.split(" ").map((word, i, all) => ({
        fromSec: atSec + i * 0.35,
        toSec: atSec + i * 0.35 + 0.3,
        text: i === all.length - 1 ? `${word}.` : word,
    }));

/** Quarter-second levels: speech, silence in the given stretches and a loud laugh in the others. */
const levels = (silent: Array<[number, number]>, loud: Array<[number, number]> = []) => ({
    fromSec: 0,
    stepSec: 0.25,
    db: Array.from({ length: 240 }, (_, i) => {
        const at = i * 0.25;
        const inside = ([from, to]: [number, number]) => at >= from && at < to;
        return silent.some(inside) ? -60 : loud.some(inside) ? -8 : -24;
    }),
});

const within = { fromSec: 0, toSec: 60 };

describe("a clean cut", () => {
    test("the rounding never carries an end past what may be cut", () => {
        const narrow = { fromSec: 10.04, toSec: 30.06 };
        const cut = snapCut({ fromSec: 10.04, toSec: 30.06, words: null, levels: null, within: narrow });
        expect(cut.fromSec).toBeGreaterThanOrEqual(narrow.fromSec);
        expect(cut.toSec).toBeLessThanOrEqual(narrow.toSec);
    });

    test("starts and ends at a sentence when words exist", () => {
        const words = [
            ...sentence(8, "tohle je začátek věty"),
            ...sentence(12, "a tady je druhá"),
            ...sentence(30, "tady to končí"),
            ...sentence(34, "další věta"),
        ];
        const cut = snapCut({ fromSec: 13, toSec: 30.5, words, levels: null, within });
        expect(cut).toMatchObject({ start: "sentence", end: "sentence" });
        expect(cut.fromSec).toBeGreaterThan(9.5);
        expect(cut.fromSec).toBeLessThan(12.1);
        expect(cut.toSec).toBeGreaterThanOrEqual(31);
        expect(cut.toSec).toBeLessThan(34);
    });

    test("starts and ends in a pause of the sound when there are no words", () => {
        const sound = levels([
            [9, 9.8],
            [31, 31.8],
        ]);
        const cut = snapCut({ fromSec: 11, toSec: 30, words: null, levels: sound, within });
        expect(cut).toMatchObject({ start: "pause", end: "pause" });
        expect(cut.fromSec).toBeGreaterThanOrEqual(9);
        expect(cut.fromSec).toBeLessThan(10);
        expect(cut.toSec).toBeGreaterThanOrEqual(31);
        expect(cut.toSec).toBeLessThan(32);
    });

    test("no sentence or pause inside a reaction ends the cut", () => {
        const sound = levels([[29, 29.4]], [[30.5, 36]]);
        const words = [...sentence(10, "tohle je začátek"), ...sentence(34.3, "a to je")];
        const cut = snapCut({ fromSec: 10, toSec: 31, words, levels: sound, within });
        expect(cut.toSec).toBeGreaterThanOrEqual(35.75);
    });

    test("keeps the laugh after the joke", () => {
        const sound = levels(
            [
                [30, 30.4],
                [36.5, 37.4],
            ],
            [[30.5, 36]]
        );
        const cut = snapCut({ fromSec: 10, toSec: 31, words: null, levels: sound, within });
        expect(cut.toSec).toBeGreaterThanOrEqual(36);
    });

    test("leaves the asked seconds when nothing clean is near", () => {
        expect(snapCut({ fromSec: 10, toSec: 30, words: null, levels: null, within })).toEqual({
            fromSec: 10,
            toSec: 30,
            start: "rough",
            end: "rough",
        });
    });
});

describe("a short part", () => {
    test("the start does not pass the end", () => {
        // The first sentence ends at 11.1 and the next one starts at 11.9, past that end.
        const words = [
            ...sentence(0.3, Array.from({ length: 31 }, () => "tak").join(" ")),
            ...sentence(11.9, Array.from({ length: 40 }, () => "dál").join(" ")),
        ];
        const cut = snapCut({ fromSec: 10, toSec: 11, words, levels: null, within });
        expect(cut.toSec).toBeGreaterThanOrEqual(cut.fromSec + 1);
    });
});
