import { expect, test } from "bun:test";
import { hearWords, type RoughWord, speechShape, WORD_TIMES_RATE } from "./word-times";

const RATE = WORD_TIMES_RATE;
/** The same noise in each run. */
function dice(seed = 5): () => number {
    let state = seed;
    return () => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        return state / 1_073_741_824 - 1;
    };
}

/** A voice of a kind: a vowel is a stack of low tones, an "s" is a hiss, a "k" is silence with a click at its end. */
function said(word: string, noise: () => number): Float32Array {
    const parts = Array.from(word).map((letter) => {
        const vowel = "aeiouáéíóú".includes(letter);
        const hiss = "sšcčzžř".includes(letter);
        const stop = "ptkbdg".includes(letter);
        const length = Math.round(RATE * (vowel ? 0.11 : hiss ? 0.1 : 0.07));
        let before = 0;
        return Float32Array.from({ length }, (_, at) => {
            const soft = Math.min(1, at / 160, (length - at) / 160);
            const sec = at / RATE;

            if (vowel) {
                return (
                    soft * 0.2 * [150, 450, 750, 1400].reduce((sum, hz) => sum + Math.sin(2 * Math.PI * hz * sec), 0)
                );
            }

            const now = noise();
            const high = now - before;
            before = now;
            return hiss
                ? soft * 0.12 * high
                : stop
                  ? at > length - 200
                      ? 0.15 * now
                      : 0
                  : soft * 0.09 * Math.sin(2 * Math.PI * 220 * sec);
        });
    });
    const all = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
    parts.reduce((at, part) => {
        all.set(part, at);
        return at + part.length;
    }, 0);
    return all;
}

/** Words with pauses between them over a steady hum, and where each one begins. */
function speech(words: ReadonlyArray<[text: string, pauseSec: number]>, hum: number) {
    const noise = dice();
    const pieces: Float32Array[] = [new Float32Array(RATE * 0.3)];
    const starts: number[] = [];

    for (const [text, pause] of words) {
        starts.push(pieces.reduce((sum, piece) => sum + piece.length, 0) / RATE);
        pieces.push(said(text, noise), new Float32Array(Math.round(RATE * pause)));
    }

    const samples = new Float32Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
    pieces.reduce((at, piece) => {
        samples.set(piece, at);
        return at + piece.length;
    }, 0);
    return { samples: samples.map((value) => value + hum * noise()), starts };
}

const WORDS: ReadonlyArray<[string, number]> = [
    ["sama", 0.02],
    ["maso", 0.6],
    ["kosa", 0.02],
    ["nese", 0.02],
    ["písek", 0.4],
    ["zima", 0.1],
];

for (const { name, hum } of [
    { name: "a quiet room", hum: 0.0005 },
    { name: "a game behind the voice", hum: 0.02 },
]) {
    test(`words whose times were spread over the line are found in the sound: ${name}`, () => {
        const { samples, starts } = speech(WORDS, hum);
        const total = samples.length / RATE;
        const rough: RoughWord[] = WORDS.map(([text], index) => ({
            text,
            fromSec: (total * index) / WORDS.length,
            toSec: (total * (index + 1)) / WORDS.length,
            estimated: true,
        }));
        const heard = hearWords(speechShape(samples), rough, 0);
        const off = starts.map((start, index) => Math.abs((heard?.[index].fromSec ?? 0) - start));
        // The word "k…" is heard when its stop opens, which is up to a letter after its first sample.
        expect(Math.max(...off)).toBeLessThanOrEqual(0.08);
        expect(Math.max(...starts.map((start, index) => Math.abs(rough[index].fromSec - start)))).toBeGreaterThan(0.2);
    });
}

test("an abbreviation is heard as its letters are said, so the word after it stays in its place", () => {
    const { samples, starts } = speech(
        [
            ["sama", 0.02],
            ["káesá", 0.02],
            ["maso", 0.4],
        ],
        0.001
    );
    const rough = ["sama", "KSA", "maso"].map((text, index) => ({
        text,
        fromSec: starts[index] + 0.12,
        toSec: starts[index] + 0.4,
        estimated: false,
    }));
    const heard = hearWords(speechShape(samples), rough, 0);
    const off = starts.map((start, index) => Math.abs((heard?.[index].fromSec ?? 0) - start));
    expect(Math.max(...off)).toBeLessThanOrEqual(0.08);
});
test("a silence of more than eleven minutes keeps the words on both sides of it in their places", () => {
    // Given as band strengths: eleven minutes of real samples would only make the test slow. A step is 10 ms.
    const steps = 67_000;
    const band = () => {
        const values = new Float32Array(steps);
        values.fill(40, 20, 40);
        values.fill(40, 66_600, 66_620);
        return values;
    };
    const rough = [0.2, 666].map((fromSec) => ({ text: "a.", fromSec, toSec: fromSec + 0.2, estimated: false }));

    const heard = hearWords({ low: band(), mid: band(), high: new Float32Array(steps) }, rough, 0);

    expect(heard?.[0].toSec).toBeLessThan(1);
    expect(heard?.[1].fromSec).toBeCloseTo(666, 0);
});

test("times are on the clock of the words, and too little sound gives no answer", () => {
    const { samples, starts } = speech(WORDS.slice(0, 2), 0.001);
    const rough = starts.map((start, index) => ({
        text: WORDS[index][0],
        fromSec: 40 + start + 0.15,
        toSec: 40 + start + 0.5,
        estimated: false,
    }));
    const heard = hearWords(speechShape(samples), rough, 40);
    expect(heard?.[0].fromSec).toBeCloseTo(40 + starts[0], 1);
    expect(hearWords(speechShape(samples.subarray(0, 400)), rough, 40)).toBeNull();
});
