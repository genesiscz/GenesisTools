import { expect, test } from "bun:test";
import { fadeAtEnd } from "./speech-end";
import { pcm16, wavOfPcm16 } from "./wav";

const RATE = 44_100;

/** A tone of one second whose last part is as loud as `end` says. */
function tone(end: number): Buffer {
    const samples = Float32Array.from({ length: RATE }, (_, at) => {
        const level = at > RATE * 0.9 ? end : 0.5;
        return level * Math.sin((2 * Math.PI * 300 * at) / RATE);
    });
    return wavOfPcm16(pcm16([samples]), RATE);
}

test("a take that stops inside a sound is told from one that was spoken to its end", () => {
    expect(fadeAtEnd(tone(0.5))).toBeCloseTo(0, 0);
    expect(fadeAtEnd(tone(0.05))).toBeCloseTo(20, 0);
    expect(fadeAtEnd(tone(0))).toBe(Number.POSITIVE_INFINITY);
    expect(fadeAtEnd(wavOfPcm16(Buffer.alloc(RATE), RATE))).toBeNull();
    expect(fadeAtEnd(Buffer.from("ID3 is no WAV file, and it is longer than a header of one is"))).toBeNull();
});
