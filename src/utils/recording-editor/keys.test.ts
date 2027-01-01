import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { type KeyValues, keysAround, keyValuesAt } from "./keys";
import keyCases from "./keys.cases.json";
import { mediaLayerSchema } from "./layers";
import { applyOp, type EditOp, type EditProject, editProjectSchema, textNoteSchema } from "./project";

const SECOND = 1_000_000;

function edit(extra: Record<string, unknown> = {}): EditProject {
    return editProjectSchema.parse({
        version: 1,
        source: { video: "/movies/a.mp4", durationUs: 20 * SECOND, width: 1920, height: 1080 },
        clips: [{ id: "c1", fromUs: 0, toUs: 20 * SECOND }],
        audio: {},
        ...extra,
    });
}

const layer = { id: "l1", kind: "image", file: "logo.png", startUs: 0, endUs: 4 * SECOND, x: 0.5, y: 0.5, width: 0.4 };
const withLayer = (more: Record<string, unknown> = {}) => edit({ layers: { media: [{ ...layer, ...more }] } });
const text = { id: "t1", startUs: SECOND, endUs: 5 * SECOND, text: "Title", x: 0.5, y: 0.2, size: 0.05 };
const withText = (more: Record<string, unknown> = {}) => edit({ texts: [{ ...text, ...more }] });
const run = (project: EditProject, ...ops: EditOp[]) => ops.reduce((now, op) => applyOp(now, op), project);
const layerOf = (project: EditProject) => project.layers?.media[0];
const textOf = (project: EditProject) => project.texts?.[0];

describe("what a thing with keys has at a time", () => {
    const close = (now: KeyValues, wanted: object) => {
        for (const [word, value] of Object.entries(z.record(z.string(), z.number()).parse(wanted))) {
            if (word !== "atUs") {
                expect({ word, value: now[word as keyof KeyValues] }).toEqual({
                    word,
                    value: expect.closeTo(value, 6),
                });
            }
        }
    };

    test.each(keyCases.texts)("text: $name", ({ item, cases }) => {
        const { track = [], x, y, size, opacity = 1, turn = 0 } = textNoteSchema.parse(item);

        for (const wanted of cases) {
            close(keyValuesAt(track, { x, y, size, opacity, turn }, wanted.atUs), wanted);
        }
    });

    test.each(keyCases.layers)("layer: $name", ({ item, cases }) => {
        const { track = [], x, y, width, opacity, turn = 0 } = mediaLayerSchema.parse(item);

        for (const wanted of cases) {
            close(keyValuesAt(track, { x, y, width, opacity, turn }, wanted.atUs), wanted);
        }
    });

    test.each(keyCases.zooms)("zoom: $name", ({ item, cases }) => {
        const [{ track = [], scale, focusX: x, focusY: y }] = edit({ zooms: [item] }).zooms;

        for (const wanted of cases) {
            close(keyValuesAt(track, { x, y, scale }, wanted.atUs), wanted);
        }
    });

    test("no key answers with nothing", () => {
        expect(keysAround([], 0)).toBeNull();
    });
});

describe("the op key", () => {
    test("a picture fades in over a second and turns by 10 degrees", () => {
        const faded = run(
            withLayer(),
            { op: "key", id: "l1", at: 0, opacity: 0 },
            { op: "key", id: "l1", at: 1, opacity: 1, turn: 10 }
        );
        const place = { x: 0.5, y: 0.5, width: 0.4 };
        expect(layerOf(faded)?.track).toEqual([
            { atUs: 0, ...place, opacity: 0, turn: 0, ease: "smooth" },
            { atUs: SECOND, ...place, opacity: 1, turn: 10, ease: "smooth" },
        ]);
    });

    test("a key between two others keeps the movement that is there", () => {
        const moving = run(
            withText(),
            { op: "key", id: "t1", at: 1, x: 0.2, opacity: 0, ease: "linear" },
            { op: "key", id: "t1", at: 3, x: 0.6, opacity: 1, ease: "linear" },
            { op: "key", id: "t1", at: 2, turn: 5, ease: "linear" }
        );
        const [, middle, last] = textOf(moving)?.track ?? [];
        expect(middle).toMatchObject({ atUs: 2 * SECOND, x: expect.closeTo(0.4, 6), opacity: 0.5, turn: 5 });
        expect(last).toMatchObject({ x: 0.6, opacity: 1, turn: 0 });
    });

    test("a second near a key changes that key and keeps how it is reached", () => {
        const twice = run(
            withText(),
            { op: "key", id: "t1", at: 2, x: 0.2, ease: "cut" },
            { op: "key", id: "t1", at: 2.01, y: 0.9 }
        );
        expect(textOf(twice)?.track).toEqual([{ atUs: 2 * SECOND, x: 0.2, y: 0.9, ease: "cut" }]);
    });

    test("a zoom takes its scale and its aim, and an automatic one is the person's then", () => {
        const zoom = { id: "z1", startUs: 0, endUs: 4 * SECOND, scale: 1.5, origin: "auto", target: "canvas" };
        const [closer] = run(edit({ zooms: [zoom] }), { op: "key", id: "z1", at: 2, scale: 3, x: 0.2 }).zooms;
        expect(closer.track).toEqual([{ atUs: 2 * SECOND, scale: 3, x: 0.2, y: 0.5, ease: "smooth" }]);
        expect(closer.origin).toBeUndefined();
    });

    test("it refuses what the thing does not have, a second without it, and an unknown id", () => {
        expect(() => run(withText(), { op: "key", id: "t1", at: 2, width: 0.5 })).toThrow("a key of a text takes");
        expect(() => run(withText(), { op: "key", id: "t1", at: 9 })).toThrow("is there from 1 to 5 s");
        expect(() => run(withText(), { op: "key", id: "t9", at: 2 })).toThrow("no text, layer or zoom t9");
        const cutOut = withLayer({ kind: "video", source: "movie", behind: "person" });
        expect(() => run(cutOut, { op: "key", id: "l1", at: 1 })).toThrow("no place that keys could move");
    });
});

