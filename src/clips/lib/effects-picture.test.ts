import { describe, expect, test } from "bun:test";
import { applyOp, type EditOp, wholeProject } from "@genesiscz/utils/recording-editor/project";
import { BREATHING, breathingBeats } from "./breathing";
import { fights } from "./claims";
import { propose, withinBudget } from "./director";
import { breathingLayout } from "./effects/breathing-layout";
import { depthMove } from "./effects/depth-move";
import { gameInterface } from "./effects/game-interface";
import { goodPart } from "./effects/good-part";
import { instantReplay } from "./effects/instant-replay";
import { lookThere } from "./effects/look-there";
import { reactionFirst } from "./effects/reaction-first";
import { changesOf, readingOf, scoreChange } from "./effects/score-change";
import { smallThing } from "./effects/small-thing";
import { trackedMark } from "./effects/tracked-mark";
import type { Box, Fact, FactOf } from "./facts";
import { layoutAt, planLayout } from "./layout";
import { OWNERS_LOOK } from "./look";
import { overlap, takenBy } from "./place-text";
import type { ClipContext, Proposal } from "./proposals";
import { LOW_ZONE } from "./safe-zone";
import { crash } from "./test-cases";
import { contextWith, factsWith, HEAD, heads, of, SOURCE, speech, WEBCAM } from "./test-facts";
import { leavesTrace } from "./trace";
import { parseClick, withTracked } from "./tracked";
import { choose, withoutHook } from "./variants";

const MOVIE = wholeProject({ video: "/tmp/a.mp4", durationUs: 30_000_000, ...SOURCE });
const editWith = (proposal: Proposal) =>
    proposal.ops.reduce((edit, op) => applyOp(edit, op, { audioFacts: { movieTracks: 1, mixedFrom: [] } }), MOVIE);
const PERSON: Box = { x: 0.42, y: 0.25, width: 0.16, height: 0.3 };
const MOVING = { ...OWNERS_LOOK, layout: "moving" } as const;
const WHOLE_CLIP = [{ kind: "head", fromSec: 0, toSec: 30 } as const];

/** Lips that move between `from` and `to` and stand still for the rest of the clip. */
const talking = (from: number, to: number, box = HEAD): Fact[] =>
    heads(0, 30, () => box).map((fact, index) =>
        fact.kind === "head" && fact.atSec >= from && fact.atSec < to
            ? { ...fact, mouthOpen: index % 2 ? 0.4 : 0.1 }
            : fact
    );
/** The same change in every cell of the picture, or only where `where` says. */
const moving = (amount: (sec: number, column: number) => number): Fact[] =>
    Array.from({ length: 60 }, (_, index) => ({
        kind: "motion",
        atSec: index / 2 + 0.25,
        columns: 16,
        cells: Array.from({ length: 144 }, (_, cell) =>
            Math.round(amount(index / 2 + 0.25, cell % 16))
                .toString(16)
                .padStart(2, "0")
        ).join(""),
    }));
const webcam: Fact = { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 };
const line = (atSec: number, text: string, box: Partial<Box> = {}): FactOf<"screen-text"> => ({
    kind: "screen-text",
    atSec,
    text,
    box: { x: 0.1, y: 0.4, width: 0.25, height: 0.02, ...box },
});

