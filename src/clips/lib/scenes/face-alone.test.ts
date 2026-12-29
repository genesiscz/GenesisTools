import { describe, expect, test } from "bun:test";
import type { Box, Fact } from "../facts";
import { type LayoutSpan, planLayout } from "../layout";
import { contextWith, factsWith, heads, SOURCE, speech } from "../test-facts";
import { layOut } from "./arrange";
import { isSeenAt } from "./face-alone";
import { layoutRow, type PartBoxes } from "./layouts";
import { sceneSpans } from "./spans";

const { canvas: CANVAS } = contextWith();
const wishes = { faceHeight: null, swap: false, facePart: null, gamePart: null, alone: true };
type When = (sec: number) => boolean;
const always: When = () => true;
const never: When = () => false;

/** Somebody at a place: when he is there, and when his mouth moves. */
const person = (
    at: Box | ((sec: number) => Box),
    { there = always, speaks = never }: Record<string, When> = {}
): Fact[] =>
    heads(0, 30, typeof at === "function" ? at : () => at).flatMap((fact) =>
        fact.kind === "head" && there(fact.atSec)
            ? [{ ...fact, mouthOpen: speaks(fact.atSec) && Math.round(fact.atSec * 5) % 2 === 0 ? 0.8 : 0.2 }]
            : []
    );
const scene = (camera: Box): Fact => ({
    ...{ kind: "scene", fromSec: 0, toSec: 30, camera, overlays: [], sure: 0.95, ended: "clip-ended" },
});
const faceOf = (facts: Fact[]): LayoutSpan[] => {
    const file = factsWith(facts);
    return planLayout({
        ...{ facts: file, source: SOURCE, canvas: CANVAS, wishes },
        scenes: sceneSpans({ facts: file, frame: { source: SOURCE, canvas: CANVAS, best: null } }),
        may: { stack: () => true, head: () => true },
    });
};
/** Whether the picture at a second has the whole face in it. */
const shows = (spans: readonly LayoutSpan[], sec: number, face: Box): boolean => {
    const span = spans.find(({ fromSec, toSec }) => sec >= fromSec && sec < toSec);

    if (span?.kind !== "stack" || span.seam < 1) {
        return false;
    }

    const { x, width } = span.webcam;
    return face.x >= x - 0.002 && face.x + face.width <= x + width + 0.002;
};

describe("only the face, with two people in one small camera", () => {
    // As two streamers sit side by side in a corner: a tall crop holds one of them, and between them is the wall.
    const CAMERA: Box = { x: 0, y: 0.36, width: 0.25, height: 0.26 };
    const LEFT: Box = { x: 0.055, y: 0.45, width: 0.04, height: 0.065 };
    const RIGHT: Box = { x: 0.175, y: 0.45, width: 0.043, height: 0.074 };

    test("shows the larger one while nobody can tell who speaks, and never the wall between them", () => {
        const spans = faceOf([scene(CAMERA), ...person(LEFT), ...person(RIGHT)]);
        expect(spans).toHaveLength(1);
        expect(shows(spans, 15, RIGHT)).toBe(true);
        expect(shows(spans, 15, LEFT)).toBe(false);
    });

    test("goes to the one who speaks, and stays there while both are quiet", () => {
        const facts = [
            ...[scene(CAMERA), ...speech(0, "teď mluvím já."), ...speech(12, "a teď zase já k tomu.")],
            ...person(LEFT, { speaks: (sec) => sec >= 12 && sec < 16 }),
            ...person(RIGHT, { speaks: (sec) => sec < 3 }),
        ];
        const spans = faceOf(facts);
        expect(shows(spans, 1, RIGHT)).toBe(true);
        expect(shows(spans, 13, LEFT)).toBe(true);
        expect(shows(spans, 28, LEFT)).toBe(true);
        expect(spans).toHaveLength(2);
    });

    test("does the same when the layout is chosen for one scene", () => {
        const boxes: PartBoxes = { camera: CAMERA };
        const facts = factsWith([scene(CAMERA), ...person(LEFT), ...person(RIGHT)]);
        const span = { fromSec: 0, toSec: 30 };
        const shown = { row: layoutRow("camera-full"), boxes, byHand: new Set<never>(), values: {}, facts, span };
        expect(shows(layOut({ ...shown, source: SOURCE, canvas: CANVAS }), 15, RIGHT)).toBe(true);
    });
});

