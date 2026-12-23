import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnonymousTurn } from "./turns";
import { type HeardVoiceTurn, sortVoices, voicePartsRule } from "./VoiceParts";

const rate = 16000;

function turn(group: string, [from, to]: [number, number]): AnonymousTurn {
    return { group, fromSample: from * rate, toSample: to * rate };
}

const same = () => [1, 0];

/** The native detector runs on macOS only, so another system refuses the route before it reads a model. */
const onMac = test.skipIf(process.platform !== "darwin");

test("a native turn past the physical audio is bounded, and one that starts past it is dropped", async () => {
    const { boundNativeTail } = await import("./native-protocol");
    const length = 808000;
    const raw = (end: number) => [{ start: 46.1, end, speaker: 3 }];
    // Both observed final-frame centres on the 50.5 s probe, and ends far past them.
    for (const last of [50.50409698486328, 50.52096939086914, 51]) {
        const original = [...raw(last), { start: 45, end: 49, speaker: 4 }];
        expect(boundNativeTail(original, length)).toEqual([...raw(50.5), original[1]!]);
        expect(original[0]!.end).toBe(last);
    }

    expect(boundNativeTail(raw(49), length)).toEqual(raw(49));
    expect(boundNativeTail([{ start: 50.5, end: 50.52096939086914, speaker: 2 }], length)).toEqual([]);
});

