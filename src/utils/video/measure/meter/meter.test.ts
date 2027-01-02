import { describe, expect, test } from "bun:test";
import { type Channel, type Clock, type Span, timeAt } from "../channel";
import type { SaidWord, Turn } from "../detector";
import { DETECTORS } from "../detectors";
import { gatherEvidence } from "../evidence";
import type { Mark } from "../marks";
import { runDetectors } from "../run";
import type { ScienceId } from "../science";
import { leanOf, type Meter, type Tested } from "./lean";
import { type Moment, momentsOf } from "./moment";
import { METER_MEANS, meterRow } from "./say";
import { differenceOf, PUSHES, type Sign, signsOf } from "./sign";
import { type Known, testOf } from "./truth";

const UNTESTED: Tested = { moments: 0, people: 0, hitRate: null };
const YES = { answer: "yes", because: "every question was answered with yes" } as const;

const sign = (clue: ScienceId, z: number | null, zError = 0.3): Sign => ({ clue, z, zError, runs: 40, say: clue });
const lean = (signs: readonly Sign[], fair: Parameters<typeof leanOf>[0]["fair"] = YES, moments = 40): Meter =>
    leanOf({ signs, fair, moments, tested: UNTESTED });

function shown(meter: Meter) {
    if (meter.state !== "leans") {
        throw new Error(`the meter says ${meter.state}`);
    }

    return meter;
}

describe("the arithmetic of the meter", () => {
    test("half of a small difference moves it a little, and its range reaches the middle", () => {
        const meter = shown(lean([sign("pitch", 3)]));
        expect(meter.value).toBeCloseTo(57.4, 1);
        expect(meter.low).toBeCloseTo(50, 5);
        expect(meter.high).toBeCloseTo(71.6, 1);
        expect(meter.ratio).toBeCloseTo(1.35, 2);
    });

    test("the highest of 40 moments stands this high by chance in 1 video of 5, and one of two clues that agree does not", () => {
        expect(shown(lean([sign("pitch", 3)])).highestByChance).toBeCloseTo(0.185, 2);
        expect(shown(lean([sign("pitch", 3), sign("repeats", 3)])).highestByChance).toBeLessThan(0.05);
        expect(shown(lean([sign("pitch", 3)], YES, 1)).highestByChance).toBeLessThan(0.01);
    });

    test("a moment as usual is open to both sides, and its clues lean nowhere", () => {
        const meter = shown(lean([sign("pitch", 0.1, 0.8), sign("memory-gaps", -0.1, 1.1)]));
        expect(Math.abs(meter.value - 50)).toBeLessThan(2);
        expect(meter.low).toBeLessThan(45);
        expect(meter.high).toBeGreaterThan(55);
        expect(meterRow(meter).shares.map(({ leans, says, part }) => [leans, says, part])).toEqual([
            ["nothing", "as usual for this speaker", 0],
            ["nothing", "as usual for this speaker", 0],
        ]);
    });

    test("two clues that disagree cancel", () => {
        const meter = shown(lean([sign("pitch", 2.5), sign("repeats", -2, 0.5)]));
        expect(Math.abs(meter.value - 50)).toBeLessThan(1);
    });

    test("more of a clue that is rarer in lies pushes the other way", () => {
        expect(shown(lean([sign("memory-gaps", 2)])).value).toBeLessThan(50);
        expect(shown(lean([sign("memory-gaps", -2)])).value).toBeGreaterThan(50);
    });

    test("a clue without a difference has no weight and takes none from another one", () => {
        const alone = shown(lean([sign("pitch", 3)]));
        const beside = shown(lean([sign("pitch", 3), sign("pause", 3)]));
        expect(beside.value).toBe(alone.value);
        expect(beside.shares.find(({ clue }) => clue === "pause")).toMatchObject({ counts: false, leans: 0 });
        expect(beside.shares[1].because).toContain("lies and truths do not differ in it");
        expect(lean([sign("pause", 3)]).state).toBe("cannot-say");
    });

    test("no list of clues goes past what all clues together reached in research", () => {
        const all = (Object.keys(PUSHES) as ScienceId[]).map((clue) =>
            sign(clue, 3 * Math.sign(differenceOf(clue)?.value ?? 0), 0)
        );
        // One clue of d = 1.22 at 3 steps: 1.22 * 3 - 1.22 * 1.22 / 2.
        const most = 100 / (1 + Math.exp(-(1.22 * 3 - 0.7442)));
        const meter = shown(lean(all));
        expect(meter.high).toBeLessThanOrEqual(most);
        expect(meter.high).toBeGreaterThan(90);
        expect(meter.value).toBeLessThan(80);
    });

    test("one no ends it, and open questions leave a range without a point", () => {
        expect(lean([sign("pitch", 3)], { answer: "no", because: "small talk" })).toMatchObject({
            state: "cannot-say",
            because: "small talk",
        });
        const open = lean([sign("pitch", 3)], { answer: "unknown", because: "6 of 7 questions are open" });
        expect(open.state).toBe("open");
        expect(open).not.toHaveProperty("value");
        expect(meterRow(open)).toMatchObject({ value: null, low: 50, high: 72 });
    });

    test("a record that says otherwise is evidence and pushes no meter", () => {
        expect(Object.keys(PUSHES)).not.toContain("outside-evidence");
    });

    test("every clue that pushes has a difference that studies found", () => {
        for (const clue of Object.keys(PUSHES) as ScienceId[]) {
            expect(differenceOf(clue)).not.toBeNull();
        }
    });

    test("the row says the ratio first and never calls a low meter a truth", () => {
        const high = meterRow(lean([sign("pitch", 3)]));
        expect(high.title).toBe("1.3 times more expected in a lie than in a truth");
        expect(high.lines[1]).toContain("so it is no find");
        expect(high.tested).toContain("Not tested");
        expect(high.means).toBe(METER_MEANS);
        expect(meterRow(lean([sign("pitch", -3)])).title).toContain("less expected in a lie");
    });
});