describe("only the face, with a camera for each of two people", () => {
    const LEFT_CAMERA: Box = { x: 0, y: 0.15, width: 0.47, height: 0.74 };
    const RIGHT_CAMERA: Box = { x: 0.53, y: 0.15, width: 0.47, height: 0.74 };
    const HERE: Box = { x: 0.62, y: 0.4, width: 0.14, height: 0.25 };
    const boxes: PartBoxes = { camera: LEFT_CAMERA, "camera-2": RIGHT_CAMERA };
    const laid = (facts: Fact[]) => {
        const shown = { row: layoutRow("camera-full"), boxes, byHand: new Set<never>(), values: {} };
        const span = { fromSec: 0, toSec: 30 };
        return layOut({ ...shown, facts: factsWith(facts), span, source: SOURCE, canvas: CANVAS });
    };

    test("shows the camera in which somebody sits", () => {
        const away: Box = { x: 0.1, y: 0.35, width: 0.13, height: 0.23 };
        const spans = laid([...person(HERE), ...person(away, { there: (sec) => sec > 24 })]);
        expect(shows(spans, 5, HERE)).toBe(true);
    });

    test("follows a head that moves to another place, with a cut", () => {
        const far: Box = { ...HERE, x: 0.82 };
        const spans = laid(person((sec) => (sec < 15 ? HERE : far)));
        expect(shows(spans, 5, HERE)).toBe(true);
        expect(shows(spans, 25, far)).toBe(true);
        expect(spans.length).toBeLessThanOrEqual(3);
    });

    test("knows at which second nobody is there", () => {
        const facts = factsWith(person(HERE, { there: (sec) => sec < 10 }));
        expect(isSeenAt(facts, boxes, 5)).toBe(true);
        expect(isSeenAt(facts, boxes, 20)).toBe(false);
    });
});

describe("a face alone that cannot be laid out", () => {
    const camera: Box = { x: 0, y: 0.15, width: 0.47, height: 0.74 };
    const face: Box = { x: 0.15, y: 0.4, width: 0.14, height: 0.25 };

    test("falls back to the picture of the camera when nobody is read often enough in any beat", () => {
        const sparse = person(face, { there: (sec) => Math.round(sec * 5) % 15 === 0 });
        const spans = layOut({
            row: layoutRow("camera-full"),
            boxes: { camera },
            byHand: new Set(),
            values: {},
            facts: factsWith(sparse),
            span: { fromSec: 0, toSec: 30 },
            source: SOURCE,
            canvas: CANVAS,
        });
        expect(spans.length).toBeGreaterThan(0);
    });

    test("a clip in which every stretch of that window is a pause of the game is laid out", () => {
        const window: Box = { x: 0.739, y: 0, width: 0.261, height: 0.314 };
        const head: Box = { x: 0.83, y: 0.1, width: 0.07, height: 0.13 };
        const paused: Fact = {
            kind: "scene",
            fromSec: 0,
            toSec: 30,
            camera: window,
            overlays: [],
            sure: 0.95,
            ended: "clip-ended",
            paused: true,
        };
        const facts = factsWith([paused, ...heads(0, 30, () => head)]);
        const spans = planLayout({
            facts,
            source: SOURCE,
            canvas: CANVAS,
            wishes: { ...wishes, facePart: head },
            may: { stack: () => true, head: () => true },
        });
        expect(spans.length).toBeGreaterThan(0);
    });
});
