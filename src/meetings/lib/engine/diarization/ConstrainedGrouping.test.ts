import { describe, expect, test } from "bun:test";
import { ConstrainedGrouping } from "./ConstrainedGrouping";
import type { AnonymousTurn } from "./turns";

const rate = 16000;
const grouping = new ConstrainedGrouping();

function turn(group: string, [from, to]: [number, number]): AnonymousTurn {
    return { group, fromSample: from * rate, toSample: to * rate };
}

const pair = [turn("9", [0, 2]), turn("2", [2, 4])];
const same = () => [1, 0];

test("only the pinned segmentation frame grid may end past the physical audio", async () => {
    const { frameModelDigest, boundNativeTail } = await import("./native-protocol");
    const length = 808000;
    const raw = (end: number) => [{ start: 46.1, end, speaker: 3 }];
    // Both observed final-frame centres on the 50.5 s probe. One was followed by another group's segment.
    for (const last of [50.50409698486328, 50.52096939086914]) {
        const original = [...raw(last), { start: 45, end: 49, speaker: 4 }];
        const converted = boundNativeTail(original, length, frameModelDigest);
        expect(converted.clipped).toBe(1);
        expect(converted.bounded).toEqual([...raw(50.5), original[1]!]);
        expect(original[0]!.end).toBe(last);
        expect(() => boundNativeTail(raw(last), length, "different")).toThrow();
    }
    expect(boundNativeTail(raw(49), length, "different").clipped).toBe(0);
    for (const end of [50.501, 50.53784375, 51]) {
        expect(() => boundNativeTail(raw(end), length, frameModelDigest)).toThrow();
    }
    expect(() =>
        boundNativeTail([{ start: 50.5, end: 50.52096939086914, speaker: 2 }], length, frameModelDigest)
    ).toThrow();
});

describe("time-addressed overlap warnings before speaker grouping", () => {
    const mask = (hits: [number, number][]) => {
        const data = new Float32Array(589 * 7).fill(-20);
        for (let i = 0; i < 589; i++) {
            data[i * 7] = 0;
        }
        for (const [frame, label] of hits) {
            data[frame * 7] = -20;
            data[frame * 7 + label] = 0;
        }
        return { dims: [1, 589, 7], data };
    };

    test("keeps all three pair classes and clips a padded final frame to the recording", async () => {
        const { FrameOverlap } = await import("./FrameOverlap");
        const detector = new FrameOverlap(async (chunk) => {
            expect(chunk).toHaveLength(160000);
            return mask([
                [0, 1],
                [4, 2],
                [8, 3],
                [20, 4],
                [22, 5],
                [40, 6],
                [80, 4],
            ]);
        });
        expect(await detector.detect(new Float32Array(11200))).toEqual([
            { fromSample: 5400, toSample: 6931 },
            { fromSample: 10800, toSample: 11200 },
        ]);
    });

    test("unions staggered observations and keeps a last window on the exact sample clock", async () => {
        const { FrameOverlap } = await import("./FrameOverlap");
        const starts: number[] = [];
        const detector = new FrameOverlap(async (chunk) => {
            starts.push(chunk[0]!);
            return mask(starts.length === 1 ? [[297, 4]] : [[0, 6]]);
        });
        const samples = new Float32Array(240005);
        samples[80000] = 0.5;
        samples[80005] = 1;
        expect(await detector.detect(samples)).toEqual([{ fromSample: 80000, toSample: 81181 }]);
        expect(starts).toEqual([0, 0.5, 1]);
    });

    test("rejects a damaged graph response and distinguishes it from silence", async () => {
        const { FrameOverlap } = await import("./FrameOverlap");
        const audio = new Float32Array(160000);
        expect(await new FrameOverlap(async () => mask([])).detect(audio)).toEqual([]);
        const nan = mask([]);
        nan.data[8] = Number.NaN;
        for (const result of [
            nan,
            { ...mask([]), dims: [589, 7] },
            { ...mask([]), data: new Float32Array(10) },
            { ...mask([]), data: new Float32Array(589 * 7) },
        ]) {
            await expect(new FrameOverlap(async () => result).detect(audio)).rejects.toThrow();
        }
    });
});