describe("what is known about the meter", () => {
    const known = (truth: Known["truth"], meter: number | null, i: number): Known => ({
        sitting: `s${Math.floor(i / 4)}`,
        person: `p${Math.floor(i / 4)}`,
        truth,
        meter,
    });
    const many = (truth: Known["truth"], right: number, from: number): Known[] =>
        Array.from({ length: 40 }, (_, i) => known(truth, (truth === "lie") === i < right ? 60 : 40, from + i));

    test("no rate before there are enough, and then lies and truths count the same", () => {
        expect(testOf(many("lie", 30, 0))).toEqual({ moments: 40, people: 10, hitRate: null });
        const lies = many("lie", 30, 0);
        // Of the truths the first 10 stand under 50.
        const truths = Array.from({ length: 40 }, (_, i) => known("true", i < 10 ? 40 : 60, 40 + i));
        expect(testOf([...lies, ...truths]).hitRate?.value).toBeCloseTo((30 / 40 + 10 / 40) / 2, 6);
    });

    test("the range counts people: when each is always right or always wrong, eighty moments say as little as twenty people", () => {
        const person = (i: number) => Math.floor(i / 4);
        const oneWay = [...many("lie", 0, 0), ...many("true", 0, 40)].map((one, i) => ({
            ...one,
            meter: (one.truth === "lie") === (person(i) % 2 === 0) ? 60 : 40,
        }));
        const { people, hitRate } = testOf(oneWay);
        expect(people).toBe(20);
        expect(hitRate?.value).toBe(0.5);
        expect((hitRate?.high ?? 0) - (hitRate?.low ?? 0)).toBeGreaterThan(0.4);
    });

    test("one sitting gives four moments at most, and a meter that cannot say gives none", () => {
        const one = Array.from({ length: 9 }, () => ({ sitting: "a", person: "a", truth: "lie" as const, meter: 60 }));
        expect(testOf(one).moments).toBe(4);
        expect(testOf([{ ...one[0], meter: null }]).moments).toBe(0);
    });
});

const STEP = 0.02;
const turn = (speaker: string, fromSec: number, toSec: number): Turn => ({ speaker, fromSec, toSec });

/** A voice of 120 Hz that moves by a few Hz, and of 150 Hz inside the span. */
function voice(seconds: number, high: Span): Channel {
    const count = Math.round(seconds / STEP);
    const clock: Clock = { kind: "steps", fromSec: 0, stepSec: STEP, count, windowSec: 0.04 };
    return {
        name: "voice.pitch",
        of: "sound",
        clock,
        values: Float64Array.from({ length: count }, (_, i) => {
            const at = timeAt(clock, i);
            return (at >= high.fromSec && at < high.toSec ? 150 : 120) + 6 * Math.sin(at * 2.1);
        }),
        noise: 1,
    };
}

const spoken = (text: string, speaker: string, fromSec: number): SaidWord[] =>
    text.split(" ").map((one, i) => ({
        text: one,
        speaker,
        fromSec: fromSec + i * 0.3,
        toSec: fromSec + i * 0.3 + 0.25,
        estimated: false,
    }));

