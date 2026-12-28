import { describe, expect, test } from "bun:test";
import { planCamera } from "../camera-path";
import type { Box, Fact, FactOf } from "../facts";
import { type LayoutSpan, onCanvas, personsCutBy, planLayout } from "../layout";
import { openZones, textBox, textRoom } from "../place-text";
import { contextWith, factsWith, HEAD, heads, SOURCE, WEBCAM } from "../test-facts";
import { type PlacedPart, partsOf } from "./arrange";
import { partsWithPauses, pauseEnd, pauseFlags, pauseStart } from "./pauses";
import { acrossOf, personsIn } from "./persons";
import { SIZE } from "./pictures";
import { reachOf } from "./whole-heads";

const CANVAS = contextWith().canvas;
const FULL: Box = { x: 0, y: 0, width: 1, height: 1 };
/** What a 9:16 crop shows of the width of a 16:9 picture. */
const SHOWN = 0.3164;
const scene = (camera: Box, more: Partial<FactOf<"scene">> = {}): Fact => ({
    kind: "scene",
    fromSec: 0,
    toSec: 30,
    camera,
    overlays: [],
    sure: 0.95,
    ended: "clip-ended",
    ...more,
});
/** A streamer who fills the picture and leans from side to side: his face, and his head with cap and headphones. */
const leaning = (face: number, whole: number): Fact[] =>
    heads(0, 30, (sec) => ({ x: 0.5 + 0.04 * Math.sin(sec) - face / 2, y: 0.3, width: face, height: face * 1.9 })).map(
        (fact) =>
            fact.kind === "head" ? { ...fact, whole: { x: fact.box.x + (face - whole) / 2, width: whole } } : fact
    );
const layoutOf = (facts: Fact[], alone = false, asked = false) =>
    planLayout({
        facts: factsWith(facts),
        source: SOURCE,
        canvas: CANVAS,
        wishes: { faceHeight: null, swap: false, facePart: null, gamePart: null, alone, asked },
        may: { stack: () => true, head: () => true },
    });

describe("the room for a head", () => {
    test("a head that is as wide as the picture gets a wider one that stands still and cuts nothing", () => {
        const facts = [scene(FULL), ...leaning(0.223, 0.3)];
        const [span, ...more] = layoutOf(facts);
        expect(more).toEqual([]);
        expect(span).toMatchObject({ kind: "parts", layout: "camera-wide", fromSec: 0, toSec: 30 });
        const camera = partsOf(span).findLast(({ part }) => part === "camera");
        const { x, width } = camera?.source ?? FULL;
        // As high as the words above and below it allow, and no wider than that needs.
        expect(camera?.canvas.height).toBeGreaterThan(0.44);
        expect(camera?.canvas.height).toBeLessThanOrEqual(0.5);

        for (const fact of facts) {
            const head = fact.kind === "head" ? acrossOf(fact) : null;
            expect(head ? head.x - head.width / 2 : x).toBeGreaterThanOrEqual(x - 0.03);
            expect(head ? head.x + head.width / 2 : x).toBeLessThanOrEqual(x + width + 0.03);
        }

        const [above, below] = partsOf(span).filter(({ role }) => role === "backdrop");
        expect(above).toMatchObject({ source: { x: 0, width: 1 }, canvas: { x: 0, y: 0, width: 1 } });
        expect(below.canvas.y + below.canvas.height).toBeCloseTo(1, 3);
    });

    test("a smaller head fills the picture, and so does the wide one when a person wants only the face", () => {
        expect(layoutOf([scene(FULL), ...leaning(0.13, 0.18)])).toMatchObject([{ kind: "head" }]);
        expect(layoutOf([scene(FULL), ...leaning(0.223, 0.3)], true)).toMatchObject([{ kind: "head" }]);
    });

    test("the camera goes to the middle of the head and not of a turned face", () => {
        const face = { x: 0.4, y: 0.3, width: 0.12, height: 0.22 };
        const turned = heads(0, 10, () => face).map((fact) => (fact.kind === "head" ? { ...fact, yaw: 40 } : fact));
        const [key, ...more] =
            planCamera({ facts: factsWith(turned), shown: SHOWN, spans: [{ kind: "head", fromSec: 0, toSec: 30 }] })
                ?.keys ?? [];
        expect(more).toEqual([]);
        expect(key.x).toBeCloseTo(0.433, 2);
    });

    test("the cut-out gives the head with its headphones and not with the shoulders", () => {
        const mask = new Uint8Array(SIZE.width * SIZE.height);
        const fill = (from: number, to: number, top: number, bottom: number) => {
            for (let y = top; y < bottom; y++) {
                mask.fill(255, y * SIZE.width + from, y * SIZE.width + to);
            }
        };
        fill(200, 280, 40, 170);
        fill(185, 200, 90, 130);
        fill(280, 295, 90, 130);
        fill(100, 380, 170, 270);
        const face = { x: 210 / SIZE.width, y: 80 / SIZE.height, width: 60 / SIZE.width, height: 80 / SIZE.height };
        const reach = reachOf(mask, face);
        expect((reach?.x ?? 0) * SIZE.width).toBeCloseTo(185, 0);
        expect((reach?.width ?? 0) * SIZE.width).toBeCloseTo(110, 0);
        expect(reachOf(new Uint8Array(mask.length), face)).toBeNull();
    });
});