describe("the layout that breathes", () => {
    test("waits until a person wants a layout that moves: a draft gets the steady one", () => {
        const list = propose({ facts, context: contextWith() });
        expect(of(list, "breathing-layout")).toEqual([]);
        expect(of(list, "face-over-game")).toHaveLength(1);
    });

    const facts = factsWith([webcam, ...talking(12, 22), ...moving(() => 5)]);

    test("the face is large while the lips move, the game while they are still", () => {
        const list = propose({ facts, context: contextWith(), look: MOVING });
        const [layout] = of(list, "breathing-layout");
        expect(of(list, "face-over-game")).toEqual([]);
        expect(layout.reason).toContain("his lips are still");
        const layers = editWith(layout).layers?.media ?? [];
        expect(layers.map((layer) => layer.name)).toEqual(["Game", "Face"]);
        const seamAt = (sec: number) => {
            const keys = layers[1].track ?? [];
            return 2 * (keys.filter((key) => key.atUs <= sec * 1e6).at(-1)?.y ?? 0);
        };
        expect(seamAt(5)).toBeCloseTo(0.26, 2);
        expect(seamAt(17)).toBeCloseTo(0.5, 2);
        expect(seamAt(28)).toBeCloseTo(0.26, 2);
    });

    test("face and game meet at every moment of the move", () => {
        const [layout] = of(propose({ facts, context: contextWith(), look: MOVING }), "breathing-layout");
        const [game, face] = editWith(layout).layers?.media ?? [];
        const high = (key: NonNullable<typeof game.track>[number]) =>
            (((key.crop?.height ?? 1) * SOURCE.height) / ((key.crop?.width ?? 1) * SOURCE.width)) * (1080 / 1920);

        for (const [index, key] of (face.track ?? []).entries()) {
            const below = game.track?.[index];
            const edge = key.y + high(key) / 2;
            expect(below && below.y - high(below) / 2).toBeLessThanOrEqual(edge + 0.0005);
            expect(edge).toBeCloseTo(key.y * 2, 2);
        }
    });

    test("one who talks all the time, a game that stands still and lips that nobody saw keep the steady layout", () => {
        for (const still of [
            [webcam, ...talking(0, 30), ...moving(() => 5)],
            [webcam, ...talking(12, 22), ...moving(() => 0)].filter((fact) => fact.kind !== "head"),
            [webcam, ...talking(12, 13), ...moving(() => 5)],
        ]) {
            const list = propose({ facts: factsWith(still), context: contextWith(), look: MOVING });
            expect(of(list, "breathing-layout")).toEqual([]);
            expect(of(list, "face-over-game")).toHaveLength(1);
        }
    });

    test("the switch waits for the first word after a pause", () => {
        const beats = breathingBeats(
            factsWith([...facts.facts, ...speech(12.4, "tak teda dobrý večer")]),
            { fromSec: 0, toSec: 30 },
            { game: { x: 0, y: 0, width: 1, height: 1 } }
        );
        expect(beats.map(({ large }) => large)).toEqual(["game", "face", "game"]);
        expect(beats[1].fromSec).toBe(12.4);
    });

    test("a sentence edge never leaves a size for less than the least time", () => {
        const scene = { fromSec: 0, toSec: 30 };
        const game = { x: 0, y: 0, width: 1, height: 1 };
        const short = factsWith([webcam, ...talking(12, 17), ...moving(() => 5)]);
        const plain = breathingBeats(short, scene, { game });
        const face = plain[1];
        const leastSec = face.toSec - face.fromSec - 0.1;
        // Words that start after a pause, inside the large face at both of its ends.
        const said = [...speech(face.fromSec + 0.8, "tak"), ...speech(face.toSec - 0.8, "teda")];
        const beats = breathingBeats(factsWith([...short.facts, ...said]), scene, {
            game,
            values: { ...BREATHING, leastSec },
        });

        for (const { fromSec, toSec } of beats) {
            expect(toSec - fromSec).toBeGreaterThanOrEqual(leastSec);
        }

        expect(beats.map(({ large }) => large)).toEqual(["game", "face", "game"]);
    });

    test("a dropped one gives the steady layout, and an accepted steady one stays", () => {
        const first = propose({ facts, context: contextWith(), look: MOVING });
        const dropped = of(first, "breathing-layout").map((item) => ({ ...item, state: "dropped" as const }));
        const second = propose({ facts, context: contextWith(), look: MOVING, previous: dropped });
        const [steady] = of(second, "face-over-game");
        expect(steady).toBeDefined();
        const third = propose({
            facts,
            context: contextWith(),
            look: MOVING,
            previous: [{ ...steady, state: "accepted" }],
        });
        expect(of(third, "breathing-layout")).toEqual([]);
    });
});

