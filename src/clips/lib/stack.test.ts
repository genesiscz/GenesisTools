import { describe, expect, test } from "bun:test";
import { punchIn } from "./effects/punch-in";
import type { Box, Fact, FactOf } from "./facts";
import { cutsLine, gameLines } from "./game-view";
import { planLayout, type Stack } from "./layout";
import { valueReader } from "./params";
import { overlap } from "./place-text";
import { SIZE } from "./scenes/pictures";
import { stackBetween } from "./stack";
import { barOf, barSpans, stillThings } from "./still-frames";
import { contextWith, factsWith, heads, SOURCE } from "./test-facts";
import { wideBanners } from "./wide-banner";

/** The numbers are those of real clips of one stream; the texts are invented. */
const CANVAS = { width: 1080, height: 1920 };
const WINDOW: Box = { x: 0.788, y: 0.141, width: 0.212, height: 0.219 };
const webcam = (fromSec = 0, toSec = 30): Fact => ({ kind: "webcam-box", fromSec, toSec, box: WINDOW, score: 1 });
const still = (box: Box): FactOf<"still"> => ({ kind: "still", fromSec: 0, toSec: 30, box });
const GOAL: Box = { x: 0, y: 0, width: 0.2875, height: 0.0778 };
const MAP: Box = { x: 0.0094, y: 0.8056, width: 0.1719, height: 0.1833 };
const line = (atSec: number, x: number, width: number, toSec = atSec): FactOf<"screen-text"> => ({
    kind: "screen-text",
    atSec,
    toSec,
    readings: Math.round(toSec - atSec) + 1,
    box: { x, y: 0.88, width, height: 0.04 },
    text: "somebody says something long",
});
/** The photo mode of the game draws a square picture between two blurred bars. */
const bars: Fact = { kind: "bars", fromSec: 0, toSec: 30, box: { x: 0.2219, y: 0, width: 0.5562, height: 1 } };
const stacksOf = (facts: Fact[], breathe = false): Stack[] =>
    planLayout({
        facts: factsWith(facts),
        source: SOURCE,
        canvas: CANVAS,
        may: { stack: () => true, head: () => true, breathe: () => breathe },
    }).flatMap((span) => (span.kind === "stack" ? [span] : []));
const isHalf = (box: Box, crop: Box) => {
    const inside =
        box.x >= crop.x &&
        box.x + box.width <= crop.x + crop.width &&
        box.y >= crop.y &&
        box.y + box.height <= crop.y + crop.height;
    return overlap(box, crop) && !inside;
};
/** Lips that move in the first twelve seconds, in a game that always moves. */
const talksFirst: Fact[] = [
    ...heads(0, 30, () => ({ x: 0.87, y: 0.2, width: 0.05, height: 0.09 })).map((fact, index) =>
        fact.kind === "head" && fact.atSec < 12 ? { ...fact, mouthOpen: index % 2 ? 0.4 : 0.1 } : fact
    ),
    ...Array.from({ length: 60 }, (_, index) => ({
        kind: "motion" as const,
        atSec: index / 2 + 0.25,
        columns: 16,
        cells: "05".repeat(144),
    })),
];