describe("everybody in the camera", () => {
    /** A camera in a corner with two people in it, as wide as the camera is. */
    const pair = (secs: { guest: (sec: number) => boolean }): Fact[] =>
        heads(0, 30, () => ({ x: 0.76, y: 0.1, width: 0.04, height: 0.08 })).concat(
            heads(0, 30, () => ({ x: 0.93, y: 0.1, width: 0.04, height: 0.08 })).filter(
                (fact) => fact.kind === "head" && secs.guest(fact.atSec)
            )
        );
    const CAMERA = { x: 0.75, y: 0, width: 0.25, height: 0.25 };
    const always = pair({ guest: () => true });
    const cutIn = (facts: Fact[], span: LayoutSpan) => personsCutBy(factsWith(facts), span, CAMERA);

    test("is known when he is there for most of the time, and somebody who looks in is not", () => {
        const personsOf = (guest: (sec: number) => boolean) =>
            personsIn(factsWith(pair({ guest })), { fromSec: 0, toSec: 30 }, CAMERA).length;
        expect([personsOf(() => true), personsOf((sec) => sec < 20), personsOf((sec) => sec < 5)]).toEqual([2, 2, 1]);
    });

    test("stays in the camera above the game, which gets lower for them", () => {
        const [span] = layoutOf([scene(CAMERA), ...always]);
        expect(span).toMatchObject({ kind: "stack" });
        expect(cutIn(always, span)).toBe(0);
        expect(span.kind === "stack" ? span.seam : 1).toBeLessThan(0.36);
    });

    test("is found missing by the check, also when he is tiny in the whole picture above", () => {
        const at = { x: 0, y: 0, width: 1, height: 0.5 };
        const parts: PlacedPart[] = [
            { part: "picture", source: FULL, canvas: at, shape: "rect" },
            { part: "camera", source: { ...CAMERA, x: 0.82, width: 0.11 }, canvas: { ...at, y: 0.5 }, shape: "rect" },
        ];
        const span: LayoutSpan = { kind: "parts", fromSec: 0, toSec: 30, layout: "watching", parts };
        expect(cutIn(always, span)).toBe(2);
        const whole = [parts[0], { ...parts[1], source: CAMERA }];
        expect(cutIn(always, { ...span, parts: whole })).toBe(0);
        const seen = onCanvas({
            box: { x: 0.95, y: 0.1, width: 0.04, height: 0.08 },
            span,
            source: SOURCE,
            canvas: contextWith().canvas,
        });
        expect(seen.x + seen.width).toBeLessThanOrEqual(1);
    });

    test("is kept also when a board of the game asks for the layout that would cut him", () => {
        const board = [0.05, 0.25, 0.45, 0.65, 0.85].map(
            (y, index): Fact => ({
                kind: "screen-text",
                atSec: 10 + index * 0.1,
                toSec: 20,
                box: { x: 0.02, y, width: 0.66, height: 0.04 },
                text: `line ${index}`,
            })
        );
        const facts = [scene(CAMERA), ...always, ...board];
        const alone = layoutOf([scene(CAMERA), ...pair({ guest: () => false }), ...board])[0];
        expect(alone).toMatchObject({ kind: "parts", layout: "watching" });
        // A person who clicked on "Face on top" gets the face on top, and the board is cut.
        const asked = layoutOf([scene(CAMERA), ...pair({ guest: () => false }), ...board], false, true)[0];
        expect(asked).toMatchObject({ kind: "stack", layout: "split" });
        expect(asked).not.toHaveProperty("swapped");
        expect(cutIn(always, layoutOf(facts)[0])).toBe(0);
    });

    test("one who is alone and leans far out does not take the game out of the picture", () => {
        const leans = heads(0, 30, (sec) => ({ x: sec % 6 < 1 ? 0.95 : 0.86, y: 0.1, width: 0.05, height: 0.1 }));
        const [span] = layoutOf([scene(CAMERA), ...leans]);
        const shown =
            span.kind === "stack" ? ["game"] : span.kind === "parts" ? span.parts.map(({ part }) => part) : [];
        expect(shown.some((part) => part !== "camera")).toBe(true);
    });

    test("two people on the full camera who stand far apart get a wide picture when one is often away", () => {
        const far = [0.2, 0.7].flatMap((x) =>
            heads(0, 30, () => ({ x, y: 0.3, width: 0.1, height: 0.2 })).filter(
                (fact) => fact.kind === "head" && (x < 0.5 || fact.atSec < 18)
            )
        );
        const [span] = layoutOf([scene(FULL), ...far]);
        expect(span).toMatchObject({ kind: "parts", layout: "camera-wide" });
        expect(personsCutBy(factsWith(far), span, FULL)).toBe(0);
    });
});

