import { describe, expect, test } from "bun:test";
import { planCamera } from "../camera-path";
import type { Box, Fact, FactOf } from "../facts";
import { type LayoutSpan, onCanvas, personsCutBy, planLayout } from "../layout";
import { openZones, textBox, textRoom } from "../place-text";
import { contextWith, factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../test-facts";
import { arrange, type PlacedPart, partsOf, placedOn } from "./arrange";
import { closerCamera } from "./camera-closer";
import { cutTexts, roomFor } from "./head-room";
import { layoutRow } from "./layouts";
import { partsWithPauses, pauseEnd, pauseFlags, pauseStart } from "./pauses";
import { acrossOf, personsIn } from "./persons";
import { SIZE } from "./pictures";
import { sceneSpans } from "./spans";
import { planSquare } from "./square-plan";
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

describe("a camera that fills a wide picture", () => {
    const line = (x: number, y: number, width: number): Extract<Fact, { kind: "screen-text" }> => ({
        kind: "screen-text",
        atSec: 0,
        toSec: 29,
        readings: 30,
        box: { x, y, width, height: 0.02 },
        text: "alice 500",
    });
    // A list of names at the top left and a bar along the bottom, as a stream writes them.
    // The bar rotates its names, so no one line of it stands for long.
    const bar = [0, 10, 20].map((atSec): Fact => ({ ...line(0.02, 0.94, 0.4), atSec, toSec: atSec + 9, readings: 9 }));
    const chrome = [line(0.01, 0.03, 0.16), line(0.01, 0.12, 0.17), ...bar];
    const personAt = (x: number) => heads(0, 30, () => ({ x, y: 0.3, width: 0.13, height: 0.26 }));
    const planned = (facts: Fact[]) =>
        arrange({
            row: layoutRow("as-streamed"),
            boxes: { camera: FULL },
            byHand: new Set(),
            values: {},
            facts: factsWith(facts),
            span: { fromSec: 0, toSec: 30 },
            source: SOURCE,
            canvas: { width: 1920, height: 1080 },
            cutOut: false,
        });

    test("comes closer between the list and the bar, with both heads whole", () => {
        const span = planned([...chrome, ...personAt(0.2), ...personAt(0.6)]);
        const crop = partsOf(span)[0]?.source ?? FULL;
        expect(crop.y).toBeGreaterThan(0.14);
        expect(crop.y + crop.height).toBeLessThan(0.93);
        expect(crop.width).toBeCloseTo(crop.height, 2);
        expect(crop.x).toBeLessThanOrEqual(0.2);
        expect(crop.x + crop.width).toBeGreaterThanOrEqual(0.73);
    });

    test("stays as it was streamed and says why where a closer window would cut a head", () => {
        const span = planned([...chrome, ...personAt(0.03), ...personAt(0.84)]);
        expect(span).toMatchObject({ kind: "source", layout: "as-streamed" });
        expect(span.kind === "source" && span.why).toContain("would cut a head");
    });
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
            planCamera({
                facts: factsWith(turned),
                shown: SHOWN,
                // A camera that follows the face holds the nose, so this is about the calm one.
                spans: [
                    {
                        kind: "head",
                        fromSec: 0,
                        toSec: 30,
                        view: { closer: 1, aside: 0, follow: "calm", y: 0.5 },
                    },
                ],
            })?.keys ?? [];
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

describe("the window of a camera", () => {
    const whole = { x: 0, y: 0, width: 1, height: 1 };
    const span = { fromSec: 0, toSec: 30 };
    const roomOf = (facts: Fact[], box: Box) =>
        roomFor({ facts: factsWith(facts), span, box, source: SOURCE, canvas: CANVAS });
    const still = (box: Box): Fact => ({ kind: "still", ...span, box });

    test("a head that leans out of the camera does not make the window the whole camera", () => {
        const camera = { x: 0.2, y: 0, width: 0.8, height: 1 };
        const atEdge = heads(0, 30, () => ({ x: 0.9, y: 0.3, width: 0.1, height: 0.2 }));
        expect(roomOf(atEdge, camera).width).toBeLessThan(camera.width);
    });

    test("a face on the wall behind him does not widen it", () => {
        const facts = [
            ...heads(0, 30, () => ({ x: 0.5, y: 0.3, width: 0.1, height: 0.2 })),
            ...heads(0, 30, () => ({ x: 0.05, y: 0.3, width: 0.03, height: 0.05 })),
        ];
        expect(roomOf(facts, whole).width).toBeLessThan(0.7);
    });

    test("the head in another camera does not keep the texts above the head of this one", () => {
        const lower = { x: 0, y: 0.5, width: 1, height: 0.5 };
        const facts = [
            ...heads(0, 30, () => ({ x: 0.45, y: 0.75, width: 0.08, height: 0.15 })),
            ...heads(0, 30, () => ({ x: 0.45, y: 0.05, width: 0.08, height: 0.15 })),
            still({ x: 0, y: 0.5, width: 0.36, height: 0.05 }),
        ];
        expect(roomOf(facts, lower).y).toBeGreaterThan(0.5);
    });

    test("one cover for two texts reaches as far down as the taller one", () => {
        const facts = factsWith([
            still({ x: 0.2, y: 0.02, width: 0.15, height: 0.1 }),
            still({ x: 0.36, y: 0.05, width: 0.29, height: 0.02 }),
        ]);
        const window = { x: 0.3, y: 0, width: 0.3, height: 1 };
        const [cover, ...more] = cutTexts({ facts, span, box: whole, window });
        expect(more).toEqual([]);
        expect(cover.y + cover.height).toBeCloseTo(0.132, 3);
    });

    const line = (y: number, atSec: number, toSec: number): Fact => ({
        kind: "screen-text",
        atSec,
        toSec,
        readings: toSec - atSec + 1,
        box: { x: 0.02, y, width: 0.3, height: 0.02 },
        text: "alice 500",
    });
    const middle = heads(0, 30, () => ({ x: 0.45, y: 0.3, width: 0.1, height: 0.2 }));

    test("comes closer past the bar of this stretch, not past one that stood higher before it", () => {
        const facts = factsWith([line(0.9, 0, 2), line(0.97, 10, 29), ...middle]);
        const closer = closerCamera({ facts, span: { fromSec: 10, toSec: 30 }, source: SOURCE, aspect: 9 / 16 });
        const crop = closer && "crop" in closer ? closer.crop : null;
        expect((crop?.y ?? 0) + (crop?.height ?? 0)).toBeCloseTo(0.945, 3);
    });

    test("a crop of the whole width that cuts height is shown, not thrown away", () => {
        const stack = arrange({
            row: layoutRow("as-streamed"),
            boxes: { camera: whole },
            byHand: new Set(),
            values: {},
            facts: factsWith([line(0.048, 0, 29), line(0.875, 0, 29), ...middle]),
            span,
            source: { width: 1440, height: 1080 },
            canvas: { width: 1920, height: 1080 },
        });
        expect(partsOf(stack)[0]?.source).toMatchObject({ width: 1, height: 0.75 });
    });
});

describe("what stays free of a text", () => {
    const stack = {
        kind: "stack" as const,
        fromSec: 0,
        toSec: 30,
        seam: 0.41,
        webcam: { x: 0.67, y: 0.75, width: 0.19, height: 0.25 },
        game: { x: 0.137, y: 0, width: 0.536, height: 1 },
    };
    const during = { fromSec: 2, toSec: 6 };

    test("a caption of the source that stands in the game is kept off", () => {
        const caption = { x: 0.3, y: 0.56, width: 0.2, height: 0.04 };
        const said = speech(2, "dneska konečně vyhrajeme celou tuhle partii kluci moji");
        const lines = [2, 3, 4].map((atSec, i): Fact => {
            const text = ["dneska konečně", "vyhrajeme celou", "tuhle partii"][i] ?? "";
            return { kind: "screen-text", atSec, text, box: caption };
        });
        const context = contextWith({ layout: [stack] });
        const at = placedOn(partsOf(stack), caption) ?? FULL;

        expect(textRoom({ facts: factsWith(said), context }).placeBox([at], during)).toEqual(at);
        expect(textRoom({ facts: factsWith([...said, ...lines]), context }).placeBox([at], during)).toBeUndefined();
    });

    test("his window is kept off while his face is not found, also by a caller that may cover other faces", () => {
        const camera: PlacedPart = {
            part: "camera",
            source: WEBCAM,
            canvas: { x: 0, y: 0, width: 1, height: 0.3 },
            shape: "rect",
        };
        const context = contextWith({
            layout: [{ kind: "parts", fromSec: 0, toSec: 30, parts: [camera] } as LayoutSpan],
        });
        const at = { x: 0.3, y: 0.15, width: 0.4, height: 0.05 };

        expect(textRoom({ facts: factsWith([]), context }).placeBox([at], during)).toBeUndefined();
    });
});

describe("a square picture, whose face window is wide and low", () => {
    const square = { width: 1080, height: 1080 };
    /** A face in a window at the lower right. Hair and headphones end 0.7 of its height above it. */
    const planned = (camera: Box, face: Box, chosen?: number) => {
        const facts = factsWith([scene(camera), ...heads(0, 30, () => face)]);
        const scenes = sceneSpans({ facts, frame: { source: SOURCE, canvas: square, best: null } }).map((item) =>
            chosen === undefined ? item : { ...item, layout: "split" as const, values: { height: chosen } }
        );
        const [span] = planSquare({ facts, source: SOURCE, canvas: square, scenes, may: () => true });
        const part = partsOf(span).find(({ part }) => part === "camera");
        return { layout: span.kind === "parts" ? span.layout : null, part };
    };
    const shows = (part: PlacedPart | undefined, face: Box, camera: Box) => {
        expect(part?.source.y).toBeLessThanOrEqual(Math.max(camera.y, face.y - 0.7 * face.height) + 0.015);
        expect((part?.source.y ?? 0) + (part?.source.height ?? 0)).toBeGreaterThanOrEqual(face.y + face.height - 0.015);
    };

    test("gives the face more of the height until the head is whole", () => {
        const camera = { x: 0.7, y: 0.6, width: 0.3, height: 0.4 };
        const face = { x: 0.82, y: 0.73, width: 0.07, height: 0.165 };
        const { layout, part } = planned(camera, face);
        expect(layout).toBe("split");
        expect(part?.canvas.height).toBeGreaterThan(0.5);
        expect(part?.canvas.height).toBeLessThanOrEqual(0.6);
        shows(part, face, camera);
    });

    test("shows the face alone when no seam has the height for the head", () => {
        const camera = { x: 0.7, y: 0.55, width: 0.3, height: 0.45 };
        const face = { x: 0.82, y: 0.72, width: 0.07, height: 0.22 };
        const { layout, part } = planned(camera, face);
        expect(layout).toBe("camera-full");
        shows(part, face, camera);
    });

    test("keeps the height that a person chose", () => {
        const camera = { x: 0.7, y: 0.6, width: 0.3, height: 0.4 };
        const { layout, part } = planned(camera, { x: 0.82, y: 0.73, width: 0.07, height: 0.165 }, 0.4);
        expect(layout).toBe("split");
        expect(part?.canvas.height).toBeCloseTo(0.4, 3);
    });
});
