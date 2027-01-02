import { describe, expect, test } from "bun:test";
import { withOwnTimes } from "./word-times";

describe("words that a voice says in one breath", () => {
    test("a word without a time shares the time of the word before it, by letters", () => {
        const words = withOwnTimes([
            { word: "soli", start: 1, end: 1.3 },
            { word: "v", start: 1.3, end: 1.8 },
            { word: "moři", start: 1.8, end: 1.8 },
            { word: "pochází", start: 1.8, end: 2.4 },
        ]);
        expect(words.map(({ word }) => word)).toEqual(["soli", "v", "moři", "pochází"]);
        expect(words[1]).toMatchObject({ start: 1.3, end: expect.closeTo(1.4, 6) });
        expect(words[2]).toMatchObject({ start: expect.closeTo(1.4, 6), end: expect.closeTo(1.8, 6) });
        expect([words[0], words[3]]).toEqual([
            { word: "soli", start: 1, end: 1.3 },
            { word: "pochází", start: 1.8, end: 2.4 },
        ]);
    });

    test("a first word without a time shares the one of the next word", () => {
        const words = withOwnTimes([
            { word: "z", start: 0, end: 0 },
            { word: "hor", start: 0, end: 0.4 },
        ]);
        expect(words.map(({ start, end }) => [start, Math.round(end * 1000) / 1000])).toEqual([
            [0, 0.1],
            [0.1, 0.4],
        ]);
    });

    test("words with a time of their own stay as they are", () => {
        const words = [
            { word: "Proč", start: 0, end: 0.3 },
            { word: "je", start: 0.5, end: 0.6 },
        ];
        expect(withOwnTimes(words)).toEqual(words);
        expect(withOwnTimes([])).toEqual([]);
    });
});
