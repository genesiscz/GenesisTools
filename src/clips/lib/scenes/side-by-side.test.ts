import { describe, expect, test } from "bun:test";
import { propose } from "../director";
import { punchIn } from "../effects/punch-in";
import type { Box, Fact, FactOf } from "../facts";
import { factsOf } from "../facts";
import { type LayoutSpan, onCanvas, planLayout } from "../layout";
import { OWNERS_LOOK } from "../look";
import type { Proposal } from "../proposals";
import { setStage } from "../stage";
import { contextWith, factsWith, heads, of, SOURCE, speech } from "../test-facts";
import { partsOf } from "./arrange";
import type { LayoutId } from "./layouts";
import { pairIn, peopleFound, sideAbove } from "./side-by-side";
import { sceneSpans } from "./spans";
import { shotsOf } from "./speaker";

const { canvas: CANVAS } = contextWith();
const FULL: Box = { x: 0, y: 0, width: 1, height: 1 };
const CORNER: Box = { x: 0.75, y: 0, width: 0.25, height: 0.25 };
const LEFT: Box = { x: 0.22, y: 0.3, width: 0.1, height: 0.22 };
const RIGHT: Box = { x: 0.68, y: 0.32, width: 0.1, height: 0.22 };
const MIDDLE: Box = { x: 0.45, y: 0.3, width: 0.1, height: 0.22 };

const scene = (camera: Box = FULL, more: Partial<FactOf<"scene">> = {}): Fact => ({
    kind: "scene",
    fromSec: 0,
    toSec: 30,
    camera,
    overlays: [],
    sure: 0.95,
    ended: "clip-ended",
    ...more,
});
type When = (sec: number) => boolean;
const always: When = () => true;
const never: When = () => false;
/** Somebody at a place: when he is there, when he speaks, and when he throws his head around. */
const person = (box: Box, { there = always, speaks = never, reacts = never }: Record<string, When> = {}): Fact[] =>
    heads(0, 30, (sec) => (reacts(sec) ? { ...box, y: box.y + (Math.round(sec * 5) % 2) * 0.08 } : box)).flatMap(
        (fact) =>
            fact.kind === "head" && there(fact.atSec)
                ? [{ ...fact, mouthOpen: speaks(fact.atSec) && Math.round(fact.atSec * 5) % 2 === 0 ? 0.8 : 0.2 }]
                : []
    );
const small = (box: Box, camera: Box): Box => ({
    x: camera.x + box.x * camera.width,
    y: camera.y + box.y * camera.height,
    width: box.width * camera.width,
    height: box.height * camera.height,
});
const best = { fromSec: 20, toSec: 21, peakSec: 20, score: 1 };
const frame = { source: SOURCE, canvas: CANVAS, best };
const layoutOf = (facts: Fact[], chosen?: LayoutId): LayoutSpan[] => {
    const file = factsWith(facts);
    const choices = chosen ? [{ fromSec: 0, toSec: 30, layout: chosen }] : [];
    return planLayout({
        facts: file,
        source: SOURCE,
        canvas: CANVAS,
        scenes: sceneSpans({ facts: file, frame, choices }),
        may: { stack: () => true, head: () => true },
    });
};
const middleOfPart = (span: LayoutSpan, index: number) => {
    const { x, width } = partsOf(span)[index].source;
    return x + width / 2;
};