describe("the steady layout", () => {
    test("is one for the whole clip, also when another scene stands between", () => {
        const stacks = stacksOf([webcam(0, 10), webcam(16, 30), line(20, 0.225, 0.549)]);
        expect(stacks).toHaveLength(2);
        expect(stacks[1]).toEqual({ ...stacks[0], fromSec: 16, toSec: 30 });
    });

    test("a line of the game is whole, and the bars beside the picture stay out", () => {
        const [stack] = stacksOf([webcam(), bars, line(8.15, 0.225, 0.549, 10.15), line(0, 0.289, 0.424)]);
        expect(stack.game.x).toBeGreaterThanOrEqual(0.2219);
        expect(stack.game.x + stack.game.width).toBeLessThanOrEqual(0.7782);
        const facts = factsWith([webcam(), bars, line(8.15, 0.225, 0.549, 10.15)]);
        expect(cutsLine(stack.game, gameLines(facts, [WINDOW])[0])).toBe(false);
        expect(wideBanners({ facts, span: stack, source: SOURCE, canvas: CANVAS })).toEqual([]);
        // The game pays for it with a little height, and the face gets it.
        expect(stack.seam).toBeGreaterThan(0.4);
        expect(stacksOf([webcam()])[0].seam).toBe(0.36);
    });

    test("an overlay that stands still is whole or gone, in every phase of a moving layout too", () => {
        const facts = [webcam(), still(GOAL), still(MAP), ...talksFirst];
        const moving = stacksOf(facts, true);
        expect(moving.map((stack) => stack.large)).toEqual(["face", "game"]);

        for (const stack of [...stacksOf(facts), ...moving]) {
            expect([GOAL, MAP].filter((box) => isHalf(box, stack.game))).toEqual([]);
            expect(overlap(stack.game, WINDOW)).toBe(false);
            expect(stack.game.height).toBeGreaterThan(0.85);
        }
    });

    test("a text that is read all the time counts as an overlay before the new sensor ran", () => {
        const goal: Fact = { ...line(0, 0, 0.281, 29), box: { x: 0, y: 0.008, width: 0.281, height: 0.031 } };
        const [stack] = stacksOf([webcam(), goal]);
        expect(isHalf(goal.box, stack.game)).toBe(false);
    });

    test("the webcam half stays inside the window and shows the person", () => {
        const [stack] = stacksOf([webcam(), ...heads(0, 30, () => ({ x: 0.93, y: 0.2, width: 0.05, height: 0.09 }))]);
        expect(stack.webcam.x).toBeGreaterThan(WINDOW.x + 0.002);
        expect(stack.webcam.y).toBeGreaterThan(WINDOW.y + 0.002);
        expect(stack.webcam.y + stack.webcam.height).toBeLessThan(WINDOW.y + WINDOW.height - 0.002);
        expect(stack.webcam.x + stack.webcam.width).toBeCloseTo(1 - 0.0032, 3);
    });
});

describe("a line of the game that a large game half would cut", () => {
    const facts = (...lines: Fact[]) => [webcam(), ...talksFirst, ...lines];

    test("holds the wide phase when it follows the words", () => {
        const [face, game] = stacksOf(facts(line(13, 0.225, 0.549, 15)), true);
        const [without] = stacksOf(facts(), true);
        expect(without.toSec).toBeLessThan(13);
        expect(face.toSec).toBeGreaterThanOrEqual(16);
        expect(game.large).toBe("game");
    });

    test("stands whole in a strip when it is alone, so that the layout does not jump back and forth", () => {
        const late = factsWith(facts(line(22, 0.225, 0.549)));
        const stacks = stacksOf(late.facts, true);
        expect(stacks.map((stack) => stack.large)).toEqual(["face", "game"]);
        const strips = wideBanners({ facts: late, span: stacks[1], source: SOURCE, canvas: CANVAS });
        // The text is read once a second, so it can stand a second longer on both sides.
        expect(strips).toMatchObject([{ fromSec: 21, toSec: 23 }]);
        expect(strips[0].crop.x).toBeLessThan(0.225);
        expect(strips[0].crop.x + strips[0].crop.width).toBeGreaterThan(0.774);
        expect(strips[0].crop.height).toBeLessThan(0.1);
    });
});