describe("the small thing", () => {
    const text = "Kongres smetl prezidentovo veto";
    const said = speech(10, "a teď čtu že kongres smetl prezidentovo veto v pátek");
    const context = contextWith({ layout: [{ kind: "source", fromSec: 0, toSec: 30 }] });

    test("a line that he reads aloud stands large while he reads it", () => {
        const [card] = smallThing.propose(factsWith([...said, line(11, text)]), context);
        expect(card.reason).toContain("4 of its 4 words");
        const [op] = card.ops;
        expect(op).toMatchObject({ op: "layerAdd", source: "movie", width: 0.76 });
        expect(card.atSec).toBeCloseTo(11.05, 1);
        expect(editWith(card).layers?.media).toHaveLength(1);
    });

    test("words by chance, a viewer's name, a phone number and captions stay small", () => {
        const viewers = new Set(["kongres"]);
        expect(smallThing.propose(factsWith([...said, line(11, "Dnes hrajeme novou veto")]), context)).toEqual([]);
        expect(smallThing.propose(factsWith([...said, line(11, text)]), { ...context, viewers })).toEqual([]);
        expect(smallThing.propose(factsWith([...said, line(11, `${text} 777 123 456`)]), context)).toEqual([]);
        expect(smallThing.propose(factsWith([line(11, text)]), context)).toEqual([]);
    });

    test("a headline of two lines is shown whole, and the line below it is not cut", () => {
        const second = { ...line(11, "v kauze úplatků", { y: 0.422 }), toSec: 16 };
        const below = { ...line(11, "Včera 17. 12.", { y: 0.46, height: 0.01 }), toSec: 16 };
        const [card] = smallThing.propose(
            factsWith([...said, { ...line(11, text), toSec: 16 }, second, below]),
            context
        );
        const [op] = card.ops;
        const crop = op.op === "layerAdd" ? op.crop : undefined;
        expect(crop && crop.y + crop.height).toBeGreaterThanOrEqual(0.442);
        expect(crop && crop.y + crop.height).toBeLessThan(0.46);
        expect(card.toSec).toBeLessThanOrEqual(16.5);
    });

    test("the card covers no face", () => {
        const face = heads(0, 30, () => ({ x: 0.3, y: 0.65, width: 0.3, height: 0.3 }));
        const [card] = smallThing.propose(factsWith([...said, ...face, line(11, text)]), context);
        const [op] = card.ops;
        const y = op.op === "layerAdd" ? (op.y ?? 0) : 0;
        expect(y < 0.35 || y > 0.8).toBe(true);
    });

    test("it stands on the stacked layout, and two cards at one time fight", () => {
        const facts = factsWith([webcam, ...heads(0, 30, () => HEAD), ...said, line(11, text)]);
        const list = propose({ facts, context: contextWith() });
        const [card] = of(list, "small-thing");
        expect(card).toBeDefined();
        expect(fights(card, of(list, "face-over-game")[0])).toBe(false);
        expect(fights(card, card)).toBe(true);
    });
});

