import { describe, expect, it } from "bun:test";
import { joinSpeech, roomOf, shortenPauses, silencesOf, withoutEdges } from "./pauses";

const RATE = 16_000;
/** A tone for each positive length and silence for each negative one, in seconds. */
function sound(...parts: number[]): Float32Array {
    const samples = parts.flatMap((seconds) =>
        Array.from({ length: Math.round(Math.abs(seconds) * RATE) }, (_, at) =>
            seconds > 0 ? 0.5 * Math.sin((2 * Math.PI * 220 * at) / RATE) : 0
        )
    );
    return Float32Array.from(samples);
}
const silent = (samples: Float32Array) =>
    silencesOf(samples, RATE).map(({ fromSec, toSec }) => Number((toSec - fromSec).toFixed(2)));

describe("the silences of speech", () => {
    it("finds each one", () => {
        expect(silent(sound(-0.2, 1, -0.6, 1, -0.1))).toEqual([0.2, 0.6, 0.1]);
        expect(silent(sound(-1))).toEqual([]);
        // One short word in a long silence.
        expect(silent(sound(-5, 0.1, -5))).toEqual([5, 5]);
        expect(withoutEdges(sound(-5, 0.1, -5), RATE).length / RATE).toBeCloseTo(0.16, 2);
        expect(silent(shortenPauses(sound(-9, 0.1, -2, 0.1, -9), RATE, 0.3))).toEqual([9, 0.3, 9]);
    });

    it("makes only the long ones shorter and leaves the edges", () => {
        const short = shortenPauses(sound(-0.4, 1, -0.8, 1, -0.2, 1, -0.4), RATE, 0.3);
        expect(silent(short)).toEqual([0.4, 0.3, 0.2, 0.4]);
        expect(short.length / RATE).toBeCloseTo(4.3, 2);
    });

    it("takes the silence away at both ends but for a breath", () => {
        expect(withoutEdges(sound(-0.5, 1, -0.7), RATE).length / RATE).toBeCloseTo(1.06, 2);
    });

    it("puts takes together with the silence that was asked", () => {
        const joined = joinSpeech(
            [
                { samples: sound(1), beforeSec: 0 },
                { samples: sound(1), beforeSec: 1.5 },
            ],
            RATE,
            { afterSec: 0.5 }
        );
        expect(silent(joined)).toEqual([1.5, 0.5]);
        expect(joined.length / RATE).toBeCloseTo(4, 2);
    });

    it("lays the sound of the room under each silence", () => {
        const hum = Float32Array.from({ length: 3 * RATE }, (_, at) => 0.001 * Math.sin(at / 9));
        const take = sound(1, -0.5, 1).map((value, at) => value + (hum[at] ?? 0));
        const room = roomOf(take, RATE);
        const takes = [
            { samples: take, beforeSec: 0 },
            { samples: take, beforeSec: 2 },
        ];
        const middle = joinSpeech(takes, RATE, { room }).slice(3 * RATE, 4 * RATE);
        const level = Math.sqrt(middle.reduce((sum, value) => sum + value * value, 0) / middle.length);
        expect(level).toBeCloseTo(0.0007, 4);
        expect(roomOf(sound(1), RATE)).toBeNull();
    });

    it("jumps nowhere, so no click is heard", () => {
        const joined = shortenPauses(sound(1, -0.8, 1), RATE, 0.2);
        const step = joined.reduce((most, value, at) => Math.max(most, Math.abs(value - (joined[at - 1] ?? value))), 0);
        expect(step).toBeLessThan(0.06);
    });
});
