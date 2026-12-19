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

describe("speaker continuity across recording-clock windows", () => {
    const audio = new Float32Array(60 * rate);
    const run = async (left: AnonymousTurn[], right: AnonymousTurn[]) => {
        const { WindowedTurns } = await import("./WindowedTurns");
        let i = 0;
        const output = new WindowedTurns().detect(audio, 0, () => {
            i++;
            return i === 1 ? left : right;
        });
        expect(i).toBe(2);
        return output;
    };
    test("renumbered voices stay continuous and the overlap remains two voices", async () => {
        // View offsets are -10 s and +20 s. The two speakers overlap for four seconds at the cut.
        const result = await run([turn("7", [25, 45]), turn("5", [38, 50])], [turn("5", [0, 15]), turn("7", [8, 28])]);
        expect(result).toHaveLength(2);
        expect(result.map((t) => [t.fromSample / rate, t.toSample / rate])).toEqual([
            [15, 35],
            [28, 48],
        ]);
        expect(result[0]!.group).not.toBe(result[1]!.group);
    });

    test("a reused id, weak support, a tie and simultaneous-only support cannot join voices", async () => {
        const reused = await run([turn("1", [11, 23])], [turn("1", [22, 24])]);
        const weak = await run([turn("1", [29, 30.25])], [turn("1", [0, 14])]);
        const tie = await run([turn("1", [30, 40]), turn("2", [40, 50])], [turn("1", [0, 20])]);
        const concurrent = await run([turn("3", [30, 50]), turn("4", [30, 50])], [turn("3", [0, 20])]);
        for (const result of [reused, weak, tie, concurrent]) {
            expect(new Set(result.map((t) => t.group)).size).toBe(result.length);
            expect(result.length).toBeGreaterThan(1);
        }
    });
    test("a split in the second view cannot become a many-to-one merge and duplicates count once", async () => {
        const result = await run([turn("4", [30, 50])], [turn("2", [0, 12]), turn("3", [12, 20]), turn("3", [12, 20])]);
        expect(result.map((t) => [t.fromSample / rate, t.toSample / rate])).toEqual([
            [20, 32],
            [32, 40],
        ]);
        expect(result[0]!.group).not.toBe(result[1]!.group);
    });

    test("physical phase survives padding, never emits synthetic margins and never mutates the source", async () => {
        const { WindowedTurns } = await import("./WindowedTurns");
        const detector = new WindowedTurns();
        const signal = new Float32Array(2 * rate);
        signal[0] = 0.5;
        signal[signal.length - 1] = 1;
        const offsets: number[] = [];
        const result = detector.detect(signal, 29 * rate, (part) => {
            expect(part.length).toBe(50 * rate);
            offsets.push(part.indexOf(0.5));
            part.fill(0);
            return [turn("1", [0, 50])];
        });
        expect(offsets).toEqual([39 * rate, 9 * rate]);
        expect(signal[0]).toBe(0.5);
        expect(result).toEqual([turn("0", [0, 2])]);
        const shifted = new Float32Array(3 * rate);
        shifted.set(signal, rate / 2);
        const again: number[] = [];
        detector.detect(shifted, 28.5 * rate, (part) => {
            again.push(part.indexOf(0.5));
            return [];
        });
        expect(again).toEqual(offsets);
    });

    test("bad clocks, out-of-bounds intervals and a broken second window fail the entire route", async () => {
        const { WindowedTurns } = await import("./WindowedTurns");
        const detector = new WindowedTurns();
        expect(() => detector.detect(audio, -1, () => [])).toThrow();
        expect(() => detector.detect(audio, 0, () => [turn("0", [0, 51])])).toThrow();
        let calls = 0;
        expect(() =>
            detector.detect(audio, 0, () => {
                if (calls++ === 1) {
                    throw new Error("model failed");
                }
                return [turn("0", [1, 40])];
            })
        ).toThrow("model failed");
    });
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

test("one recording can link a recurring voice across a gap without forcing an ambiguous or simultaneous speaker", async () => {
    const { RecordingAssignment } = await import("./RecordingAssignment");
    const { VerifiedPcm } = await import("../signal/VerifiedPcm");
    const batch = (offset: number, group: string, vector: number[], overlap = false) => {
        const fromSample = offset * rate;
        const pcm = VerifiedPcm.create(new Float32Array(2 * rate).fill(0.1), {
            fromSample,
            clockMapId: "base",
            pieceId: "session",
            decodeOrigin: String(offset),
            channel: 0,
            track: "source-mic",
            sampleRate: rate,
            sourceRevision: "a".repeat(64),
        });
        const speaker = { fromSample, toSample: fromSample + 2 * rate, group };
        return {
            pcm,
            turns: overlap ? [speaker, { ...speaker, group: "7" }] : [speaker],
            support: "eligible" as const,
            maskDigest: "d".repeat(64),
            vector,
        };
    };
    const a = batch(0, "1", [1, 0]);
    const b = batch(8, "1", [0, 1]);
    const c = batch(30, "3", [1, 0]);
    const d = batch(42, "3", [1, 0], true);
    const make = (rows: (typeof a)[]) => {
        let calls = 0;
        using pass = new RecordingAssignment("c".repeat(64));
        for (const { vector, ...row } of rows) {
            pass.add({
                ...row,
                embed: () => {
                    calls++;
                    return vector;
                },
            });
        }
        const first = pass.assign();
        expect(pass.assign()).toEqual(first);
        expect(calls).toBe(6);
        return first;
    };
    const linked = make([a, b, c, d]);
    expect(linked).toEqual(make([d, c, a, b]));
    expect(linked.turns.map((t) => t.group)).toEqual(["0", "1", "0", "2", "3"]);
    expect(linked.unmatched).toBe(3);
    expect(linked.evidence).toMatchObject({ usable: 3, short: 2 });
    const bridge = batch(20, "2", [Math.SQRT1_2, Math.SQRT1_2]);
    expect(make([a, b, bridge]).unmatched).toBe(3);
    using pass = new RecordingAssignment("c".repeat(64));
    pass.add({ ...a, embed: same });
    expect(() => pass.add({ ...a, embed: same })).toThrow();
    const wrong = VerifiedPcm.create(c.pcm.copySamples(), { ...c.pcm.address, channel: 1 });
    expect(() => pass.add({ ...c, pcm: wrong, embed: same })).toThrow();
    pass.add({
        ...c,
        support: "mixed",
        embed: () => {
            throw new Error("forbidden");
        },
    });
    expect(pass.assign().unmatched).toBe(2);
    expect(pass.assign().evidence).toMatchObject({ usable: 1, excluded: 1 });
    pass[Symbol.dispose]();
    expect(() => pass.assign()).toThrow();
});

describe("one speaker analysis for the entire track", () => {
    test("disjoint returns can share a group but simultaneous lookalikes and ambiguous rivals cannot", async () => {
        const { RecurringVoices } = await import("./RecurringVoices");
        const voices = new RecurringVoices();
        voices.add("a", [1, 0], 48000);
        voices.add("b", [0, 1], 40000);
        voices.add("c", [1, 0.01], 32000);
        voices.add("d", [1, 0], 30000);
        voices.separate(["c", "d"]);
        voices.add("e", [1, 1], 20000);
        const groups = voices.assign();
        const key = (group: string) => groups.get(group) ?? group;
        expect(key("a")).toBe(key("c"));
        expect(key("b")).not.toBe(key("a"));
        expect(key("d")).not.toBe(key("c"));
        expect(key("e")).toBe("e");
        expect(() => voices.add("f", [1, 0], 32000)).toThrow();
        expect(() => new RecurringVoices().add("a", [NaN, 0], 32000)).toThrow();
    });

    test("cores own each physical sample once and only exclusive speech reaches the encoder", async () => {
        const { RecordingTurns } = await import("./RecordingTurns");
        const { scoreExcerpts } = await import("../../../../../scripts/benchmarks/meetings/turn-reference");
        const samples = Float32Array.from({ length: 15 * rate }, (_, i) =>
            i >= 5 * rate && i < 10 * rate ? 0.25 : 0.5
        );
        let windows = 0;
        const inputs: number[] = [];
        const detector = new RecordingTurns(
            async (window) => {
                expect(window).toHaveLength(10 * rate);
                const first = (windows++ * 5 - 2.5) * rate;
                const data = new Float32Array(589 * 7).fill(-100);
                for (let f = 0; f < 589; f++) {
                    const at = first + f * 270 + 495;
                    const state =
                        at < 0 || at >= samples.length
                            ? 0
                            : at >= 7 * rate && at < 8 * rate
                              ? 4
                              : at < 5 * rate || at >= 10 * rate
                                ? 1
                                : 2;
                    data[7 * f + state] = 0;
                }
                return { dims: [1, 589, 7], data };
            },
            (audio) => {
                inputs.push(audio.length);
                return audio[Math.floor(audio.length / 2)]! > 0.3 ? [1, 0] : [0, 1];
            }
        );
        const result = await detector.detect(samples);
        expect(windows).toBe(3);
        expect(inputs).toHaveLength(3);
        expect(inputs.reduce((a, b) => a + b, 0)).toBeLessThan(14.1 * rate);
        const score = scoreExcerpts({
            rate,
            turns: result.turns,
            references: [
                { ...turn("1", [1, 4]), speaker: "one" },
                { ...turn("2", [5.2, 6.8]), speaker: "two" },
                { ...turn("3", [7.2, 7.8]), speaker: null, interaction: "overlap" },
                { ...turn("4", [11, 14]), speaker: "one" },
            ],
        });
        expect(score).toMatchObject({
            same: 1,
            different: 2,
            splits: 0,
            joins: 0,
            unresolved: 0,
            overlaps: 1,
            missedOverlaps: 0,
        });
        expect(result.turns.every((t) => t.fromSample >= 0 && t.toSample <= samples.length)).toBe(true);
        expect(result.warnings.length).toBeGreaterThan(0);
    });

    test("a broken model cannot report a silent meeting", async () => {
        const { RecordingTurns } = await import("./RecordingTurns");
        const detector = new RecordingTurns(async () => ({ dims: [1, 589, 7], data: new Float32Array(589 * 7) }), same);
        await expect(detector.detect(new Float32Array(10000))).rejects.toThrow("normalized");
    });
});

describe("all voices of one recording grouped at once", () => {
    // A voice is one axis of six, with a small repeatable lean so that no two vectors are equal.
    const voiceOf = (axis: number, salt: number, lean = 0.2) => {
        const vector = Array<number>(6).fill(0);
        vector[axis] = 1;
        vector[(axis + 1 + (salt % 5)) % 6]! += lean * (0.5 + (salt % 3) / 4);
        return vector;
    };
    const long = 3 * rate;
    const fill = async (bounds: { maxVoices?: number }, counts: readonly number[]) => {
        const { GlobalVoices } = await import("./GlobalVoices");
        const voices = new GlobalVoices(bounds);
        const groups: string[][] = counts.map(() => []);
        let id = 0;
        for (let turn = 0; turn < Math.max(...counts); turn++) {
            for (const [axis, count] of counts.entries()) {
                if (turn < count) {
                    const group = String(id++);
                    voices.add(group, voiceOf(axis, turn), long);
                    voices.separate([group]);
                    groups[axis]!.push(group);
                }
            }
        }
        return { voices, groups };
    };
    const finalOf = (aliases: Map<string, string>, groups: readonly string[]) => [
        ...new Set(groups.map((group) => aliases.get(group) ?? group)),
    ];

    test("the roster bound caps the voices and never forces a count", async () => {
        for (const [bounds, expected] of [
            [{}, 3],
            [{ maxVoices: 6 }, 3],
            [{ maxVoices: 2 }, 2],
            [{ maxVoices: 1 }, 1],
        ] as const) {
            const { voices, groups } = await fill(bounds, [16, 16, 16]);
            const aliases = voices.assign();
            const final = groups.map((members) => finalOf(aliases, members));
            expect(final.every((ids) => ids.length === 1)).toBe(true);
            expect(new Set(final.flat()).size).toBe(expected);
            expect(() => voices.assign()).toThrow();
        }
        const { GlobalVoices } = await import("./GlobalVoices");
        const brief = new GlobalVoices();
        for (const [group, axis] of [
            ["a", 0],
            ["b", 1],
            ["c", 0],
        ] as const) {
            brief.add(group, voiceOf(axis, 1), 0.5 * rate);
            brief.separate([group]);
        }
        expect([...brief.assign()]).toEqual([["c", "a"]]);
        // No vector at all: one voice for the channel, not one per window.
        const silent = new GlobalVoices();
        for (const window of [["a"], ["b", "c"], ["d"]]) {
            silent.separate(window);
        }
        expect([...silent.assign()]).toEqual([
            ["b", "a"],
            ["c", "a"],
            ["d", "a"],
        ]);
        expect([...new GlobalVoices().assign()]).toEqual([]);
        expect(() => new GlobalVoices({ maxVoices: 0 })).toThrow();
        expect(() => new GlobalVoices().add("a", [0, 0], long)).toThrow();
    });

    test("a cluster of four vectors or fewer joins the nearest large voice and a cluster of five stays", async () => {
        const { GlobalVoices } = await import("./GlobalVoices");
        // The odd voice leans towards voice 0, yet stays under the cosine that would link it there.
        const odd = (salt: number) => [0.3, 0, 0, 0, 1, 0.02 * salt];
        for (const [size, expected] of [
            [4, 2],
            [5, 3],
        ] as const) {
            const voices = new GlobalVoices();
            for (let turn = 0; turn < 10; turn++) {
                voices.add(`a${turn}`, voiceOf(0, turn), long);
                voices.add(`b${turn}`, voiceOf(1, turn), long);
            }
            for (let turn = 0; turn < size; turn++) {
                voices.add(`c${turn}`, odd(turn), long);
            }
            const aliases = voices.assign();
            const key = (group: string) => aliases.get(group) ?? group;
            expect(new Set([...Array(10).keys()].flatMap((turn) => [key(`a${turn}`), key(`b${turn}`)])).size).toBe(2);
            expect(new Set(["a0", "b0", "c0"].map(key)).size).toBe(expected);
            expect(key("c0")).toBe(size === 4 ? key("a0") : key("c1"));
        }
    });

    test("the second pass places short and silent groups and keeps two voices of one window apart", async () => {
        const { GlobalVoices } = await import("./GlobalVoices");
        const voices = new GlobalVoices();
        for (let turn = 0; turn < 6; turn++) {
            voices.add(`a${turn}`, voiceOf(0, turn), long);
            voices.separate([`a${turn}`]);
        }
        for (let turn = 0; turn < 6; turn++) {
            voices.add(`b${turn}`, voiceOf(1, turn), long);
            voices.separate([`b${turn}`]);
        }
        // Too short to shape a cluster: an odd direction that is nearer to voice 1.
        voices.add("short", [0.2, 0.6, 0, 1, 0, 0], 0.5 * rate);
        voices.separate(["short"]);
        // No vector at all, heard next to a window of voice 1 and never in a window of voice 0.
        voices.separate(["quiet"]);
        // Both sound like voice 0 in one window: the longer one keeps it, the other takes the next voice.
        voices.add("main", voiceOf(0, 1), long);
        voices.add("echo", voiceOf(0, 2), rate);
        voices.separate(["main", "echo"]);
        const aliases = voices.assign();
        const key = (group: string) => aliases.get(group) ?? group;
        expect(key("a0")).not.toBe(key("b0"));
        expect(key("short")).toBe(key("b0"));
        expect(key("quiet")).toBe(key("b0"));
        expect(key("main")).toBe(key("a0"));
        expect(key("echo")).toBe(key("b0"));
        expect(new Set([...aliases.values(), key("a0"), key("b0")]).size).toBe(2);
    });

    test("without chains a voice that crosses windows returns as one turn, and the seats give the bound", async () => {
        const { RecordingTurns } = await import("./RecordingTurns");
        const { GlobalVoices, globalLocalVoices } = await import("./GlobalVoices");
        const { voiceBounds } = await import("../input/RecordingInputs");
        const samples = new Float32Array(15 * rate).fill(0.5);
        let windows = 0;
        const infer = async () => {
            const first = (windows++ * 5 - 2.5) * rate;
            const data = new Float32Array(589 * 7).fill(-100);
            for (let f = 0; f < 589; f++) {
                const at = first + f * 270 + 495;
                data[7 * f + (at < 0 || at >= samples.length ? 0 : 1)] = 0;
            }
            return { dims: [1, 589, 7], data };
        };
        const detector = new RecordingTurns(
            infer,
            () => [1, 0],
            () => new GlobalVoices(),
            globalLocalVoices
        );
        const { turns, calls } = await detector.detect(samples);
        expect(calls).toBe(3);
        expect(turns).toHaveLength(1);
        expect(turns[0]!.toSample - turns[0]!.fromSample).toBeGreaterThan(14.9 * rate);
        // The encoder gives no vector at all: still one voice, not one per 5 s window.
        windows = 0;
        const unheard = await new RecordingTurns(
            infer,
            () => undefined,
            () => new GlobalVoices(),
            globalLocalVoices
        ).detect(samples);
        expect(unheard.turns).toHaveLength(1);
        windows = 0;
        const chained = await new RecordingTurns(infer, () => [1, 0]).detect(samples);
        expect(new Set(chained.turns.map((t) => t.group)).size).toBe(1);

        const seats = { room: ["Avery", { name: "Blake", fromSec: 60 }], remote: [{ name: "Casey" }] };
        expect(voiceBounds(seats, "mic")).toEqual({ maxVoices: 3 });
        expect(voiceBounds(seats, "call")).toEqual({ maxVoices: 2 });
        expect(voiceBounds({ room: [], remote: [] }, "mic")).toBeUndefined();
        expect(voiceBounds(undefined, "call")).toBeUndefined();
    });
});

test("the recording binding needs the pinned model and never reports a missing installation as silence", async () => {
    const { diarizers } = await import("./registry");
    const { VerifiedPcm } = await import("../signal/VerifiedPcm");
    const pcm = VerifiedPcm.create(new Float32Array(rate), {
        pieceId: "row",
        sourceRevision: "f".repeat(64),
        track: "source-mic",
        channel: 0,
        decodeOrigin: "decode-0",
        sampleRate: rate,
        fromSample: 0,
        clockMapId: "base",
    });
    const selected = diarizers.create("recording");
    expect(selected.id).toBe("recording");
    expect(
        await selected.detect({
            pcm,
            models: { segmentation: "missing", embedding: "missing" },
            timeoutMs: 1000,
            lines: [],
        })
    ).toMatchObject({ kind: "unavailable" });
});

test("a recording capture cannot follow a changed model, clock, signal, channel or voice bound", async () => {
    const { RecordingCapture } = await import("./RecordingCapture");
    const { VerifiedPcm } = await import("../signal/VerifiedPcm");
    const input = {
        sourceRevision: "f".repeat(64),
        pieceId: "row",
        track: "source-mic" as const,
        channel: 0 as const,
        decodeOrigin: "decode-0",
        sampleRate: rate,
        fromSample: 0,
        clockMapId: "base",
    };
    const pcm = VerifiedPcm.create(new Float32Array(rate), input);
    const assets = { embeddingDigest: "c".repeat(64), segmentationDigest: "d".repeat(64) };
    const found = {
        kind: "ok" as const,
        turns: [turn("0", [0, 1])],
        overlap: "unknown" as const,
        pcmDigest: pcm.address.pcmDigest,
    };
    const cache = new RecordingCapture();
    const key = { address: pcm.address, backend: "recording", ...assets };
    cache.keep(key, found);
    const again = RecordingCapture.read(cache.export());
    expect(again.lookup(key)).toEqual(found);
    for (const changed of [{ clockMapId: "other" }, { channel: 1 as const }, { pcmDigest: "4".repeat(64) }]) {
        expect(() => again.lookup({ ...key, address: { ...key.address, ...changed } })).toThrow("capture");
    }
    expect(() => again.lookup({ ...key, backend: "other" })).toThrow("capture");
    expect(() => again.lookup({ ...key, embeddingDigest: "a".repeat(64) })).toThrow("capture");
    // A replay with other seats asks for another bound and never gets the groups of the old one.
    expect(() => again.lookup({ ...key, maxVoices: 3 })).toThrow("capture");
    const bounded = new RecordingCapture();
    bounded.keep({ ...key, backend: "global", maxVoices: 3 }, found);
    expect(bounded.lookup({ ...key, backend: "global", maxVoices: 3 })).toEqual(found);
    expect(() => bounded.lookup({ ...key, backend: "global", maxVoices: 4 })).toThrow("capture");
    expect(() => bounded.lookup({ ...key, backend: "global" })).toThrow("capture");
    const changed = cache.export();
    changed[0]!.digest = "a".repeat(64);
    expect(() => RecordingCapture.read(changed)).toThrow("capture");
});