describe("the mark that follows", () => {
    const tracked: FactOf<"tracked"> = {
        kind: "tracked",
        fromSec: 4,
        toSec: 6,
        x: 0.3,
        y: 0.5,
        score: 0.8,
        keys: Array.from({ length: 30 }, (_, index) => ({
            atSec: 4 + index / 15,
            box: { x: 0.28 + index * 0.01, y: 0.45, width: 0.04, height: 0.1 },
        })),
    };

    test("a circle and an arrow go with the thing", () => {
        const [mark] = trackedMark.propose(factsWith([tracked]), contextWith());
        expect(mark.variants?.map((item) => item.id)).toEqual(["circle", "arrow"]);
        const [shape] = editWith(mark).shapes ?? [];
        expect(shape.track?.[0].atUs).toBe(4_000_000);
        const middle = (index: number) => {
            const key = shape.track?.at(index);
            return key ? key.x + key.width / 2 : 0;
        };
        expect(middle(0)).toBeCloseTo(0.31, 1);
        expect(middle(-1)).toBeCloseTo(0.58, 1);
    });

    test("the view goes with a thing that the layout cuts away, and not with one that it shows", () => {
        const stack = planLayout({
            facts: factsWith([webcam]),
            source: SOURCE,
            canvas: { width: 1080, height: 1920 },
            may: { stack: () => true, head: () => true },
        });
        const at = (x: number, y: number): FactOf<"tracked"> => ({
            ...tracked,
            keys: tracked.keys.map(({ atSec }) => ({ atSec, box: { x, y, width: 0.05, height: 0.1 } })),
        });
        const layersFor = (x: number, y = 0.6) =>
            editWith(trackedMark.propose(factsWith([webcam, at(x, y)]), contextWith({ layout: stack }))[0]).layers
                ?.media ?? [];
        expect(layersFor(0.4)).toEqual([]);
        const [follow] = layersFor(0.85);
        const crop = follow.track?.[0].crop;
        expect(crop && crop.x < 0.85 && crop.x + crop.width > 0.9).toBe(true);
        // The webcam stands above, so the view stays below it.
        expect(crop?.y).toBeGreaterThanOrEqual(0.314);

        // The caption of the post lies over the lowest fifth: a thing behind it is brought out, but only where that works.
        const [out] = layersFor(0.4, 0.68);
        const seen = out.track?.[0].crop;
        const middle = seen ? out.y + ((0.73 - seen.y) / seen.height - 0.5) * 0.62 : 1;
        expect(middle).toBeLessThan(LOW_ZONE.y + LOW_ZONE.height);
        expect(layersFor(0.4, 0.88)).toEqual([]);
    });

    test("the edit still knows the accepted mark, and the arrow can take the place of the circle", () => {
        const [mark] = trackedMark.propose(factsWith([tracked]), contextWith());
        const edit = editWith(mark);
        expect(leavesTrace(mark.ops, edit)).toBe(true);
        expect(leavesTrace(mark.ops, MOVIE)).toBe(false);
        expect(withoutHook(mark, edit)).toEqual([{ op: "unshape", id: edit.shapes?.[0].id ?? "" }]);
        expect(choose(mark, "arrow").ops[0]).toMatchObject({ kind: "arrow" });
    });

    test("a second click on the same thing replaces the first", () => {
        const twice = withTracked(factsWith([tracked]), { ...tracked, score: 0.9 });
        expect(twice.facts).toHaveLength(1);
        expect(withTracked(twice, { ...tracked, x: 0.7 }).facts).toHaveLength(2);
    });

    test("a click is three numbers", () => {
        expect(parseClick("0.42,0.61,12.5")).toEqual({ x: 0.42, y: 0.61, atSec: 12.5 });
        expect(() => parseClick("812,440,12")).toThrow("from 0 to 1");
        expect(() => parseClick("0.4,0.6")).toThrow();
    });
});