test("a zoom of the whole picture ends before a line of the game, or is not made; one on the face needs neither", () => {
    const loud = Array.from({ length: 120 }, (_, index) => ({
        kind: "loudness" as const,
        atSec: index / 4,
        z: index >= 40 && index < 46 ? 6 : 0,
    }));
    const zoomOn = (target: { x: number; y: number } | null, lines: Fact[]) => {
        const facts = factsWith([webcam(), ...talksFirst, ...loud, ...lines]);
        const values = valueReader((id) => (id === "punch-in" && target ? [{ target }] : []));
        return punchIn.propose(facts, contextWith({ layout: stacksOf(facts.facts), values }))[0];
    };
    const zoomOf = (...lines: Fact[]) => zoomOn({ x: 0.5, y: 0.9 }, lines);
    expect(zoomOn(null, [line(11, 0.4, 0.2)]).ops).toMatchObject([{ op: "layerAdd", name: "Closer to the face" }]);
    const free = zoomOf();
    expect(free.toSec - free.atSec).toBeLessThanOrEqual(4);
    expect(free.ops).toMatchObject([{ op: "zoom", easeInMs: 450, easeOutMs: 700 }]);
    expect(free.ops[0].op === "zoom" ? free.ops[0].scale : 0).toBeLessThanOrEqual(1.25);
    expect(zoomOf(line(13, 0.4, 0.2)).toSec).toBe(12);
    expect(zoomOf(line(11, 0.4, 0.2))).toBeUndefined();
});

test("on its way the layout keeps both shapes and never leaves the two crops that it goes between", () => {
    const [from, to] = stacksOf([webcam(), still(GOAL), ...talksFirst], true);

    for (const share of [0, 0.25, 0.5, 0.75, 1]) {
        const { seam, game, webcam: face } = stackBetween({ from, to, share, source: SOURCE, canvas: CANVAS });
        const shape = ({ width, height }: Box) => (width * SOURCE.width) / (height * SOURCE.height);
        expect(shape(game)).toBeCloseTo(1080 / (1920 * (1 - seam)), 2);
        expect(shape(face)).toBeCloseTo(1080 / (1920 * seam), 2);
        expect(game.x + game.width).toBeLessThan(WINDOW.x);
        expect(face.x).toBeGreaterThan(WINDOW.x);
    }
});

describe("what stands still in the picture", () => {
    const { width: WIDTH, height: HEIGHT } = SIZE;
    const noise = (seed: number) => {
        let state = seed * 7919 + 1;
        return Uint8Array.from({ length: WIDTH * HEIGHT }, () => {
            state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
            return state >> 23;
        });
    };
    const drawn = (frame: Uint8Array, draw: (x: number, y: number) => number | undefined) =>
        frame.map((value, index) => draw(index % WIDTH, Math.floor(index / WIDTH)) ?? value);

    test("a frame that every picture has is found, and a scene that does not move says nothing", () => {
        const frames = Array.from({ length: 24 }, (_, second) =>
            drawn(noise(second + 1), (x, y) => {
                const inside = x >= 10 && x < 60 && y >= 140 && y < 170;
                return inside ? (x < 13 || x >= 57 || y < 143 || y >= 167 ? 250 : 20) : undefined;
            })
        );
        const [map, ...more] = stillThings(frames);
        expect(more).toEqual([]);
        expect(map.x).toBeCloseTo(10 / WIDTH, 1);
        expect(map.x + map.width).toBeCloseTo(60 / WIDTH, 1);
        expect(map.y).toBeCloseTo(140 / HEIGHT, 1);
        expect(stillThings(frames.slice(0, 4))).toEqual([]);
        expect(stillThings(Array.from({ length: 24 }, () => frames[0]))).toEqual([]);
    });

    test("two smooth bars at the same distance from both sides are bars, for as long as they stand there", () => {
        const narrow = (second: number) =>
            drawn(noise(second + 1), (x) => (x < 105 || x >= 375 ? 180 + Math.floor(x / 60) : undefined));
        const wide = (second: number) => noise(second + 50);
        const picture = (second: number) =>
            drawn(narrow(second), (x) => (x >= 105 && x < 375 ? 60 + (x % 5) * 6 : undefined));
        expect(barOf(picture(0))).toBe(105);
        expect(barOf(wide(0))).toBeNull();
        const frames = [...[0, 1, 2, 3, 4].map(picture), ...[5, 6, 7].map(wide)];
        expect(barSpans(frames, 8)).toMatchObject([{ fromSec: 0, toSec: 5, box: { x: 0.2208, width: 0.5584 } }]);
        // One bar alone is a wall of the game.
        const wall = drawn(picture(0), (x) => (x >= 368 ? 84 : undefined));
        expect(barOf(wall)).toBeNull();
    });
});
