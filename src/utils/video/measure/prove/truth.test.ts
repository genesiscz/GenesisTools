import { describe, expect, test } from "bun:test";
import { seededRandom } from "../../../stats/random";
import type { Channel, Clock } from "../channel";
import { gatherEvidence } from "../evidence";
import { doubtOf, judgeSitting, type Sitting, truthRowsOf } from "./truth";

const STEP = 0.05;
const TURN_SEC = 8;
const TURNS = 24;

/** A person who says 24 things with a pause between them; in every second one the voice is higher by so much. */
function sitting(
    person: string,
    { higherHz, random, laughs = 0 }: { higherHz: number; random: () => number; laughs?: number }
): Sitting {
    const turns = Array.from({ length: TURNS }, (_, i) => ({
        speaker: "A",
        fromSec: i * (TURN_SEC + 2),
        toSec: i * (TURN_SEC + 2) + TURN_SEC,
    }));
    const count = Math.round((TURNS * (TURN_SEC + 2)) / STEP);
    const clock: Clock = { kind: "steps", fromSec: 0, stepSec: STEP, count, windowSec: 0.06 };
    const tunes = turns.map((_, i) => 120 + 12 * (random() - 0.5) + (i % 2 === 0 ? higherHz : 0));
    const pitch = Float64Array.from({ length: count }, (_, i) => {
        const at = i * STEP;
        const turn = Math.floor(at / (TURN_SEC + 2));
        return at - turn * (TURN_SEC + 2) < TURN_SEC ? tunes[turn] + 16 * (random() - 0.5) : Number.NaN;
    });
    const channels: Channel[] = [
        { name: "voice.pitch", of: "sound", clock, values: pitch, noise: 1 },
        { name: "sound.level", of: "sound", clock, values: pitch.map(() => -20), noise: 0.1 },
        {
            name: "sound.laugh",
            of: "sound",
            clock,
            values: pitch.map((_, i) => (Math.floor((i * STEP) / (TURN_SEC + 2)) % 2 === 0 ? laughs : 0)),
            noise: 0.01,
        },
    ];
    return {
        personOf: { A: person },
        evidence: gatherEvidence({ channels, words: null, turns, cuts: [] }),
        statements: turns.map((turn, i) => ({ ...turn, truth: i % 2 === 0 ? "lie" : "true" })),
    };
}

function rowsWith(higherHz: number, laughs = 0) {
    const random = seededRandom(3);
    const people = Array.from({ length: 12 }, (_, i) => sitting(`person ${i}`, { higherHz, random, laughs }));
    return truthRowsOf(people.flatMap(judgeSitting));
}

describe("the test of the meter on statements whose truth is known", () => {
    test("finds lies that a voice gives away, and says over how many people", () => {
        const [meter, pitch] = rowsWith(12);
        expect(meter).toMatchObject({ what: "the meter", lies: 144, truths: 144, people: 12, said: 1 });
        expect(meter.right?.low).toBeGreaterThan(0.7);
        expect(meter.above?.low).toBeGreaterThan(0.8);
        expect(pitch.above?.share).toBeCloseTo(meter.above?.share ?? 0, 2);
    });

    test("stays at chance when nothing differs", () => {
        const [meter] = rowsWith(0);
        expect(meter.above?.low).toBeLessThan(0.5);
        expect(meter.above?.high).toBeGreaterThan(0.5);
    });

    test("has no value without the only clue, and shows what the recording alone gives away", () => {
        const rows = rowsWith(12);
        expect(rows.find(({ what }) => what.startsWith("the meter without"))).toMatchObject({ said: 0, right: null });
        expect(rows.find(({ what }) => what.includes("loudness"))?.above?.share).toBe(0.5);
        expect(doubtOf(rows)).toBeNull();
    });

    test("does not count when a soft laughter stands beside the lies only", () => {
        expect(doubtOf(rowsWith(4, 0.3))).toContain("the laughter around the speech");
    });

    test("refuses what the product refuses, and is no hit rate without enough lies", () => {
        const rows = rowsWith(12, 0.8);
        expect(rows[0]).toMatchObject({ lies: 0, truths: 144, said: 0.5 });
        expect(doubtOf(rows)).toContain("lies 0, truths 144, people 12");
    });

    test("leaves out a statement that is too short to be judged", () => {
        const { statements, ...rest } = sitting("one", { higherHz: 0, random: seededRandom(1) });
        const short = statements.map((one, i) => (i === 0 ? { ...one, toSec: one.fromSec + 2 } : one));
        expect(judgeSitting({ ...rest, statements: short })).toHaveLength(TURNS - 1);
    });
});