describe("reaction first", () => {
    const face = heads(0, 30, () => PERSON);
    const laugh: Fact = { kind: "sound", fromSec: 18, toSec: 20, label: "laugh", score: 0.9 };
    const loud: Fact = { kind: "loudness", atSec: 18.2, z: 4 };
    const context = contextWith({ layout: [...WHOLE_CLIP] });

    test("the face comes first, and the picture says how much earlier the clip starts", () => {
        const [teaser] = reactionFirst.propose(factsWith([...face, laugh, loud]), context);
        const label = teaser.ops.find((op) => op.op === "text");
        expect(label).toMatchObject({ text: "O 18 s dřív", from: 0 });
        expect(teaser.ops[0]).toMatchObject({ op: "speed", factor: 1, replayAt: 0 });
        // The scratch needs its length measured, which only a real accept does.
        const edit = editWith({ ...teaser, ops: teaser.ops.filter((op) => op.op !== "voiceover") });
        // The whole clip plays after the teaser and the way back: nothing is hidden.
        const rest = edit.clips.slice(1).filter((clip) => clip.speed === 1);
        expect(rest.reduce((sum, clip) => sum + clip.toUs - clip.fromUs, 0)).toBe(30_000_000);
        expect(takenBy(teaser.ops).some((text) => overlap(text.box, { ...PERSON, x: 0.3, width: 0.4 }))).toBe(false);
    });

    test("a teaser that was moved is judged by the layout where it stands now", () => {
        const [whole] = WHOLE_CLIP;
        const layout = [
            { ...whole, fromSec: 0, toSec: 12 },
            { ...whole, fromSec: 12, toSec: 30 },
        ];
        const facts = factsWith([...face, laugh, loud]);
        const scene = contextWith({ layout });
        const moment = { fromSec: 18, toSec: 20, peakSec: 18.2, score: 1, sure: 1, say: "", parts: [] };
        const own = { ...scene.values(reactionFirst.id, reactionFirst.params), when: { fromSec: 6, toSec: 8 } };
        const built = reactionFirst.build(moment, own, { facts, context: scene });
        expect(built).toMatchObject({ fromSec: 0, toSec: 2.8 });
        // The words count back from what was shown, not from a peak that the moved teaser does not hold.
        expect(built).toMatchObject({ values: { text: "O 8 s dřív" } });
    });

    const camera: Box = { x: 0.3, y: 0.1, width: 0.4, height: 0.6 };
    const game: Box = { x: 0.1, y: 0, width: 0.5, height: 1 };
    const stack = { kind: "stack", seam: 0.36, webcam: camera, game } as const;
    const alone = {
        kind: "parts",
        layout: "camera-wide",
        parts: [
            {
                part: "camera",
                source: camera,
                canvas: { x: 0, y: 0, width: 1, height: 0.2 },
                shape: "rect",
                role: "backdrop",
            },
            { part: "camera", source: camera, canvas: { x: 0, y: 0.19, width: 1, height: 0.52 }, shape: "rect" },
        ],
    } as const;
    const teaserOf = (layout: ClipContext["layout"]) =>
        reactionFirst.propose(factsWith([...face, laugh, loud]), contextWith({ layout }))[0];
    const layers = (ops: readonly EditOp[]) => ops.flatMap((op) => (op.op === "layerAdd" ? [op] : []));

    test("a teaser from where the camera is alone keeps the layout that the clip opens with", () => {
        const teaser = teaserOf([
            { ...stack, fromSec: 0, toSec: 12 },
            { ...alone, fromSec: 12, toSec: 30, parts: [...alone.parts] },
        ]);
        const [close, below] = layers(teaser.ops);
        expect(close).toMatchObject({ name: "Only the face", y: 0.18 });
        expect(below).toMatchObject({ name: "The game below it", crop: game });
        expect(below.y).toBeCloseTo(0.68);
    });

    test("a game on pause is not borrowed: it would be an empty band under the face", () => {
        const layout: ClipContext["layout"] = [
            { ...stack, fromSec: 0, toSec: 12 },
            { ...alone, fromSec: 12, toSec: 30, parts: [...alone.parts] },
        ];
        const facts = factsWith([...face, laugh, loud, ...moving(() => 0)]);
        const [teaser] = reactionFirst.propose(facts, contextWith({ layout }));
        const [close, below] = layers(teaser.ops);
        expect(close).toMatchObject({ y: 0.5, width: 1 });
        expect(below).toBeUndefined();
    });

    test("with no game to open with, the close face takes the whole upright picture", () => {
        const teaser = teaserOf([{ ...alone, fromSec: 0, toSec: 30, parts: [...alone.parts] }]);
        const [close, below] = layers(teaser.ops);
        expect(close).toMatchObject({ y: 0.5, width: 1 });
        expect(below).toBeUndefined();
        const crop = close.crop ?? { width: 0, height: 0 };
        expect((crop.width * SOURCE.width) / (crop.height * SOURCE.height)).toBeCloseTo(9 / 16, 2);
        expect(crop.width).toBeGreaterThan(PERSON.width);
    });

    test("the picture runs back only through the layout that the clip opens with", () => {
        const teaser = teaserOf([
            { ...stack, fromSec: 0, toSec: 12 },
            { ...alone, fromSec: 12, toSec: 30, parts: [...alone.parts] },
        ]);
        const stills = teaser.ops.flatMap((op) => (op.op === "speed" && op.factor < 1 ? [op] : []));
        expect(stills.length).toBeGreaterThan(3);
        expect(Math.max(...stills.map((still) => Number(still.to)))).toBeLessThanOrEqual(12);
    });

    test("the way back starts before the game stopped, not on its pause screen", () => {
        const layout: ClipContext["layout"] = [{ ...stack, fromSec: 0, toSec: 30 }];
        const facts = factsWith([...face, laugh, loud, ...moving((sec) => (sec < 10 ? 20 : 0))]);
        const [teaser] = reactionFirst.propose(facts, contextWith({ layout }));
        const stills = teaser.ops.flatMap((op) => (op.op === "speed" && op.factor < 1 ? [op] : []));
        expect(stills.length).toBeGreaterThan(3);
        expect(Math.max(...stills.map((still) => Number(still.to)))).toBeLessThan(10);
    });

    test("a loud voice alone, a reaction at the start and a hidden face give none", () => {
        expect(reactionFirst.propose(factsWith([...face, loud]), context)).toEqual([]);
        const early = { ...laugh, fromSec: 2, toSec: 4 };
        expect(reactionFirst.propose(factsWith([...face, early]), context)).toEqual([]);
        expect(reactionFirst.propose(factsWith([laugh, loud]), context)).toEqual([]);
    });
});