describe("a game on pause", () => {
    const picture = (value: (x: number, y: number) => number) =>
        Uint8Array.from({ length: SIZE.width * SIZE.height }, (_, index) =>
            value(index % SIZE.width, Math.floor(index / SIZE.width))
        );

    const blur = (at: number) => picture((x, y) => 60 + 40 * Math.sin((x + at) / 30) * Math.cos(y / 25));
    /** As few edges as a menu leaves, but one of them is sharp: a shirt in green water. */
    const water = picture((x, y) => 60 + 40 * Math.sin(x / 30) * Math.cos(y / 25) + (x > 200 && y > 120 ? 30 : 0));
    const STEP_SEC = 0.2;
    const areAll = (flags: readonly boolean[], value: boolean) => flags.every((flag) => flag === value);
    const flagsOf = (at: (index: number) => Uint8Array, count = 15) =>
        pauseFlags(
            Array.from({ length: count }, (_, index) => at(index)),
            WEBCAM,
            STEP_SEC
        );

    test("is proven by a black or a blurred picture in which nothing moves", () => {
        expect(
            areAll(
                flagsOf(() => blur(0)),
                true
            )
        ).toBe(true);
        expect(
            areAll(
                flagsOf(() => picture(() => 31)),
                true
            )
        ).toBe(true);
        expect(
            areAll(
                flagsOf(() => blur(0), 6),
                false
            )
        ).toBe(true);
    });

    test("is not proven when something moves, however slowly, or when the picture is sharp", () => {
        expect(
            areAll(
                flagsOf((index) => blur(index)),
                false
            )
        ).toBe(true);
        expect(
            areAll(
                flagsOf(() => water),
                false
            )
        ).toBe(true);
        expect(
            areAll(
                flagsOf(() => picture(() => 200)),
                false
            )
        ).toBe(true);
        // A street at night in which nobody moves.
        const night = picture((x, y) => (x * 7 + y * 3) % 9);
        expect(
            areAll(
                flagsOf(() => night),
                false
            )
        ).toBe(true);
    });

    test("begins with the first frame that stands still, and ends with the first one that moves", () => {
        const [game, menu] = [water, blur(0)];
        expect(pauseStart([game, game, menu, menu, menu], WEBCAM)).toBe(2);
        expect(pauseEnd([menu, menu, game, menu, game], WEBCAM)).toBe(2);
        expect(pauseEnd([menu, menu, blur(12)], WEBCAM)).toBe(2);
    });

    test("is a stretch of its own from three seconds on, and never takes a piece of the game with it", () => {
        const flags = (text: string) => [...text].map((sign) => sign === "p");
        const partsOfClip = (text: string) =>
            partsWithPauses({ fromSec: 10, toSec: 10 + text.length }, flags(text), 1).map(({ toSec, paused }) => [
                toSec,
                paused,
            ]);
        expect(partsOfClip("ggggpppppggg")).toEqual([
            [14, false],
            [19, true],
            [22, false],
        ]);
        expect(partsOfClip("ggggppppgpppppgggg")).toEqual([
            [19, false],
            [24, true],
            [28, false],
        ]);
        expect(partsOfClip("ggggppgggg")).toEqual([[20, false]]);
        expect(partsOfClip("pppppppp")).toEqual([[18, true]]);
    });

    test("gives the camera all of the picture until the game goes on, with a hard change", () => {
        const facts = [
            scene(WEBCAM, { toSec: 8, ended: "game-paused" }),
            scene(WEBCAM, { fromSec: 8, toSec: 22, paused: true, ended: "game-went-on" }),
            scene(WEBCAM, { fromSec: 22 }),
            ...heads(0, 30, () => HEAD),
        ];
        const [before, pause, after, ...more] = layoutOf(facts);
        expect(more).toEqual([]);
        expect(pause).toMatchObject({ kind: "parts", layout: "camera-wide", fromSec: 8, toSec: 22, paused: true });
        expect(before).toMatchObject({ kind: "stack", toSec: 8 });
        expect({ ...after, fromSec: 0, toSec: 8 }).toEqual({ ...before, fromSec: 0 });
    });
});

