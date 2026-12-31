import { describe, expect, it } from "bun:test";
import { type Manner, plainWords, readCues, type SpokenPiece } from "./read";

const speech = (text: string, more: Partial<SpokenPiece> = {}): SpokenPiece => ({
    is: "speech",
    text,
    manner: {},
    tight: null,
    stressed: [],
    ...more,
});

describe("the cues in a text", () => {
    it("leaves a text without cues as it is", () => {
        for (const text of [
            "Build finished.",
            "[INFO] 3 of 5 done [1]",
            "2 * 3 * 4 is 24",
            "**bold** and *.ts, *.tsx",
            "a[0]",
        ]) {
            expect(readCues(text)).toEqual({ isPlain: true, pieces: [speech(text)], cues: [], strange: [] });
            expect(plainWords(text)).toBe(text);
        }
    });

    it("reads a pause with and without its length", () => {
        const lengths = (text: string) =>
            readCues(text).pieces.flatMap((piece) => (piece.is === "pause" ? [piece.seconds] : []));
        expect(lengths("[pause] [pause 1.5s] [pause 0,3s] [pause 700ms] [pause 2] [short pause] [long pause]")).toEqual(
            [0.5, 1.5, 0.3, 0.7, 2, 0.25, 1]
        );
        expect(lengths("[pause 90s]")).toEqual([10]);
    });

    it("splits a text at a pause and keeps the signs with the words before it", () => {
        expect(readCues("Wait, [pause 1s] here it is.").pieces).toEqual([
            speech("Wait,"),
            { is: "pause", seconds: 1 },
            speech("here it is."),
        ]);
        expect(plainWords("Wait [pause], here it is.")).toBe("Wait, here it is.");
    });

    it("holds a cue until another one of its kind, and [normal] ends all of them", () => {
        const { pieces, cues } = readCues("[slow, sad] One. [very happy] Two. [/slow] Three. [normal] Four.");
        const pace: Manner["pace"] = { cue: "slow", strength: "plain" };
        expect(pieces).toEqual([
            speech("One.", { manner: { pace, mood: { cue: "sad", strength: "plain" } } }),
            speech("Two.", { manner: { pace, mood: { cue: "happy", strength: "very" } } }),
            speech("Three.", { manner: { mood: { cue: "happy", strength: "very" } } }),
            speech("Four."),
        ]);
        expect(cues).toEqual(["slow", "sad", "happy"]);
    });

    it("knows the words of other systems", () => {
        expect(readCues("[whispers] Psst. [Excited] Yes! [laughs]").cues).toEqual(["whisper", "excited", "laugh"]);
    });

    it("finds the stressed words at their places without the stars", () => {
        const [piece] = readCues("  I *never* said *that one*.").pieces;
        expect(piece).toEqual(
            speech("I never said that one.", {
                stressed: [
                    { from: 2, to: 7 },
                    { from: 13, to: 21 },
                ],
            })
        );
    });

    it("cuts long silences of what follows", () => {
        const tight = readCues("One. [tight] Two. [tight 0.1s] Three. [/tight] Four.").pieces;
        expect(tight.map((piece) => piece.is === "speech" && piece.tight)).toEqual([null, 0.25, 0.1, null]);
    });

    it("names what looks like a cue and is none, and keeps it as text", () => {
        const { pieces, strange } = readCues("[sarcastic] Sure. [sad, sarcastic] Really.");
        expect(strange).toEqual(["[sarcastic]", "[sad, sarcastic]"]);
        expect(pieces).toEqual([speech("[sarcastic] Sure. [sad, sarcastic] Really.")]);
    });

    it("gives captions no cue, also when it is only an end", () => {
        expect(plainWords("[whisper] Nobody *knows* it. [normal]")).toBe("Nobody knows it.");
        expect(plainWords("All is well. [normal]")).toBe("All is well.");
    });
});
