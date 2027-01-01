import { expect, test } from "bun:test";
import { heardPairs, indexSound, PRINT_RATE, soundPrint } from "../sound-print";
import { chance, testSpeech } from "../test-speech";

const speech = (seed: number, seconds: number) => testSpeech(seed, seconds, PRINT_RATE);
const mixed = (a: Float32Array, b: Float32Array, share: number) => a.map((value, at) => value + (b[at] ?? 0) * share);
/** What a small encoder leaves: coarse steps and a little noise. */
const coarse = (samples: Float32Array) => {
    const next = chance(9);
    return samples.map((value) => Math.round(value * 60) / 60 + (next() - 0.5) * 0.01);
};
const FEWEST = 14;

test("a sound is known again louder, quieter, cut, encoded and under music, and another one is not", () => {
    const voice = speech(1, 4);
    const print = soundPrint(voice);
    const pairs = (samples: Float32Array) => heardPairs(indexSound(samples), print);
    const music = speech(77, 5);
    const copies = {
        louder: voice.map((value) => Math.max(-1, Math.min(1, value * 3))),
        quieter: voice.map((value) => value * 0.05),
        cut: voice.slice(9_137, 9_137 + 2 * PRINT_RATE),
        encoded: coarse(voice),
        later: Float32Array.from([...speech(5, 1.3), ...voice]),
        music: mixed(voice, music, 0.4),
    };

    for (const [name, samples] of Object.entries(copies)) {
        expect(pairs(samples), name).toBeGreaterThan(4 * FEWEST);
    }

    for (let seed = 100; seed < 130; seed++) {
        expect(pairs(speech(seed, 4)), `voice ${seed}`).toBeLessThan(FEWEST);
    }
});

test("silence has no print, and nothing is heard in it", () => {
    const silence = new Float32Array(PRINT_RATE);
    expect(soundPrint(silence).marks.length).toBe(0);
    expect(heardPairs(indexSound(silence), soundPrint(speech(1, 1)))).toBe(0);
});