describe("it happened here", () => {
    const stack = contextWith({
        layout: [
            {
                kind: "stack",
                fromSec: 0,
                toSec: 30,
                seam: 0.4,
                webcam: WEBCAM,
                game: { x: 0.1, y: 0, width: 0.5, height: 1 },
            },
        ],
    });
    const came = (facts: Fact[], context = stack) => instantReplay.propose(factsWith(facts), context);

    test("the fall plays again at once, and then his face stands close", () => {
        const [replay] = came(crash);
        const again = replay.ops.find((op) => op.op === "speed");
        expect(again).toMatchObject({ from: 12.6, to: 15.3, replayAt: 15.4, factor: 0.5 });
        const face = replay.ops.find((op) => op.op === "layerAdd");
        // The game waits, so he gets half of the picture and the edge to the game stands there for so long.
        expect(face).toMatchObject({ name: "Only the face", y: 0.25 });
        expect(replay.reason).toContain("the game stops at once");
    });

    test("a menu that opens, a loud ride and a hand on the face are nothing alone", () => {
        const without = (test: (fact: Fact) => boolean) => crash.filter((fact) => !test(fact));
        expect(came(without((fact) => fact.kind === "loudness"))).toEqual([]);
        expect(came(without((fact) => fact.kind === "sound"))).toEqual([]);
        expect(came(without((fact) => fact.kind === "motion"))).toEqual([]);
    });

    test("a clip ends on the word of the game, and the menu before it and a silent hole go", () => {
        const cuts = (...more: Fact[]) =>
            goodPart.propose(factsWith([...crash, ...more], 60), contextWith({ kept: [{ fromSec: 0, toSec: 60 }] }))[0]
                .ops;
        const failed: Fact = {
            ...{ kind: "signal", id: "gta6-failed", fromSec: 24, toSec: 30, peakSec: 24 },
            ...{ score: 0.7, sure: 0.8, say: "the game writes FAILED" },
        } as Fact;
        expect(cuts(failed).slice(1)).toEqual([
            { op: "cut", from: 19, to: 23.6 },
            { op: "cut", from: 27.5, to: 60 },
        ]);
        const silent = Array.from(
            { length: 13 },
            (_, index): Fact => ({ kind: "loudness", atSec: 20 + index / 4, z: -4 })
        );
        const again: Fact = { kind: "sound", label: "laugh", fromSec: 24, toSec: 26, score: 0.9 };
        expect(cuts(...silent, again)).toContainEqual({ op: "cut", from: 20.3, to: 22.7 });
    });

    test("a silent hole is never cut out of the best moment", () => {
        const silent = Array.from(
            { length: 13 },
            (_, index): Fact => ({ kind: "loudness", atSec: 15 + index / 4, z: -4 })
        );
        const laugh: Fact = { kind: "sound", label: "laugh", fromSec: 18, toSec: 20, score: 0.8 };
        const others = crash.filter(
            (fact) => fact.kind !== "sound" && !(fact.kind === "loudness" && fact.atSec >= 15 && fact.atSec <= 18)
        );
        const [part] = goodPart.propose(
            factsWith([...others, ...silent, laugh], 60),
            contextWith({ kept: [{ fromSec: 0, toSec: 60 }] })
        );

        expect(part.ops.filter((op) => op.op === "cut")).toHaveLength(2);
    });

    test("the quiet ride before it goes, a story does not, and nothing that happens later is lost", () => {
        const cuts = (...more: Fact[]) =>
            goodPart.propose(factsWith([...crash, ...more], 60), contextWith({ kept: [{ fromSec: 0, toSec: 60 }] }))[0]
                ?.ops ?? [];
        const [start, end] = cuts();
        expect(start).toMatchObject({ op: "cut", from: 0 });
        expect(end).toMatchObject({ op: "cut", to: 60 });
        expect(cuts(...speech(1, "tak kluci dneska vám povím jak jsem včera spadnul"))).toMatchObject([
            { op: "cut", to: 60 },
        ]);
        const laugh: Fact = { kind: "sound", label: "laugh", fromSec: 50, toSec: 52, score: 0.9 };
        expect(cuts(laugh).length).toBeLessThanOrEqual(1);
    });
});