describe("two people in one camera", () => {
    test("get a half each, at least 1.6 times as large as together, and neither shows the head of the other", () => {
        const [span, ...more] = layoutOf([scene(), ...person(LEFT), ...person(RIGHT)]);
        expect(more).toEqual([]);
        expect(span).toMatchObject({ kind: "parts", layout: "two-people", fromSec: 0, toSec: 30 });
        const [above, below] = partsOf(span);
        expect([above.canvas, below.canvas]).toMatchObject([
            { y: 0, height: 0.5 },
            { y: 0.5, height: 0.5 },
        ]);
        expect(above.source.x).toBeLessThan(LEFT.x);
        expect(above.source.x + above.source.width).toBeLessThan(RIGHT.x);
        expect(below.source.x).toBeGreaterThan(LEFT.x + LEFT.width);
        const wide = layoutOf([scene(), ...person(LEFT), ...person(RIGHT)], "camera-wide");
        const together = partsOf(wide[0]).findLast(({ role }) => !role)?.source.width ?? 0;
        expect(together / above.source.width).toBeGreaterThanOrEqual(1.6);
    });

    test("one who falls under the table for some seconds keeps his half, and one who only looks in gets none", () => {
        const guest = (there: When) => layoutOf([scene(), ...person(LEFT), ...person(RIGHT, { there })])[0];
        const falls = guest((sec) => sec < 16 || sec > 23);
        expect(falls).toMatchObject({ layout: "two-people", toSec: 30 });
        expect(partsOf(falls)).toHaveLength(2);
        // His head is out of the picture half of the time, and he is back each time.
        expect(guest((sec) => sec % 12 < 6)).toMatchObject({ layout: "two-people" });
        expect(guest((sec) => sec % 12 < 2)).not.toMatchObject({ layout: "two-people" });
        expect(guest((sec) => sec < 17)).toMatchObject({ layout: "camera-wide" });
        expect(guest((sec) => sec < 5)).not.toMatchObject({ layout: "two-people" });
    });

    test("the one who reacts at the best moment stands above, and the left one when both or none do", () => {
        const reacts: When = (sec) => sec > 19 && sec < 23;
        const above = (left: When, right: When) =>
            middleOfPart(
                layoutOf([scene(), ...person(LEFT, { reacts: left }), ...person(RIGHT, { reacts: right })])[0],
                0
            );
        expect(above(never, reacts)).toBeGreaterThan(0.5);
        expect(above(reacts, never)).toBeLessThan(0.5);
        expect(above(reacts, reacts)).toBeLessThan(0.5);
        expect(above(never, never)).toBeLessThan(0.5);
        // A reaction somewhere else in the clip is not what it is about.
        expect(above(never, (sec) => sec < 5)).toBeLessThan(0.5);
    });

    test("of three the two who do something are shown, and all of them when nobody can tell", () => {
        const three = (middle: When) =>
            layoutOf([
                scene(),
                ...person({ ...LEFT, x: 0.1 }, { speaks: (sec) => sec % 6 < 4 }),
                ...person(MIDDLE, { speaks: middle }),
                ...person({ ...RIGHT, x: 0.8 }, { speaks: (sec) => sec % 6 >= 2 }),
            ])[0];
        const quiet = three(never);
        expect(quiet).toMatchObject({ layout: "two-people" });
        expect([middleOfPart(quiet, 0), middleOfPart(quiet, 1)].map((x) => Math.round(x * 10))).toEqual([2, 8]);
        expect(three((sec) => sec % 6 < 4)).toMatchObject({ layout: "camera-wide" });
    });

    test("two boxes that somebody drew stay two people when the look of the clip decides again", () => {
        const file = factsWith([scene(), ...person(LEFT), ...person(RIGHT)]);
        const camera = { x: 0, y: 0.155, width: 0.468, height: 0.74 };
        const choices = [
            { fromSec: 0, toSec: 30, layout: null, boxes: { camera, "camera-2": { ...camera, x: 0.53 } } },
        ];
        const [span] = planLayout({
            facts: file,
            source: SOURCE,
            canvas: CANVAS,
            scenes: sceneSpans({ facts: file, frame, choices }),
            may: { stack: () => true, head: () => true },
        });
        expect(span).toMatchObject({ layout: "two-people" });
        expect(partsOf(span).map(({ source }) => source.x)).toEqual([0, 0.53]);
    });

    test("a head stands in the half of its person", () => {
        const [span] = layoutOf([scene(), ...person(LEFT), ...person(RIGHT)]);
        const yOf = (box: Box) => onCanvas({ box, span, source: SOURCE, canvas: CANVAS }).y;
        expect(yOf(LEFT)).toBeLessThan(0.5);
        expect(yOf(RIGHT)).toBeGreaterThan(0.5);
    });
});

