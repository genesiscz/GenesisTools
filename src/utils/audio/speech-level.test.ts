import { describe, expect, test } from "bun:test";
import { loudness } from "@genesiscz/utils/music/loudness";
import { levelSpeech } from "./speech-level";
import { pcm16, samplesOfWav, wavOfPcm16 } from "./wav";

const RATE = 44_100;

/** Syllables of a tone with pauses, and one loud click, as speech has them. */
function speech(level: number, seconds: number, click = 0): Buffer {
    const samples = Float32Array.from({ length: Math.round(seconds * RATE) }, (_, at) => {
        const sec = at / RATE;
        return sec % 0.5 < 0.35 ? level * Math.sin(2 * Math.PI * 300 * sec) : 0;
    });

    if (click > 0) {
        samples[Math.round(samples.length / 2)] = click;
    }

    return wavOfPcm16(pcm16([samples]), RATE);
}

function measured(wav: Buffer): { lufs: number | null; peak: number } {
    const left = samplesOfWav(wav, RATE)!;
    return {
        lufs: loudness({ left, right: new Float32Array(left.length) }).lufs,
        peak: left.reduce((most, value) => Math.max(most, Math.abs(value)), 0),
    };
}

describe("the loudness of speech", () => {
    test("a quiet and a loud take come out alike, and no peak passes the ceiling", () => {
        for (const wav of [speech(0.02, 4), speech(0.9, 4), speech(0.05, 4, 0.6)]) {
            const { lufs, peak } = measured(levelSpeech(wav));
            expect(Math.abs(lufs! + 16)).toBeLessThan(1);
            expect(peak).toBeLessThan(0.85);
        }
    });

    test("one short word is lifted too, silence and other files stay as they are", () => {
        const word = speech(0.02, 0.3);
        expect(measured(levelSpeech(word)).peak).toBeGreaterThan(0.1);
        const silence = wavOfPcm16(Buffer.alloc(RATE * 2), RATE);
        expect(levelSpeech(silence)).toEqual(silence);
        const other = Buffer.from("ID3 is no WAV file, and it is longer than a header of one is");
        expect(levelSpeech(other)).toBe(other);
        const noRate = Buffer.alloc(46, 0xff);
        expect(levelSpeech(noRate)).toBe(noRate);
    });
});