describe("the ops unkey and moveKey", () => {
    const moving = () =>
        run(withLayer(), { op: "key", id: "l1", at: 1, x: 0.2, opacity: 0.5 }, { op: "key", id: "l1", at: 3, x: 0.8 });

    test("one key goes, and with the last one the layer stays where that key had it", () => {
        const one = run(moving(), { op: "unkey", id: "l1", at: 3 });
        expect(layerOf(one)?.track).toHaveLength(1);
        const none = layerOf(run(one, { op: "unkey", id: "l1", at: 1 }));
        expect(none?.track).toBeUndefined();
        expect(none).toMatchObject({ x: 0.2, opacity: 0.5 });
        expect(() => run(moving(), { op: "unkey", id: "l1", at: 2 })).toThrow("its keys: 1, 3");
    });

    test("without a second all of them go", () => {
        const none = layerOf(run(moving(), { op: "unkey", id: "l1" }));
        expect(none).toMatchObject({ x: 0.2, opacity: 0.5 });
        expect(none?.track).toBeUndefined();
    });

    test("a key moves in time, passes another one, and never lands on it", () => {
        const later = run(moving(), { op: "moveKey", id: "l1", at: 1, to: 3.5 });
        expect(layerOf(later)?.track?.map((key) => [key.atUs / SECOND, key.x])).toEqual([
            [3, 0.8],
            [3.5, 0.2],
        ]);
        expect(() => run(moving(), { op: "moveKey", id: "l1", at: 1, to: 3 })).toThrow("has a key at 3 s already");
    });
});