describe("the background beside a face with room", () => {
    const shape = { text: "tohle fakt nejde", size: 0.084, style: "plain" as const, block: { width: 0.62 } };
    const during = { fromSec: 2, toSec: 3 };

    test("has the words of the clip below the picture and the hook above it, and neither covers the picture", () => {
        const facts = factsWith([scene(FULL), ...leaning(0.223, 0.3)]);
        const layout = layoutOf(facts.facts);
        const picture = partsOf(layout[0]).find(({ role }) => !role)?.canvas ?? FULL;
        const room = textRoom({ facts, context: contextWith({ layout }) });
        const [caption, hook] = [0.72, 0.16].map((y) => room.open(shape, { x: 0.5, y }, during));
        const boxOf = (place: typeof caption) => textBox(shape, place ?? { x: 0, y: 0 });
        expect(boxOf(caption).y).toBeGreaterThan(picture.y + picture.height);
        expect(boxOf(caption).y + boxOf(caption).height).toBeLessThan(0.84);
        expect(boxOf(hook).y).toBeGreaterThan(0.05);
        expect(boxOf(hook).y + boxOf(hook).height).toBeLessThan(picture.y);
        expect(openZones({ kind: "head", fromSec: 0, toSec: 30 })).toBeNull();
    });

    test("a text of the stream that the window cuts is covered, unless the head is there", () => {
        const goal: Fact = { kind: "still", fromSec: 0, toSec: 30, box: { x: 0, y: 0.02, width: 0.36, height: 0.05 } };
        const high = leaning(0.223, 0.3).map((fact) =>
            fact.kind === "head" ? { ...fact, box: { ...fact.box, y: 0.1 } } : fact
        );
        const low = leaning(0.223, 0.3).map((fact) =>
            fact.kind === "head" ? { ...fact, box: { ...fact.box, y: 0.34 } } : fact
        );
        const coversOf = (facts: Fact[]) =>
            partsOf(layoutOf([scene(FULL), goal, ...facts])[0]).filter(({ role }) => role === "cover");
        const tops: Fact = { kind: "matte", fromSec: 0, toSec: 30, box: FULL, score: 1, tops: [{ atSec: 1, y: 0.03 }] };
        expect(coversOf([...low, tops])).toHaveLength(1);
        expect(coversOf(high)).toEqual([]);
    });
});