describe("one segmentation grid over the entire track", () => {
    /** Joins the groups whose vectors are equal, so a test sees the grid and not a clustering rule. */
    const sameVector = () => {
        const owners = new Map<string, string>();
        const aliases = new Map<string, string>();
        return {
            separate() {},
            add(group: string, vector: readonly number[]) {
                const owner = owners.get(vector.join());
                if (owner === undefined) {
                    owners.set(vector.join(), group);
                } else {
                    aliases.set(group, owner);
                }
            },
            assign: () => aliases,
        };
    };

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
            },
            sameVector,
            { minVoice: 1.2 * rate }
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
        const detector = new RecordingTurns(
            async () => ({ dims: [1, 589, 7], data: new Float32Array(589 * 7) }),
            same,
            sameVector,
            { minVoice: rate }
        );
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

    test("two small modes of one voice stay one voice, which the sparse graph of the recipe split", async () => {
        const { GlobalVoices, globalRule } = await import("./GlobalVoices");
        // Voice c is heard in two conditions: two tight modes with a cosine of 0.61, under the merge cosine.
        const jitter = (salt: number) => [0.05 * (salt % 7), 0.04 * (salt % 5), 0.03 * (salt % 3)];
        const modes = [
            ...Array.from({ length: 185 }, (_, i) => ["a", [1, 0, 0, 0, 0, ...jitter(i)]] as const),
            ...Array.from({ length: 185 }, (_, i) => ["b", [0, 1, 0, 0, 0, ...jitter(i)]] as const),
            ...Array.from({ length: 15 }, (_, i) => ["c1", [0, 0, 1, 0.8, 0, ...jitter(i)]] as const),
            ...Array.from({ length: 15 }, (_, i) => ["c2", [0, 0, 1, 0, 0.8, ...jitter(i)]] as const),
        ];
        const count = (rule: typeof globalRule) => {
            const voices = new GlobalVoices({}, rule);
            for (const [index, [, vector]] of modes.entries()) {
                voices.add(String(index), vector, long);
                voices.separate([String(index)]);
            }
            const aliases = voices.assign();
            const key = (index: number) => aliases.get(String(index)) ?? String(index);
            return { voices: new Set(modes.map((_, index) => key(index))).size, key };
        };
        const kept = count(globalRule);
        expect(kept.voices).toBe(3);
        expect(kept.key(370)).toBe(kept.key(385));
        expect(count({ ...globalRule, keepShare: 0.012 }).voices).toBe(4);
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

    test("a voice that crosses windows returns as one turn, and the seats give the bound", async () => {
        const { RecordingTurns } = await import("./RecordingTurns");
        const { GlobalVoices, globalLocalVoices } = await import("./GlobalVoices");
        const { sortedVoiceBounds, voiceBounds } = await import("../input/RecordingInputs");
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
        const { turns, calls, voices: pooled } = await detector.detect(samples);
        expect(calls).toBe(3);
        expect(turns).toHaveLength(1);
        expect(turns[0]!.toSample - turns[0]!.fromSample).toBeGreaterThan(14.9 * rate);
        // The final voice carries the pooled vector of its local voices and the exclusive speech behind it.
        expect(pooled).toHaveLength(1);
        expect(pooled[0]).toMatchObject({ group: turns[0]!.group, vector: [1, 0] });
        expect(pooled[0]!.seconds).toBeGreaterThan(9);
        // The encoder gives no vector at all: still one voice, not one per 5 s window.
        windows = 0;
        const unheard = await new RecordingTurns(
            infer,
            () => undefined,
            () => new GlobalVoices(),
            globalLocalVoices
        ).detect(samples);
        expect(unheard.turns).toHaveLength(1);
        expect(unheard.voices).toEqual([]);

        const seats = { room: ["Avery", { name: "Blake", fromSec: 60 }], remote: [{ name: "Casey" }] };
        expect(voiceBounds(seats, "mic")).toEqual({ maxVoices: 3 });
        expect(voiceBounds(seats, "call")).toEqual({ maxVoices: 2 });
        expect(voiceBounds({ room: [], remote: [] }, "mic")).toBeUndefined();
        expect(voiceBounds(undefined, "call")).toBeUndefined();

        // One person under two spellings, and a joined label of two seated people, add no voice to the room.
        const same = (a: string, b: string) => [a, b].sort().join("|") === "Avery|avery@example.com";
        const twice = { room: ["Avery", "Blake", "avery@example.com", "Avery,Blake"], remote: [] };
        expect(voiceBounds(twice, "mic")).toEqual({ maxVoices: 5 });
        expect(voiceBounds(twice, "mic", same)).toEqual({ maxVoices: 3 });
        expect(voiceBounds({ room: ["Avery,Blake"], remote: [] }, "mic", same)).toEqual({ maxVoices: 2 });

        // Three people joined the call and the seats name one of them. The room has only the people who sit there.
        const participants = ["Avery", "avery@example.com", "Casey", "Drew", "Ellis"].map((name) => ({ name }));
        expect(sortedVoiceBounds({ seats, participants }, "call", same)).toEqual({ maxVoices: 4 });
        expect(sortedVoiceBounds({ seats, participants: [] }, "call", same)).toEqual({ maxVoices: 2 });
        expect(sortedVoiceBounds({ seats, participants }, "mic", same)).toEqual({ maxVoices: 3 });
        expect(sortedVoiceBounds({ participants }, "call", same)).toBeUndefined();
    });
});

test("the global binding needs the pinned model and never reports a missing installation as silence", async () => {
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
    const selected = diarizers.create("global");
    expect(selected.id).toBe("global");
    expect(
        await selected.detect({
            pcm,
            models: { segmentation: "missing", embedding: "missing" },
            timeoutMs: 1000,
            lines: [],
        })
    ).toMatchObject({ kind: "unavailable" });
});

test("a longer track gets more time from the detector", async () => {
    const { detectLimitMs } = await import("./Diarizer");
    // Measured at a load of 234: 28 s for 17 minutes. Two hours need about 200 s there, and get more than three times that.
    expect(detectLimitMs(17 * 60)).toBeGreaterThan(3 * 28_000);
    expect(detectLimitMs(2 * 60 * 60)).toBeGreaterThan(3 * 200_000);
});

onMac("the native route takes the time limit of its longest track, and no more", async () => {
    const { detectLimitMs } = await import("./Diarizer");
    const { sampleLimit } = await import("./native-protocol");
    const { diarizers } = await import("./registry");
    const { VerifiedPcm } = await import("../signal/VerifiedPcm");
    const longest = detectLimitMs(sampleLimit("global") / rate);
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
    const refusal = async (timeoutMs: number) => {
        const found = await diarizers
            .create("global")
            .detect({ pcm, models: { segmentation: "missing", embedding: "missing" }, timeoutMs, lines: [] });
        return found.kind === "ok" ? undefined : found.reason;
    };
    expect(await refusal(longest)).toContain("missing local models");
    expect(await refusal(longest + 1)).toBe("unsupported route, sandbox or budget");
});

describe("a voice of the grouping that holds two people", () => {
    const axes = 12;
    /** A sound between directions, with a small deviation of its own that a failure can repeat. */
    const sound = (parts: Record<number, number>, seed: number, spread = 0.12) =>
        Array.from({ length: axes }, (_, i) => (parts[i] ?? 0) + spread * Math.sin(seed * 7.3 + i * 2.1));
    const alice = { 0: 1 };
    const bob = { 1: 1 };
    /** Turns of four seconds, one after the other, all under voice "0". */
    const talk = (rows: ReadonlyArray<Record<number, number>>, spread?: number): HeardVoiceTurn[] =>
        rows.map((parts, i) => ({ ...turn("0", [i * 5, i * 5 + 4]), vector: sound(parts, i, spread) }));
    const times = (count: number, parts: Record<number, number>) => Array.from({ length: count }, () => parts);
    const voice = (group: string, parts: Record<number, number>, seconds = 100) => ({
        group,
        vector: sound(parts, 0, 0),
        seconds,
    });
    const groupsOf = (sorted: ReturnType<typeof sortVoices>) => sorted?.turns.map(({ group }) => group).join("");

    test("becomes two voices, and a short turn follows the turn beside it", () => {
        const turns = [...talk([...times(30, alice), ...times(6, bob)]), turn("0", [184, 185]), turn("0", [20, 21])];
        const sorted = sortVoices({ turns, voices: [voice("0", { 0: 0.9, 1: 0.2 }, 146)], sampleRate: rate });

        expect(groupsOf(sorted)).toBe("0".repeat(30) + "1".repeat(6) + "1" + "0");
        expect(sorted?.voices.map(({ group }) => group)).toEqual(["0", "1"]);
        const [first, second] = sorted!.voices;
        expect(first!.vector[0]).toBeGreaterThan(0.95);
        expect(second!.vector[1]).toBeGreaterThan(0.95);
        expect(first!.seconds + second!.seconds).toBeCloseTo(146, 6);
        expect(second!.seconds).toBeCloseTo(25, 6);
        // The seats allow one voice there.
        expect(sortVoices({ turns, voices: [voice("0", alice)], sampleRate: rate, maxVoices: 1 })).toBeUndefined();
    });

    test("gives the smaller half to the voice of the recording that it is", () => {
        const sorted = sortVoices({
            turns: talk([...times(30, alice), ...times(6, { 0: 0.45, 1: 0.7, 2: 0.4 })]),
            voices: [voice("0", alice), voice("4", { 0: 0.4, 1: 0.8 })],
            sampleRate: rate,
        });

        expect(groupsOf(sorted)).toBe("0".repeat(30) + "4".repeat(6));
        expect(sorted?.voices.map(({ group }) => group)).toEqual(["0", "4"]);
    });

    test("stays one voice when its halves sound like one person, or when the smaller one is only noise", () => {
        const voices = [voice("0", alice)];
        const two = talk([...times(20, alice), ...times(20, { 0: 0.8, 1: 0.6 })]);
        expect(sortVoices({ turns: two, voices, sampleRate: rate })).toBeUndefined();

        const noise = Array.from({ length: 6 }, (_, i) => ({ [i + 2]: 1 }));
        expect(sortVoices({ turns: talk([...times(30, alice), ...noise]), voices, sampleRate: rate })).toBeUndefined();
        // Six noises with a little in common make a group, and still no voice.
        const humming = Array.from({ length: 6 }, (_, i) => ({ 1: 0.55, [i + 2]: 1 }));
        const loose = talk([...times(30, alice), ...humming]);
        expect(sortVoices({ turns: loose, voices, sampleRate: rate })).toBeUndefined();
        expect(
            sortVoices({ turns: loose, voices, sampleRate: rate, rule: { ...voicePartsRule, holds: 0.5 } })?.voices
        ).toHaveLength(2);
        // Too few turns say nothing of a voice.
        const few = talk([...times(12, alice), ...times(6, bob)]);
        expect(sortVoices({ turns: few, voices, sampleRate: rate })).toBeUndefined();
    });

    test("one turn goes to a voice that it is clearly nearer to, and not to a voice of a few seconds", () => {
        const turns = talk([...times(5, alice), bob]);
        const at = (seconds: number) =>
            sortVoices({ turns, voices: [voice("0", alice), voice("3", bob, seconds)], sampleRate: rate });

        expect(groupsOf(at(60))).toBe("000003");
        expect(at(10)).toBeUndefined();
    });
});

describe("kept detections", () => {
    const origin = {
        sourceRevision: "f".repeat(64),
        pieceId: "row",
        track: "source-mic" as const,
        channel: 0 as const,
        decodeOrigin: "decode-0",
        sampleRate: rate,
        fromSample: 0,
        clockMapId: "base",
    };
    const digests = { embeddingDigest: "c".repeat(64), segmentationDigest: "d".repeat(64) };
    const versions = () => ["1.0.0", "1.0.0"];

    async function kept() {
        const { KEPT_DETECTIONS_FILE, KeptDetections } = await import("./KeptDetections");
        const { VerifiedPcm } = await import("../signal/VerifiedPcm");
        const file = join(mkdtempSync(join(tmpdir(), "kept-detections-")), KEPT_DETECTIONS_FILE);
        const pcm = VerifiedPcm.create(new Float32Array(rate), origin);
        const found = {
            kind: "ok" as const,
            turns: [turn("0", [0, 1])],
            overlap: "unknown" as const,
            pcmDigest: pcm.address.pcmDigest,
            voices: [{ group: "0", vector: [0.25, -0.5], seconds: 1 }],
        };
        const key = { address: pcm.address, backend: "global", ...digests, maxVoices: 3 };
        return { KeptDetections, VerifiedPcm, file, pcm, found, key };
    }

    test("another reader of the meeting finds what one run heard, and a silent channel too", async () => {
        const { KeptDetections, VerifiedPcm, file, found, key } = await kept();
        const call = VerifiedPcm.create(new Float32Array(rate).fill(0.1), {
            ...origin,
            track: "source-call",
            channel: 1,
        });
        const silent = {
            kind: "empty" as const,
            reason: "silence" as const,
            turns: [] as const,
            pcmDigest: call.address.pcmDigest,
        };
        const silentKey = { ...key, address: call.address };
        await Promise.all([
            new KeptDetections(file, versions).keep(key, { ...found, child: { pid: 1, exit: 0 } }),
            new KeptDetections(file, versions).keep(silentKey, silent),
        ]);
        expect(await new KeptDetections(file, versions).find(key)).toEqual(found);
        expect(await new KeptDetections(file, versions).find(silentKey)).toEqual(silent);
        expect(statSync(file).mode & 0o077).toBe(0);
    });

    test("another sound, voice bound, model, diarizer or runtime listens again", async () => {
        const { KeptDetections, VerifiedPcm, file, found, key } = await kept();
        const store = new KeptDetections(file, versions);
        await store.keep(key, found);
        const louder = VerifiedPcm.create(new Float32Array(rate).fill(0.1), origin);
        for (const other of [
            { ...key, address: louder.address },
            { ...key, maxVoices: 4 },
            { ...key, maxVoices: undefined },
            { ...key, embeddingDigest: "e".repeat(64) },
            { ...key, backend: "sherpa" },
        ]) {
            expect(await store.find(other)).toBeUndefined();
        }
        expect(await new KeptDetections(file, () => ["1.0.0", "1.0.1"]).find(key)).toBeUndefined();
        expect(await new KeptDetections(file, () => undefined).find(key)).toBeUndefined();
    });

    test("a stopped run is never kept, and a damaged file is a miss that the next run repairs", async () => {
        const { KeptDetections, file, found, key } = await kept();
        const store = new KeptDetections(file, versions);
        await store.keep(key, { kind: "cancelled", reason: "deadline" });
        expect(existsSync(file)).toBe(false);
        await store.keep(key, found);
        const text = readFileSync(file, "utf8");
        writeFileSync(file, text.replace("0.25", "0.75"));
        expect(await store.find(key)).toBeUndefined();
        writeFileSync(file, text.slice(0, 40));
        expect(await store.find(key)).toBeUndefined();
        await store.keep(key, found);
        expect(await store.find(key)).toEqual(found);
    });

    test("a comparison between meetings reads the sorted voices, until the sound is heard anew", async () => {
        const { KeptDetections, file, found, key } = await kept();
        const { SORTED_VOICES_FILE } = await import("./KeptDetections");
        const store = new KeptDetections(file, versions);
        const { recordingGrid } = await import("./RecordingTurns");
        const { globalLocalVoices, globalRule } = await import("./GlobalVoices");
        const runtime = {
            backend: "global",
            version: "1.0.0",
            nativeDigest: "a".repeat(64),
            ...digests,
            settings: { recordingGrid, globalRule, globalLocalVoices, frameRuntime: "1.0.0" },
        };
        const heard = { ...found, turns: [turn("0", [0, 1]), turn("0", [1, 2])], runtime };
        await store.keep(key, heard);
        const sorted = {
            turns: [turn("0", [0, 1]), turn("1", [1, 2])],
            voices: [
                { group: "0", vector: [1, 0], seconds: 1 },
                { group: "1", vector: [0, 1], seconds: 1 },
            ],
        };
        const from = { pcmDigest: found.pcmDigest, turns: heard.turns, encoder: digests.embeddingDigest };
        await store.keepSorted(from, sorted);
        const voices = async () => (await new KeptDetections(file, versions).heard()).map((one) => one.voices.length);

        expect(await voices()).toEqual([2]);
        expect((await store.heard())[0]?.turns.map(({ group }) => group)).toEqual(["0", "1"]);
        // An edited row is a miss, as in the detections.
        const sortedFile = join(file, "..", SORTED_VOICES_FILE);
        const text = readFileSync(sortedFile, "utf8");
        writeFileSync(sortedFile, text.replace('"seconds":1', '"seconds":9'));
        expect(readFileSync(sortedFile, "utf8")).not.toBe(text);
        expect(await voices()).toEqual([1]);
        writeFileSync(sortedFile, text);
        // The detection itself stays as it was heard, so the next run sorts the same turns.
        expect(await store.find(key)).toEqual(heard);
        await store.keepSorted(from, undefined);
        expect(await voices()).toEqual([1]);
        await store.keepSorted(from, sorted);
        await store.keep(key, { ...heard, turns: [turn("0", [0, 2])] });
        expect(await voices()).toEqual([1]);
        // Voices sorted under another encoder are no voices of this one.
        await store.keep(key, heard);
        await store.keepSorted(from, undefined);
        await store.keepSorted({ ...from, encoder: "f".repeat(64) }, sorted);
        expect(await voices()).toEqual([1]);
    });

    test("an edited row gives no voice to a comparison, and the side of a row is added when a run finds it", async () => {
        const { KeptDetections, file, found, key } = await kept();
        const store = new KeptDetections(file, versions);
        const { recordingGrid } = await import("./RecordingTurns");
        const { globalLocalVoices, globalRule } = await import("./GlobalVoices");
        const settings = { recordingGrid, globalRule, globalLocalVoices, frameRuntime: "1.0.0" };
        const runtime = { backend: "global", version: "1.0.0", nativeDigest: "a".repeat(64), ...digests, settings };
        await store.keep(key, { ...found, runtime });
        expect((await store.heard()).map((one) => one.seat)).toEqual([undefined]);
        expect(await store.find({ ...key, seat: "call" })).toEqual({ ...found, runtime });
        expect((await store.heard()).map((one) => one.seat)).toEqual(["call"]);

        const text = readFileSync(file, "utf8");
        for (const [from, to] of [
            ["0.25", "0.75"],
            ['"call"', '"mic"'],
        ] as const) {
            writeFileSync(file, text.replace(from, to));
            expect(await store.heard()).toEqual([]);
        }
    });

    test("a comparison reads the detection that a run used last, whatever was stored last", async () => {
        const { KeptDetections, file, found, key } = await kept();
        const store = new KeptDetections(file, versions);
        const { recordingGrid } = await import("./RecordingTurns");
        const { globalLocalVoices, globalRule } = await import("./GlobalVoices");
        const settings = { recordingGrid, globalRule, globalLocalVoices, frameRuntime: "1.0.0" };
        const runtime = { backend: "global", version: "1.0.0", nativeDigest: "a".repeat(64), ...digests, settings };
        const [voice] = found.voices;
        const other = { ...found, runtime, voices: [voice!, { ...voice!, group: "1" }] };
        const voices = async () => (await store.heard()).map((one) => one.voices.length);
        await store.keep(key, { ...found, runtime });
        await store.keep({ ...key, maxVoices: 4 }, other);
        expect(await voices()).toEqual([2]);

        await store.find(key);

        expect(await voices()).toEqual([1]);
        await store.find({ ...key, maxVoices: 4 });
        expect(await voices()).toEqual([2]);
    });

    test("the voice of a line is measured once, and another sound or model measures again", async () => {
        const { KEPT_LINE_VOICES_FILE, KeptLineVoices } = await import("../embedding/KeptLineVoices");
        const { VerifiedPcm, file, pcm } = await kept();
        const store = new KeptLineVoices(join(file, "..", KEPT_LINE_VOICES_FILE));
        let measured = 0;

        const encoder = (model: string) => ({
            id: "fixture",
            model,
            sampleRate: rate,
            embed: ({ samples }: { samples: Float32Array }) => {
                measured++;
                return samples.length > 100
                    ? { kind: "ok" as const, embedding: [0.6, -0.8, 0.003] }
                    : { kind: "unavailable" as const, reason: "short" };
            },
        });
        const read = async (address: typeof pcm.address, model = "m") => {
            measured = 0;
            const track = await store.open(address, encoder(model));
            const span = (fromSample: number, toSample: number) =>
                track.voice({ fromSample, toSample }, () => pcm.copySamples({ fromSample, toSample }));
            const [long, short] = [await span(0, 8000), await span(8000, 8050)];
            await track.save();
            return { long, short, measured };
        };

        const first = await read(pcm.address);
        expect(first.short).toBeUndefined();
        expect(first.long![0]).toBeCloseTo(0.6, 2);
        expect(first.long![1]).toBeCloseTo(-0.8, 2);
        expect(first.measured).toBe(2);
        expect(await read(pcm.address)).toEqual({ ...first, measured: 0 });
        expect((await read(pcm.address, "other")).measured).toBe(2);
        const louder = VerifiedPcm.create(new Float32Array(rate).fill(0.1), origin);
        expect((await read(louder.address)).measured).toBe(2);
        // The first sound is still there beside the others.
        expect((await read(pcm.address)).measured).toBe(0);
        // A value that decodes to no vector is measured again, not read as a line without a voice.
        writeFileSync(store.file, readFileSync(store.file, "utf8").replace(/"0-8000":"[^"]*"/g, '"0-8000":"AAAA"'));
        expect(await read(pcm.address)).toEqual({ ...first, measured: 1 });
        expect(statSync(store.file).mode & 0o077).toBe(0);
    });

    onMac("the native diarizer answers from the kept detection and starts no worker", async () => {
        const { pcm, found } = await kept();
        const { SherpaDiarizer } = await import("./SherpaDiarizer");
        const model = join(mkdtempSync(join(tmpdir(), "kept-model-")), "model.onnx");
        writeFileSync(model, "not a model");
        const asked: string[] = [];
        const request = { pcm, models: { segmentation: model, embedding: model }, timeoutMs: 1000, lines: [] };
        const answer = await new SherpaDiarizer().detect({
            ...request,
            kept: {
                find: async (key) => {
                    asked.push(key.backend);
                    return found;
                },
                keep: async () => {
                    throw new Error("nothing new was heard");
                },
            },
        });
        expect(answer).toBe(found);
        expect(asked).toEqual(["sherpa"]);

        // A reader that may only look the recording up gets no worker either, and learns why.
        const spawn = spyOn(Bun, "spawn");
        const nobody = { find: async () => undefined, keep: async () => undefined };
        const unheard = await new SherpaDiarizer().detect({ ...request, kept: nobody, heardOnly: true });
        const spawned = spawn.mock.calls.length;
        spawn.mockRestore();
        expect(unheard).toEqual({ kind: "unavailable", reason: "not heard yet" });
        expect(spawned).toBe(0);
    });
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
    const key = { address: pcm.address, backend: "global", ...assets };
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
    bounded.keep({ ...key, maxVoices: 3 }, found);
    expect(bounded.lookup({ ...key, maxVoices: 3 })).toEqual(found);
    expect(() => bounded.lookup({ ...key, maxVoices: 4 })).toThrow("capture");
    expect(() => bounded.lookup(key)).toThrow("capture");
    const changed = cache.export();
    changed[0]!.digest = "a".repeat(64);
    expect(() => RecordingCapture.read(changed)).toThrow("capture");
    // A capture made under another grouping rule holds that rule's groups.
    const { globalLocalVoices, globalRule } = await import("./GlobalVoices");
    const ruled = (keepShare: number) => ({
        ...found,
        runtime: {
            backend: "global",
            version: "1",
            nativeDigest: "e".repeat(64),
            ...assets,
            settings: { globalRule: { ...globalRule, keepShare }, globalLocalVoices },
        },
    });
    const older = new RecordingCapture();
    older.keep(key, ruled(0.012));
    expect(() => RecordingCapture.read(older.export()).lookup(key)).toThrow("capture");
    const current = new RecordingCapture();
    current.keep(key, ruled(globalRule.keepShare));
    expect(RecordingCapture.read(current.export()).lookup(key)).toEqual(ruled(globalRule.keepShare));
});