describe("score and money", () => {
    const at = (sec: number, text: string, readings = 5) => ({
        ...line(sec, text, { width: 0.08 }),
        toSec: sec + readings - 1,
        readings,
    });

    test("a counter that changes stands large with both values", () => {
        const facts = factsWith([at(1, "Zlato 315"), at(6, "Zlato 320")]);
        const [change] = scoreChange.propose(
            facts,
            contextWith({ layout: [{ kind: "source", fromSec: 0, toSec: 30 }] })
        );
        expect(change.ops[0]).toMatchObject({ op: "text", text: "315 → 320" });
        expect(change.atSec).toBe(5.5);
    });

    test("a wrong reading, a clock, a hole and a number that never stands still are no change", () => {
        const readings = (...lines: Array<ReturnType<typeof at>>) => lines.flatMap((item) => readingOf(item) ?? []);
        expect(changesOf(readings(at(1, "Zlato 315"), at(6, "Zlato 442", 1), at(7, "Zlato 315")))).toEqual([]);
        // The year on a cap, read in two ways.
        expect(changesOf(readings(at(1, "EST 1020"), at(6, "EST 1820"), at(11, "EST 1020")))).toEqual([]);
        expect(changesOf(readings(at(1, "Zlato 60", 2), at(3, "Zlato 50", 2)))).toEqual([]);
        expect(changesOf(readings(at(1, "Zlato 315"), at(12, "Zlato 320")))).toEqual([]);
        expect(readings(at(1, "10:00"), at(2, "20.00"))).toEqual([]);
        expect(changesOf(readings(...[1, 2, 3, 4, 5, 6].map((value) => at(value * 2, `b ${value}`, 2))))).toEqual([]);
    });

    test("the sign and the unit stay with the number", () => {
        expect(readingOf(at(1, "×5 streak!"))).toMatchObject({ value: 5, shown: "×5", label: "streak" });
        expect(readingOf(at(1, "$1,881"))).toMatchObject({ value: 1881, shown: "$1,881", label: "" });
        expect(readingOf(at(1, "SUBGOAL: 112 / 100"))).toMatchObject({
            value: 112,
            shown: "112",
            label: "SUBGOAL 100",
        });
        expect(readingOf(at(1, "3 z 5 kol 7"))).toBeUndefined();
        expect(readingOf(at(1, "topD 1 030 Kč"))).toMatchObject({ value: 1030, shown: "1 030 Kč", label: "topD" });
    });
});

describe("look there", () => {
    const turned = (box: Box, to: number): Fact[] =>
        heads(0, 30, () => box).map((fact) =>
            fact.kind === "head" ? { ...fact, yaw: fact.atSec >= 10 && fact.atSec < 12 ? to : 2 } : fact
        );
    const context = contextWith({ layout: [...WHOLE_CLIP] });
    const left: Box = { x: 0.15, y: 0.3, width: 0.12, height: 0.25 };

    test("the picture goes to the side where something moves and comes back", () => {
        const motion = moving((sec, column) => (column >= 9 && sec >= 9 && sec <= 13 ? 30 : 1));
        const [look] = lookThere.propose(factsWith([...turned(left, 38), ...motion]), context);
        expect(look.reason).toContain("to the right");
        const [layer] = editWith(look).layers?.media ?? [];
        const xs = layer.track?.map((key) => key.crop?.x ?? 0) ?? [];
        expect(xs[0]).toBeCloseTo(xs.at(-1) ?? 1, 2);
        expect(Math.max(...xs)).toBeGreaterThan(xs[0] + 0.15);
    });

    test("a shaking camera is nothing to look at, and the look ends before the next shot", () => {
        const shaking = moving((sec) => (sec >= 9 && sec <= 13 ? 9 : 2));
        expect(lookThere.propose(factsWith([...turned(left, 38), ...shaking]), context)).toEqual([]);
        const side = (sec: number, column: number) => (column >= 9 && sec >= 9 && sec <= 13 ? 9 : 1);
        const cut = moving((sec, column) => (Math.abs(sec - 12.25) < 0.1 ? 60 : side(sec, column)));
        const [look] = lookThere.propose(factsWith([...turned(left, 38), ...cut]), context);
        expect(look.toSec).toBeLessThanOrEqual(11.9);
    });

    test("a turn to a side where nothing is, or to the other side, moves nothing", () => {
        const calm = moving(() => 1);
        const motion = moving((sec, column) => (column >= 9 && sec >= 9 && sec <= 13 ? 30 : 1));
        expect(lookThere.propose(factsWith([...turned(left, 38), ...calm]), context)).toEqual([]);
        expect(lookThere.propose(factsWith([...turned(left, -38), ...motion]), context)).toEqual([]);
    });
});