describe("the signs of a moment", () => {
    const turns = [0, 31, 61, 91, 121, 151, 181].map((fromSec) => turn("A", fromSec, fromSec + 29));
    const plain = "we went there by car and we came back in the evening with all of our friends and the dog too";
    const words = turns.flatMap(({ fromSec }) => [
        ...spoken(plain, "A", fromSec),
        ...spoken(fromSec === 31 ? "I really don't remember that" : "it was a long day out", "A", fromSec + 10),
    ]);
    const evidence = gatherEvidence({
        channels: [voice(211, { fromSec: 31, toSec: 60 })],
        words,
        turns,
    });
    const file = runDetectors(DETECTORS, evidence, ["speaker:A", "sound"]);
    const moments = momentsOf({ turns, words, exchanges: [] });
    const signs = (marks: readonly Mark[] = []) => signsOf({ evidence, file, marks }, moments[1], moments);
    const of = (clue: ScienceId, marks: readonly Mark[] = []) => signs(marks).find((one) => one.clue === clue);

    test("speech without a question is cut into moments of about 30 s", () => {
        expect(moments.slice(0, 3).map(({ id }) => id)).toEqual(["speaker:A/0.0", "speaker:A/31.0", "speaker:A/61.0"]);
        expect(momentsOf({ turns: [turn("A", 0, 90)], words: null, exchanges: [] })).toHaveLength(3);
    });

    test("an answer is a moment with its question", () => {
        const exchange = {
            id: "x",
            question: { speaker: "B", text: "Were you there?", fromSec: 0, toSec: 2 },
            answer: { speaker: "A", text: "No, I was at home.", fromSec: 2, toSec: 8 },
        };
        const found = momentsOf({ turns: [turn("B", 0, 2), turn("A", 2, 8)], words: null, exchanges: [exchange] });
        expect(found.find(({ of }) => of === "speaker:A")).toMatchObject({
            question: "Were you there?",
            fromSec: 2,
            toSec: 8,
        });
    });

    test("a question stands with its answer, and what the same person says besides is a moment", () => {
        const exchange = {
            id: "x",
            question: { speaker: "B", text: "Were you there?", fromSec: 0, toSec: 4 },
            answer: { speaker: "A", text: "No, I was at home.", fromSec: 4, toSec: 9 },
        };
        const turns = [turn("B", 0, 4), turn("A", 4, 9), turn("B", 10, 20)];
        expect(momentsOf({ turns, words: null, exchanges: [exchange] }).map(({ id }) => id)).toEqual([
            "speaker:A/4.0",
            "speaker:B/10.0",
        ]);
    });

    test("a higher voice stands over the other moments of the same speaker", () => {
        const pitch = of("pitch");
        expect(pitch?.z).toBeGreaterThan(3);
        expect(pitch?.say).toContain("150 Hz in this moment, 120 Hz in the others of this speaker");
    });

    test("a rare phrase counts by how often it is usual", () => {
        const gaps = of("memory-gaps");
        // Once against never: 2 * (sqrt(1.375) - sqrt(0.375)).
        expect(gaps?.z).toBeCloseTo(1.12, 2);
        expect(of("repeats")?.z).toBeCloseTo(0, 5);
    });

    test("a gap in memory counts when the speaker tells it, and not when it is the reply to a question", () => {
        const answer = { ...moments[1], question: "What did you do there?" };
        const gaps = (moment: Moment) =>
            signsOf({ evidence, file, marks: [] }, moment, moments).find(({ clue }) => clue === "memory-gaps");
        // Twenty words of the answer come first.
        expect(gaps(answer)?.z).toBeCloseTo(1.12, 2);
        const reply = { ...answer, fromSec: 40.5 };
        expect(gaps(reply)).toMatchObject({ z: null, say: expect.stringContaining("the reply to the question") });
        expect(gaps({ ...reply, question: null })?.z).toBeGreaterThan(1);
    });

    test("what only a model marked pushes nothing until a person agrees", () => {
        const mark = (agreed: boolean | null): Mark => ({
            id: "m1",
            property: "can-be-checked",
            passages: [{ quote: "by car", fromSec: 31.5, toSec: 32, speaker: "A" }],
            by: { kind: "model", model: "made-up" },
            agreed,
        });
        expect(of("verifiable-details")?.say).toBe("nobody marked the words");
        expect(of("verifiable-details", [mark(null)])).toMatchObject({ z: null });
        expect(of("verifiable-details", [mark(null)])?.say).toContain("no person agreed");
        expect(of("verifiable-details", [mark(true)])?.z).toBeGreaterThan(1);
    });
});