describe("grouping anonymous voices on fixed native boundaries", () => {
    test("joins a repeated voice, keeps a different one and preserves unordered turns and PCM", () => {
        const samples = new Float32Array(6 * rate).fill(0.1);
        samples.fill(0.5, 4 * rate);
        const original = samples.slice();
        const turns = Object.freeze([Object.freeze(pair[1]), turn("7", [4, 6]), Object.freeze(pair[0])]);
        const vector = [0, 0];
        const embed = (audio: Float32Array) => {
            const other = audio[0] > 0.3;
            audio.fill(0);
            vector[0] = other ? 0 : 1;
            vector[1] = other ? 3 : 0;
            return vector;
        };
        const expected = [turn("2", [2, 4]), turns[1], turn("2", [0, 2])];
        expect(grouping.regroup({ samples, turns, embed })).toEqual(expected);
        expect(grouping.regroup({ samples, turns: turns.toReversed(), embed })).toEqual(expected.toReversed());
        expect(samples).toEqual(original);
    });

    test("a single overlapping sample forbids a join even with identical clean evidence", () => {
        const samples = new Float32Array(5 * rate).fill(0.1);
        samples[2 * rate] = 1;
        const turns = [
            { ...pair[1], toSample: 5 * rate },
            { ...pair[0], toSample: 2 * rate + 1 },
        ];
        let calls = 0;
        const embed = (audio: Float32Array) => {
            calls++;
            expect(audio.includes(1)).toBe(false);
            return same();
        };
        expect(grouping.regroup({ samples, turns, embed })).toEqual(turns);
        expect(calls).toBe(4);
    });

    test("uses exclusively voiced islands around an interruption and never counts a duplicate twice", () => {
        const samples = new Float32Array(5 * rate).fill(0.1);
        samples.fill(1, rate, 2 * rate);
        const turns = [turn("4", [1, 2]), turn("5", [0, 3]), turn("1", [3, 5])];
        const embed = (audio: Float32Array) => {
            expect(audio.includes(1)).toBe(false);
            return same();
        };
        expect(grouping.regroup({ samples, turns, embed })).toEqual([turns[0], turn("1", [0, 3]), turns[2]]);
        const short = turn("1", [3, 4]);
        const duplicate = [turns[0], turns[1], short, short];
        expect(grouping.regroup({ samples, turns: duplicate, embed })).toEqual(duplicate);
    });

    test("rejects a chain with incompatible endpoints and a three-way tie", () => {
        const samples = new Float32Array(6 * rate).fill(0.1);
        samples.fill(0.5, 2 * rate, 4 * rate);
        samples.fill(0.9, 4 * rate);
        const turns = [...pair, turn("3", [4, 6])];
        // Adjacent cosines are 0.8. The endpoints score only 0.28.
        const embed = (audio: Float32Array) => [4, audio[0] < 0.3 ? -3 : audio[0] > 0.7 ? 3 : 0];
        expect(grouping.regroup({ samples, turns, embed })).toEqual(turns);
        expect(grouping.regroup({ samples, turns, embed: same })).toEqual(turns);
        const overlap = [turn("9", [0, 5]), turn("2", [7, 9]), turn("3", [4, 7])];
        const longer = new Float32Array(9 * rate).fill(0.1);
        expect(grouping.regroup({ samples: longer, turns: overlap, embed: same })).toEqual(overlap);
    });

    test("a plausible runner-up vetoes a match even below the join threshold", () => {
        const samples = new Float32Array(6 * rate).fill(0.1);
        samples.fill(0.8, 4 * rate);
        const turns = [...pair, turn("3", [4, 6])];
        // The third speaker has cosine 0.625 with both halves of a perfect pair.
        const embed = (audio: Float32Array) => (audio[0] > 0.3 ? [5, Math.sqrt(39)] : same());
        expect(grouping.regroup({ samples, turns, embed })).toEqual(turns);
    });

    test("an isolated impulse cannot turn quiet audio into a second observation", () => {
        const samples = new Float32Array(4 * rate).fill(0.1);
        samples.fill(0.0001, rate, 2 * rate);
        samples[rate] = 1;
        expect(grouping.regroup({ samples, turns: pair, embed: same })).toEqual(pair);
        expect(grouping.regroup({ samples: samples.fill(0), turns: pair, embed: same })).toEqual(pair);
    });

    test("missing, invalid, inconsistent or contradictory observations veto a join", () => {
        const samples = new Float32Array(4 * rate).fill(0.1);
        samples.fill(0.5, 3 * rate);
        for (const bad of [
            undefined,
            [],
            [1],
            [1, 0, 0],
            [0, 0],
            [NaN, 1],
            [Infinity, 0],
            [0, 1],
            Array(1025).fill(1),
        ]) {
            const embed = (audio: Float32Array) => (audio[0] > 0.3 ? bad : same());
            expect(grouping.regroup({ samples, turns: pair, embed })).toEqual(pair);
        }

        const mismatch = (audio: Float32Array) => (audio[0] > 0.3 ? [1, 0, 0] : same());
        samples.fill(0.5, 2 * rate);
        expect(grouping.regroup({ samples, turns: pair, embed: mismatch })).toEqual(pair);
    });

    test("refuses bad clocks, PCM, group identifiers and excessive inputs before inference", () => {
        const samples = new Float32Array(4 * rate).fill(0.1);
        let calls = 0;
        const embed = () => {
            calls++;
            return same();
        };
        for (const bad of [
            turn("0", [-1, 1]),
            turn("0", [1, 1]),
            turn("0", [1, 5]),
            { ...pair[0], fromSample: 0.5 },
            { ...pair[0], toSample: NaN },
            turn("10001", [0, 2]),
            turn("personal", [0, 2]),
        ]) {
            expect(() => grouping.regroup({ samples, turns: [...pair, bad], embed })).toThrow();
        }

        for (const turns of [
            Array(10001).fill(pair[0]),
            Array.from({ length: 33 }, (_, i) => turn(String(i), [0, 2])),
        ]) {
            expect(() => grouping.regroup({ samples, turns, embed })).toThrow();
        }

        for (const bad of [NaN, Infinity, -1.1]) {
            samples[0] = bad;
            expect(() => grouping.regroup({ samples, turns: pair, embed })).toThrow();
        }

        expect(calls).toBe(0);
    });

    test("caps inference per group and spreads observations across long speech", () => {
        const samples = new Float32Array(40 * rate).fill(0.1);
        samples.fill(0.8, 38 * rate);
        const turns = [turn("1", [0, 20]), turn("2", [20, 40])];
        let calls = 0;
        const embed = (audio: Float32Array) => {
            calls++;
            expect(audio.length).toBeLessThanOrEqual(2 * rate);
            return audio[0] > 0.3 ? [0, 1] : same();
        };
        expect(grouping.regroup({ samples, turns, embed })).toEqual(turns);
        expect(calls).toBe(8);
    });
});