describe("two people in the small camera over a game", () => {
    const [guest, host] = [small(LEFT, CORNER), small(RIGHT, CORNER)];
    const facts = (more: Partial<FactOf<"scene">>[] = [{}], there: When = always) => [
        ...more.map((part) => scene(CORNER, part)),
        ...person(guest, { there }),
        ...person(host),
    ];

    test("stay together above the game, and a chosen half keeps its place while he is away for a whole stretch", () => {
        expect(layoutOf(facts())[0]).toMatchObject({ kind: "stack" });
        const parts = [
            { fromSec: 0, toSec: 14, ended: "game-paused" as const },
            { fromSec: 14, toSec: 19, paused: true, ended: "game-went-on" as const },
            { fromSec: 19, toSec: 30 },
        ];
        const file = factsWith(facts(parts, (sec) => sec < 14 || sec > 19));
        const boxes = sceneSpans({ facts: file, frame }).map((span) => span.boxes["camera-person"]);
        expect(boxes[0]).toBeDefined();
        expect(boxes).toEqual([boxes[0], boxes[0], boxes[0]]);
        const chosen = layoutOf(
            facts(parts, (sec) => sec < 14 || sec > 19),
            "two-people"
        );
        expect(chosen.map((span) => [span.layout, span.kind === "parts" && span.paused])).toEqual([
            ["two-people", undefined],
            ["two-people", undefined],
            ["two-people", undefined],
        ]);
    });

    test("a zoom on one of them never cuts the other one", () => {
        const loud = Array.from({ length: 120 }, (_, index) => ({
            kind: "loudness" as const,
            atSec: index / 4,
            z: index >= 40 && index < 46 ? 6 : 0,
        }));
        const far = [small({ ...LEFT, x: 0.08 }, CORNER), small({ ...RIGHT, x: 0.82 }, CORNER)];
        const zoomsWith = (...people: Fact[][]) => {
            const all = [scene(CORNER), ...people.flat(), ...loud];
            return punchIn.propose(factsWith(all), contextWith({ layout: layoutOf(all) }));
        };
        // The lips were not measured, so they say nothing against him.
        const [first, second] = far.map((box) => heads(0, 30, () => box, null));
        expect(zoomsWith(second)).toHaveLength(1);
        expect(zoomsWith(first, second)).toEqual([]);
    });
});

describe("the one who speaks", () => {
    const words = [
        ...speech(1, "alice says one long thing here."),
        ...speech(8, "and streamer-a answers for a while."),
        ...speech(12, "yes."),
        ...speech(14, "then he goes on and on."),
        ...speech(20, "now both of them speak at once."),
    ];
    const talks = (left: When, right: When) => [
        scene(),
        ...person(LEFT, { speaks: left }),
        ...person(RIGHT, { speaks: right }),
        ...words,
    ];
    const isLeft: When = (sec) => sec < 6 || (sec > 11.8 && sec < 12.4) || sec > 19;
    const isRight: When = (sec) => (sec > 7.5 && sec < 11) || (sec > 13.5 && sec < 16.5) || sec > 19;

    test("is cut to between two sentences, not for one word, and not where both mouths move", () => {
        const shots = shotsOf(factsWith(talks(isLeft, isRight)), { fromSec: 0, toSec: 30 }, FULL);
        expect(shots.map(({ side }) => side)).toEqual(["left", "right"]);
        const [{ toSec }] = shots;
        expect(toSec).toBeGreaterThan(2.8);
        expect(toSec).toBeLessThanOrEqual(8);
        const spans = layoutOf(talks(isLeft, isRight), "speaker");
        expect(spans).toMatchObject([
            { layout: "speaker", toSec },
            { layout: "speaker", fromSec: toSec },
        ]);
        expect(spans.map((span) => middleOfPart(span, 0) > 0.5)).toEqual([false, true]);
    });

    test("is never chosen by itself, and both show when nobody can tell who it is", () => {
        expect(layoutOf(talks(isLeft, isRight))[0]).toMatchObject({ layout: "two-people" });
        expect(layoutOf(talks(always, always), "speaker")[0]).toMatchObject({ layout: "two-people" });
    });
});