describe("the depth move", () => {
    const steady: Fact = {
        kind: "matte",
        fromSec: 5,
        toSec: 20,
        box: { x: 0, y: 0, width: 1, height: 1 },
        score: 0.8,
        tops: [],
    };
    const words = speech(8, "a tak to celý skončilo no");
    const face = heads(0, 30, () => PERSON);
    const context = contextWith({ layout: [...WHOLE_CLIP] });
    const wild = contextWith({ layout: [...WHOLE_CLIP], look: { ...OWNERS_LOOK, zooms: "many" } });

    test("the picture stops after the sentence and the layer covers that one frame", () => {
        const [move] = depthMove.propose(factsWith([steady, ...words, ...face]), wild);
        const edit = editWith(move);
        const [layer] = edit.layers?.media ?? [];
        const still = edit.clips.find((clip) => clip.speed < 1);
        expect(layer).toMatchObject({ behind: "person", look: "depth", source: "movie" });
        expect(still?.fromUs).toBeGreaterThanOrEqual(layer.startUs);
        expect(still?.toUs).toBeLessThanOrEqual(layer.endUs);
        expect(edit.matte).toBe("a.mp4.matte.json");
    });

    test("no cut-out, no move", () => {
        expect(depthMove.propose(factsWith([...words, ...face]), wild)).toEqual([]);
        // It is the loudest camera move, so only a clip that wants many zooms gets it.
        expect(depthMove.propose(factsWith([steady, ...words, ...face]), context)).toEqual([]);
    });
});

describe("the game interface over real life", () => {
    const words = [
        ...speech(2, "ty vole to bylo něco"),
        ...speech(8, "vole on spadnul"),
        ...speech(15, "no vole a pak"),
        ...speech(20, "to je vole konec"),
    ];
    const face = heads(0, 30, () => PERSON);
    const context = contextWith({
        layout: [...WHOLE_CLIP],
        look: { ...contextWith().look, mode: "wild" },
    });

    test("each filler word costs one life, and the last one ends the mission", () => {
        const [bar] = gameInterface.propose(factsWith([...words, ...face]), context);
        const texts = bar.ops.flatMap((op) => (op.op === "text" ? [op.text] : []));
        expect(texts).toContain("HP ■■■■");
        expect(texts).toContain("HP ■■■□");
        expect(texts.at(-1)).toBe("MISE SELHALA");
        expect(bar.reason).toContain("4 times");
        expect(layoutAt(context.layout, 2)?.kind).toBe("head");
    });

    test("a game has its own interface, and three words are no habit", () => {
        expect(gameInterface.propose(factsWith([webcam, ...words, ...face]), context)).toEqual([]);
        expect(gameInterface.propose(factsWith([...words.slice(0, 10), ...face]), context)).toEqual([]);
    });
});

test("a reaction first and three hooks do not both start the clip", () => {
    const star = (effect: string, score: number): Proposal => ({
        id: effect,
        effect,
        atSec: 0,
        toSec: 1.5,
        size: "star",
        reason: "",
        score,
        ops: [{ op: "speed", from: 10, to: 11, factor: 1, replayAt: 0 }],
        state: "proposed",
    });
    expect(withinBudget([star(reactionFirst.id, 0.8), star("three-hooks", 0.7)])).toHaveLength(1);
    expect(breathingLayout.offAtFirst).toBe(true);
});
