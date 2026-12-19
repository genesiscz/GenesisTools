import { describe, expect, test } from "bun:test";
import type { AnonymousTurn } from "./turns";

const rate = 16000;

function turn(group: string, [from, to]: [number, number]): AnonymousTurn {
    return { group, fromSample: from * rate, toSample: to * rate };
}

const same = () => [1, 0];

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

test("a recording capture cannot follow a changed model, clock, signal or channel", async () => {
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
    const changed = cache.export();
    changed[0]!.digest = "a".repeat(64);
    expect(() => RecordingCapture.read(changed)).toThrow("capture");
});

test("a voice joins only near the first sample of a recurring one, never through a chain of near matches", async () => {
    const { RecurringVoices } = await import("./RecurringVoices");
    const voices = new RecurringVoices();
    const at = (degrees: number) => [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
    voices.add("first", at(0), 48000);
    voices.add("near", at(50), 47000);
    voices.add("bridge", at(75), 46000);
    const groups = voices.assign();

    expect(groups.get("near")).toBe("first");
    expect(groups.get("bridge")).toBeUndefined();
});