describe("keys and the other ops", () => {
    const track = [
        { atUs: 0, x: 0.2, y: 0.5, width: 0.4, opacity: 0, turn: 0 },
        { atUs: 2 * SECOND, x: 0.6, y: 0.5, width: 0.4, opacity: 1, turn: 10 },
    ];

    test("a new place ends the movement of a layer, and a new opacity only the one of its opacity", () => {
        expect(layerOf(run(withLayer({ track }), { op: "layer", id: "l1", x: 0.1 }))?.track).toBeUndefined();
        const seen = layerOf(run(withLayer({ track }), { op: "layer", id: "l1", opacity: 0.7 }));
        expect(seen).toMatchObject({ opacity: 0.7 });
        expect(seen?.track?.map(({ x, opacity, turn }) => [x, opacity, turn])).toEqual([
            [0.2, undefined, 0],
            [0.6, undefined, 10],
        ]);
    });

    test("a text takes a turn and an opacity of its own, and gives them back", () => {
        const turned = run(withText(), { op: "setText", id: "t1", turn: 12, opacity: 0.4 });
        expect(textOf(turned)).toMatchObject({ turn: 12, opacity: 0.4 });
        const straight = textOf(run(turned, { op: "setText", id: "t1", turn: 0, opacity: 1 }));
        expect([straight?.turn, straight?.opacity]).toEqual([undefined, undefined]);
    });

    test("a thing that is moved in time takes its keys along, also a layer", () => {
        const later = layerOf(run(withLayer({ track }), { op: "retime", id: "l1", at: 5 }));
        expect(later).toMatchObject({ startUs: 5 * SECOND, endUs: 9 * SECOND });
        expect(later?.track?.map((key) => key.atUs / SECOND)).toEqual([5, 7]);
        const zoom = { id: "z1", startUs: 0, endUs: 2 * SECOND, track: [{ atUs: SECOND, scale: 2, x: 0.5, y: 0.5 }] };
        const moved = run(edit({ zooms: [zoom] }), { op: "retime", id: "z1", at: 6 }, { op: "duplicate", id: "z1" });
        expect(moved.zooms.map((item) => (item.track?.[0].atUs ?? 0) / SECOND)).toEqual([7, 9]);
    });

    test("a part of the movie that follows something keeps its seconds when its layer moves", () => {
        const followed = withLayer({ kind: "video", source: "movie", track });
        const later = layerOf(run(followed, { op: "layer", id: "l1", startUs: SECOND, endUs: 5 * SECOND }));
        expect(later?.track?.map((key) => key.atUs)).toEqual([0, 2 * SECOND]);
    });

    test("a zoom is made with its keys, and another strength without keys ends them", () => {
        const made = run(edit(), {
            op: "zoom",
            from: 1,
            to: 4,
            target: "canvas",
            track: [
                { at: 3, scale: 2.5, x: 0.7, y: 0.5, ease: "linear" },
                { at: 1.5, scale: 1.2, x: 0.5, y: 0.5 },
            ],
        });
        expect(made.zooms[0].track?.map((key) => key.atUs / SECOND)).toEqual([1.5, 3]);
        const [{ id }] = made.zooms;
        expect(run(made, { op: "setZoom", id, easeInMs: 100 }).zooms[0].track).toHaveLength(2);
        expect(run(made, { op: "setZoom", id, scale: 2 }).zooms[0].track).toBeUndefined();
        expect(run(made, { op: "setZoom", id, track: [] }).zooms[0].track).toBeUndefined();
    });

    test("an edit from before keys had more than a place reads the same", () => {
        const old = { track: [{ atUs: 0, x: 0, y: 0 }] };
        expect(textOf(withText(old))?.track).toEqual(old.track);
        expect(textOf(withText())).toEqual({ ...text, style: "plate" });
    });
});

describe("a layer's crop under its keys", () => {
    const crop = (x: number) => ({ x, y: 0, width: 0.5, height: 0.5 });
    const key = (atUs: number, x: number, more: object = {}) => ({
        atUs,
        x: 0.5,
        y: 0.5,
        width: 0.4,
        crop: crop(x),
        ...more,
    });
    const added = (ease: "cut" | "smooth") =>
        layerOf(
            run(withLayer({ track: [key(0, 0), key(2 * SECOND, 0.4, { ease })] }), {
                op: "key",
                id: "l1",
                at: 0.5,
                opacity: 0.5,
            })
        )?.track?.[1]?.crop?.x;

    test("a new key keeps the part that was shown there, as its ease says", () => {
        expect(added("cut")).toBe(0);
        expect(added("smooth")).toBeCloseTo(0.0625, 6);
    });

    test("a file in the place of a part of the movie does not keep what was cut out of the movie", () => {
        const project = edit({
            layers: {
                media: [
                    {
                        ...layer,
                        kind: "video",
                        source: "movie",
                        file: "a.mp4",
                        crop: crop(0),
                        track: [key(0, 0), key(2 * SECOND, 0.4)],
                    },
                ],
            },
        });
        const replaced = layerOf(run(project, { op: "layer", id: "l1", file: "other.mp4" }));
        expect(replaced?.crop).toBeUndefined();
        expect(replaced?.track?.map((item) => [item.x, item.crop])).toEqual([
            [0.5, undefined],
            [0.5, undefined],
        ]);
    });
});

describe("the second piece of a split text", () => {
    test("never takes the id of something that is there", () => {
        const project = edit({ texts: [text, { ...text, id: "t2", text: "Other" }] });

        for (const into of ["t1", "t2"]) {
            expect(() => run(project, { op: "splitText", id: "t1", at: 2, resume: 3, into })).toThrow("unused");
        }

        const split = run(project, { op: "splitText", id: "t1", at: 2, resume: 3, into: "t1-rest" });
        expect(split.texts?.map((item) => item.id)).toEqual(["t1", "t1-rest", "t2"]);
    });
});

describe("a speed of an op that was never parsed", () => {
    test("is refused by a replay and by a reset to parts, as a speed change refuses it", () => {
        const range = { fromUs: 0, toUs: SECOND };

        expect(() => run(edit(), { op: "speed", from: 0, to: 1, factor: 0, replayAt: 1 })).toThrow("speed takes");
        expect(() => run(edit(), { op: "reset", clips: [{ ...range, speed: 0 }] })).toThrow("speed takes");
        expect(() => run(edit(), { op: "reset", clips: [{ ...range, speed: Number.NaN }] })).toThrow("speed takes");
    });
});