describe("an accepted layout", () => {
    const close = heads(0, 30, (sec) => ({ x: 0.39 + 0.05 * Math.sin(sec), y: 0.2, width: 0.22, height: 0.45 }));
    const facts = factsWith([scene(), ...close]);
    const { layout: _layout, values: _values, look: _look, ...context } = contextWith();
    const input = { facts, context, look: OWNERS_LOOK };
    const [now] = of(propose(input), "head-center");
    /** As it was accepted before the head got room beside it: one picture and a camera that follows. */
    const old: Proposal = {
        ...now,
        state: "accepted",
        ops: [
            { op: "frame", aspect: "9:16", fit: "cover", layout: { focusTrack: [{ atUs: 0, x: 0.4, y: 0.5 }] } },
        ] as Proposal["ops"],
    };
    const layoutWith = (previous: Proposal[], refresh?: ReadonlySet<string>) =>
        setStage({ ...input, previous, refresh }).layout;

    test("keeps its form until somebody chooses again", () => {
        expect(now.ops.length).toBeGreaterThan(1);
        expect(layoutWith([])).toMatchObject([{ kind: "parts", layout: "camera-wide" }]);
        expect(layoutWith([old])).toMatchObject([{ kind: "head", fromSec: 0, toSec: 30, path: [{ x: 0.4 }] }]);
        expect(layoutWith([old], new Set([old.id]))).toMatchObject([{ kind: "parts", layout: "camera-wide" }]);
        expect(layoutWith([{ ...old, state: "proposed" }])).toMatchObject([{ layout: "camera-wide" }]);
    });

    test("that is planned the same today is the plan itself", () => {
        expect(layoutWith([{ ...now, state: "accepted" }])).toEqual([...layoutWith([])]);
    });

    test("is read back from a stack that another version cut in another way", () => {
        const layer = (name: string, crop: Box, y: number) => ({
            op: "layerAdd" as const,
            kind: "video" as const,
            source: "movie" as const,
            name,
            crop,
            x: 0.5,
            y,
            width: 1,
            startUs: 0,
            endUs: 30_000_000,
        });
        const face = { x: 0.76, y: 0.01, width: 0.2, height: 0.2278 };
        const game = { x: 0.2, y: 0, width: 0.4943, height: 1 };
        const window = small({ x: 0.45, y: 0.3, width: 0.12, height: 0.4 }, CORNER);
        const corner = factsWith([scene(CORNER), ...person(window)]);
        const stage = (previous: Proposal[]) => setStage({ ...input, facts: corner, previous }).layout;
        const accepted: Proposal = {
            ...now,
            id: "face-over-game-0",
            effect: "face-over-game",
            state: "accepted",
            ops: [layer("Game", game, 0.68), layer("Face", face, 0.18)],
        };
        expect(factsOf(corner, "head").length).toBeGreaterThan(100);
        expect(stage([accepted])).toMatchObject([{ kind: "stack", webcam: face, game, layout: "split" }]);
        expect(stage([])).not.toMatchObject([{ webcam: face }]);
    });
});

describe("who of the people in a camera is shown", () => {
    test("is found over two stretches, whatever stands between them", () => {
        const reacts: When = () => true;
        const facts = factsWith(
            [...person(LEFT, { reacts }), ...person(MIDDLE), ...person(RIGHT, { reacts })].map((fact) =>
                fact.kind === "head" && fact.atSec >= 10 ? { ...fact, atSec: fact.atSec + 40 } : fact
            ),
            70
        );
        const spans = [
            { fromSec: 0, toSec: 10 },
            { fromSec: 50, toSec: 70 },
        ];
        const found = peopleFound({
            facts,
            spans,
            camera: FULL,
            above: "left",
            frame: { ...frame, best: null },
        });
        expect(found).not.toBeNull();
    });

    test("nobody is left out, and the left one stays above, when they all do nothing", () => {
        // Four readings a second add up exactly, so everybody does exactly nothing.
        const sits = (box: Box): Fact[] =>
            Array.from({ length: 120 }, (_, index) => ({ kind: "head", atSec: index / 4, box, mouthOpen: null }));
        const three = factsWith([...sits(LEFT), ...sits(MIDDLE), ...sits(RIGHT)]);
        expect(pairIn(three, { fromSec: 0, toSec: 30 }, FULL)).toBeNull();
        const two = factsWith([...sits(LEFT), ...sits(RIGHT)]);
        expect(sideAbove(two, { fromSec: 0, toSec: 30 }, FULL, best)).toBe("left");
    });
});
