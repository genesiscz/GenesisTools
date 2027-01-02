import { expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Subject } from "@genesiscz/utils/video/measure/channel";
import { heightOf } from "@genesiscz/utils/video/measure/thing";
import { channelsOfFaces } from "./face";
import { channelsOfSounds } from "./heard";
import { type FrameLine, nativeReader, type SeenFace } from "./native";
import { channelsOfPoints } from "./points";
import { channelsOfVoice } from "./voice";

const bytes = (...lines: unknown[]) =>
    new TextEncoder().encode(lines.map((line) => `${SafeJSON.stringify(line)}\n`).join(""));

const face = (x: number, more: Partial<SeenFace> = {}): SeenFace => ({
    box: [x, 0.2, 0.2, 0.3],
    widthPx: 384,
    sure: 0.9,
    yaw: 2,
    pitch: 0,
    tilt: 4,
    mouth: 0.1,
    lidLeft: 0.3,
    lidRight: 0.32,
    eyes: [x + 0.06, 0.32, x + 0.14, 0.33],
    ...more,
});

/** Pictures at 25 a second. */
const film = (count: number, facesAt: (i: number) => SeenFace[], cuts: number[] = []): FrameLine[] =>
    Array.from({ length: count }, (_, i) => ({
        type: "frame",
        atSec: 10 + i / 25,
        repeat: false,
        cut: cuts.includes(i),
        faces: facesAt(i),
    }));

test("the pieces of a voice are one channel, and a pitch that was not found is a hole", () => {
    const piece = { type: "voice", stepSec: 0.02, windowSec: 0.064 };
    const reader = nativeReader();
    const sent = bytes(
        { type: "movie", durationSec: 1, width: 1920, height: 1080 },
        { ...piece, fromSec: 0.032, level: [-20, -21], pitch: [119.5, null], sure: [0.9, 0.2] },
        { ...piece, fromSec: 0.072, level: [-60], pitch: [null], sure: [0] },
        { type: "done", seconds: 0.1 }
    );
    // The pipe cuts a line where it likes.
    reader.push(sent.subarray(0, 90));
    reader.push(sent.subarray(90));
    const [level, pitch] = channelsOfVoice(reader.result().voice);
    expect([...level.values]).toEqual([-20, -21, -60]);
    expect([...pitch.values]).toEqual([119.5, Number.NaN, Number.NaN]);
    expect(pitch.clock).toEqual({ kind: "steps", fromSec: 0.032, stepSec: 0.02, count: 3, windowSec: 0.064 });
});

test("the scores of the classifier are two channels, and a sound without a window is said", () => {
    const reader = nativeReader();
    const windows = { type: "sounds", fromSec: 0.75, stepSec: 0.75, windowSec: 1.5 };
    reader.push(bytes({ ...windows, laugh: [0, 0.82], music: [0.1, 0.05] }, { type: "done", seconds: 0.1 }));
    const [laugh, music] = channelsOfSounds(reader.result().sounds);
    expect([laugh.name, ...laugh.values]).toEqual(["sound.laugh", 0, 0.82]);
    expect([music.name, ...music.values]).toEqual(["sound.music", 0.1, 0.05]);
    expect(() => channelsOfSounds(null)).toThrow("shorter than one window");
});

test("a pass that was cut off or that gives an error is no pass", () => {
    const reader = nativeReader();
    reader.push(bytes({ type: "progress", percent: 50 }));
    expect(() => reader.result()).toThrow("before it was done");
    expect(() => nativeReader().push(bytes({ type: "error", error: "no video track" }))).toThrow("no video track");
});

test("a face keeps its number while it moves, and the longest seen is the first", () => {
    const frames = film(100, (i) => [...(i < 60 ? [face(0.7)] : []), face(0.1 + i * 0.002)]);
    const { channels } = channelsOfFaces(frames);
    const tilts = channels.filter(({ name }) => name === "face.tilt");
    expect(tilts.map(({ of }) => of)).toEqual(["face:1", "face:2"]);
    expect(tilts.map(({ values }) => values.filter((value) => !Number.isNaN(value)).length)).toEqual([100, 60]);
    expect(channels.find(({ name }) => name === "face.lids")?.values[0]).toBeCloseTo(0.31);
});

test("the tilt of a small face has a larger error, also when it is the same in every picture", () => {
    const errorAt = (widthPx: number) =>
        channelsOfFaces(film(60, () => [face(0.4, { widthPx })])).channels.find(({ name }) => name === "face.tilt")
            ?.noise;
    expect(errorAt(800)).toBe(0.1);
    expect(errorAt(130)).toBeCloseTo(0.37, 2);
    expect(errorAt(90)).toBeCloseTo(0.53, 2);
});

test("a cut starts a new shot and a new face, and a pattern on the wall is none", () => {
    const frames = film(100, (i) => [face(0.4), ...(i === 20 ? [face(0.0)] : [])], [50]);
    const { clock, channels } = channelsOfFaces(frames);
    expect(new Set(channels.map(({ of }) => of))).toEqual(new Set(["face:1", "face:2"]));
    expect(clock).toMatchObject({
        shots: [
            { fromSec: 10, toSec: 12 },
            { fromSec: 12, toSec: expect.closeTo(14, 5) },
        ],
    });
});

test("a thing that is thrown in a shaking picture has its height, from the corners that the pass found itself", () => {
    const corners = [
        [40, 30],
        [300, 50],
        [60, 200],
        [310, 220],
        [180, 120],
    ] as const;
    const shake = (i: number) => ({ x: 3 * Math.sin(i * 1.7), y: 2 * Math.cos(i * 2.3) });
    const reader = nativeReader();
    reader.push(
        bytes(
            {
                type: "followed",
                names: ["ball", ...corners.map((_, i) => `still-${i + 1}`)],
            },
            ...Array.from({ length: 31 }, (_, i) => {
                const sec = i / 30;
                const { x, y } = shake(i);
                const up = 490.5 * (sec - sec * sec);
                return {
                    type: "points",
                    atSec: 2 + sec,
                    repeat: false,
                    cut: false,
                    at: [
                        [150 + x, 200 - up + y, 0.95],
                        ...corners.map(([u, v], k) => (k === 4 && i === 9 ? null : [u + x, v + y, 0.99])),
                    ],
                };
            }),
            { type: "done", seconds: 1 }
        )
    );
    const { followed, points } = reader.result();
    const { channels } = channelsOfPoints(followed, points);
    const height = heightOf(channels, {
        thing: "thing:ball",
        still: corners.map((_, i): Subject => `thing:still-${i + 1}`),
        length: { pixels: 100, pixelsError: 1, metres: 1, metresError: 0.01, source: "a ruler" },
    });
    expect("missing" in height ? height.missing : Math.max(...height.values)).toBeCloseTo(1.226, 2);
});
