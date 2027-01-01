import { focusAt } from "@genesiscz/utils/recording-editor/focus-track";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { planCamera } from "../camera-path";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, defineFact, layout, type Moment, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import { factsOf } from "../facts";
import { clamp, type HeadFact, headWindow, layoutAt, middleOf } from "../layout";
import { median, motionIn, sceneCuts, shaking } from "../motion";
import { defineParams, type ValuesOf } from "../params";
import type { ClipContext } from "../proposals";
import { sec } from "./make";

const MIN_TURN_SEC = 0.6;
const JOIN_SEC = 0.45;
const HOLD_SEC = { min: 1, max: 3 };
/** The part of the picture that changes this much more than it usually does is what he looks at. */
const MOVES_MORE = 2;
const MIN_MOTION = 1.5;
const CUT_NEAR_SEC = 0.35;
const SHORTEST_LOOK_SEC = 0.6;
const SEEN_FIRST_SEC = 0.85;
const STEPS = 6;

const PARAMS = defineParams([
    {
        id: "hold",
        label: "How long it looks there",
        kind: "number",
        min: 0.6,
        max: 6,
        step: 0.1,
        unit: "seconds",
        default: null,
        main: true,
    },
    {
        id: "move",
        label: "Time to get there",
        kind: "number",
        min: 0.15,
        max: 1.2,
        step: 0.05,
        unit: "seconds",
        default: 0.45,
        main: true,
    },
    {
        id: "far",
        label: "How far it goes",
        kind: "number",
        min: 0.4,
        max: 1.4,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
    },
    {
        id: "side",
        label: "To which side",
        kind: "choice",
        options: [
            { id: "left", title: "To the left" },
            { id: "right", title: "To the right" },
        ],
        default: null,
    },
]);

interface Turn {
    fromSec: number;
    toSec: number;
    side: "left" | "right";
    degrees: number;
    x: number;
}

/** The stretches in which the largest face looks to one side. */
function turnsOf(facts: FactsFile, leastDegrees: number): Turn[] {
    const frames = new Map<number, HeadFact>();

    for (const head of factsOf(facts, "head")) {
        const known = frames.get(head.atSec);

        if (!known || head.box.width * head.box.height > known.box.width * known.box.height) {
            frames.set(head.atSec, head);
        }
    }

    const seen = [...frames.values()].flatMap(({ atSec, box, yaw }) =>
        typeof yaw === "number" ? [{ atSec, yaw, x: middleOf(box).x }] : []
    );
    const usual = median(seen.map(({ yaw }) => yaw));
    const turns: Turn[] = [];

    for (const { atSec, yaw, x } of seen.sort((a, b) => a.atSec - b.atSec)) {
        const degrees = Math.abs(yaw - usual);
        const side = yaw > usual ? "right" : "left";
        const last = turns.at(-1);

        if (degrees < leastDegrees) {
            continue;
        }

        if (last && last.side === side && atSec - last.toSec <= JOIN_SEC && Math.abs(last.x - x) < 0.2) {
            last.toSec = atSec;
            last.degrees = Math.max(last.degrees, degrees);
        } else {
            turns.push({ fromSec: atSec, toSec: atSec, side, degrees, x });
        }
    }

    return turns.filter((turn) => turn.toSec - turn.fromSec >= MIN_TURN_SEC);
}

interface Thing {
    /** The middle of what is there, 0..1 of the source. */
    x: number;
    why: string;
    score: number;
}

/** What stands on that side: another person, or the place where the picture moves far more than it usually does. */
function thingAt(turn: Turn, facts: FactsFile, shown: number): Thing | undefined {
    const beside = (x: number) => (turn.side === "right" ? x - turn.x : turn.x - x);
    // Seen in the same frames as the turned head: the next shot can show somebody else in the same place.
    const others = factsOf(facts, "head").filter(
        (head) =>
            head.atSec >= turn.fromSec &&
            head.atSec <= turn.toSec &&
            head.box.height > 0.08 &&
            beside(middleOf(head.box).x) > shown * 0.6
    );

    if (others.length >= 3) {
        return { x: median(others.map((head) => middleOf(head.box).x)), why: "somebody else is there", score: 0.3 };
    }

    // When the camera itself moves, everything moves more. Then that side has to beat the whole picture.
    const camera = shaking(facts, turn.fromSec, turn.toSec);
    const places = [0.5, 0.7, 0.9, 1.1, 1.4, 1.8]
        .map((step) => turn.x + (turn.side === "right" ? 1 : -1) * step * shown)
        .filter((x) => x >= shown / 2 && x <= 1 - shown / 2 && beside(x) > shown * 0.6)
        .map((x) => {
            const box = { x: x - shown / 2, y: 0, width: shown, height: 1 };
            const now = motionIn(facts, box, turn.fromSec, turn.toSec);
            return { x, now, more: now / Math.max(0.5, motionIn(facts, box, 0, facts.durationSec)) / camera };
        })
        .filter(({ now, more }) => now >= MIN_MOTION && more >= MOVES_MORE)
        .sort((a, b) => b.more - a.more);
    const best = places[0];
    return best
        ? { x: best.x, why: `the picture there moves ${best.more.toFixed(1)} times as much as usual`, score: 0.2 }
        : undefined;
}

/** How much of the width of the source the upright picture shows. */
const shownOf = ({ source, canvas }: ClipContext) => (canvas.width / canvas.height) * (source.height / source.width);

const looked = defineFact<{ turn: Turn; thing: Thing }>({
    id: "looks-aside",
    phrase: "the head turns {turn} degrees or more to a side where something happens",
    none: (scene, read) =>
        turnsOf(scene.facts, read("turn")).length > 0
            ? "the head turns, but nothing moves on that side"
            : "nobody turns the head far enough and long enough",
    numbers: [
        {
            param: {
                id: "turn",
                label: "How many degrees the head must turn",
                kind: "number",
                min: 8,
                max: 60,
                step: 1,
                unit: "count",
                default: null,
            },
            value: { careful: 28, normal: 20, wild: 15 },
            loosest: "least",
        },
    ],
    find({ facts, context }, read) {
        const shown = shownOf(context);
        const least = read("turn");
        return turnsOf(facts, least).flatMap((turn) => {
            const thing = thingAt(turn, facts, shown);
            return thing
                ? [
                      {
                          fromSec: turn.fromSec,
                          toSec: turn.toSec,
                          peakSec: turn.fromSec,
                          score: Math.min(1, 0.4 + thing.score + Math.min(0.3, (turn.degrees - least) / 100)),
                          sure: 0.7,
                          say: `the head turns ${Math.round(turn.degrees)}° to the ${turn.side} for ${(turn.toSec - turn.fromSec).toFixed(1)} s and ${thing.why}`,
                          data: { turn, thing },
                      },
                  ]
                : [];
        });
    },
});

export class LookThere extends ClipEffect<typeof PARAMS> {
    readonly id = "look-there";
    readonly title = "Look there";
    readonly about = "When the head turns, the picture goes to that side, shows what is there and comes back.";
    readonly group = "picture";
    readonly size = "large";
    readonly worth = 0.7;
    readonly needs = ["face"] as const;
    readonly limits = { perClip: { careful: 1, normal: 1, wild: 2 }, apartSec: 4, notWith: [] };
    readonly params = PARAMS;
    readonly when = all(looked, layout("head"));

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const found = looked.of(moment);
        const side = own.side === "left" || own.side === "right" ? own.side : found?.turn.side;
        const span = layoutAt(context.layout, moment.peakSec);
        const camera = planCamera({ facts, shown: shownOf(context), spans: context.layout })?.keys;
        const view = headWindow({ ...context, view: span?.kind === "head" ? span.view : undefined });
        const shown = view.width;

        if (!side) {
            return refuse("nobody turns the head there, so choose a side first");
        }

        if (span?.kind !== "head" || shown >= 1 || !camera) {
            return refuse("the picture shows everything there already");
        }

        const turn = found?.turn ?? { ...moment, side, x: headX(facts, moment.peakSec), degrees: 0 };
        const cuts = sceneCuts(facts);
        // After a cut the viewer has to see who looks before the view goes to what they look at.
        const shot = cuts.filter((atSec) => atSec <= turn.fromSec + CUT_NEAR_SEC).at(-1);
        const fromSec = sec(Math.max(span.fromSec, turn.fromSec, (shot ?? Number.NEGATIVE_INFINITY) + SEEN_FIRST_SEC));
        const cut = cuts.find((atSec) => atSec > fromSec) ?? Number.POSITIVE_INFINITY;
        const room = Math.min(span.toSec, cut - CUT_NEAR_SEC) - fromSec - 2 * own.move;
        const hold = Math.min(own.hold ?? clamp(turn.toSec - turn.fromSec, HOLD_SEC.min, HOLD_SEC.max), room);
        const toSec = fromSec + 2 * own.move + hold;

        if (hold < SHORTEST_LOOK_SEC || (found && fromSec > turn.toSec)) {
            return refuse("the next shot comes before the view could be back");
        }

        const left = (x: number) => clamp(x - shown / 2, 0, 1 - shown);
        const cameraAt = (atSec: number) => left(focusAt(camera, atSec * 1e6)?.x ?? 0.5);
        const isOther = found && side !== found.turn.side;
        const thingX = found && !isOther ? found.thing.x : turn.x + (side === "right" ? 1 : -1) * shown * 0.9;
        const start = cameraAt(fromSec);
        const there = clamp(start + (left(thingX) - start) * own.far, 0, 1 - shown);
        // Seen for a moment already: of two people in one shot the camera may have come to this one only now.
        const looks = [fromSec, fromSec - 0.4].every(
            (atSec) => turn.x >= cameraAt(atSec) && turn.x <= cameraAt(atSec) + shown
        );

        if (found && !looks) {
            return refuse("the person who looks is not in the picture there");
        }

        if (Math.abs(left(thingX) - start) < shown * 0.4) {
            return refuse("that side is in the picture already");
        }

        const track = [
            ...glide({ startSec: fromSec, there, view, moveSec: own.move, back: false, cameraAt }),
            ...glide({ startSec: toSec - own.move, there, view, moveSec: own.move, back: true, cameraAt }),
        ];
        const op: EditOp = {
            op: "layerAdd",
            kind: "video",
            source: "movie",
            name: "Look there",
            startUs: Math.round(fromSec * 1e6),
            endUs: Math.round(toSec * 1e6),
            x: 0.5,
            y: 0.5,
            width: 1,
            crop: track[0].crop,
            track,
        };
        return {
            ops: [op],
            does: `Look to the ${side} at ${clockAt(fromSec)} and back`,
            fromSec,
            toSec,
            values: { hold: sec(hold), side },
        };
    }
}

/** Where the largest head stands around a second, across the source. */
function headX(facts: FactsFile, atSec: number): number {
    const near = factsOf(facts, "head")
        .filter((head) => Math.abs(head.atSec - atSec) <= 1)
        .sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)[0];
    return near ? middleOf(near.box).x : 0.5;
}

/** Starts and lands on the camera path as it is then, so that nothing jumps when the layer comes or goes. */
function glide(way: {
    startSec: number;
    moveSec: number;
    there: number;
    view: ReturnType<typeof headWindow>;
    back: boolean;
    cameraAt: (atSec: number) => number;
}) {
    const round = (value: number) => Math.round(value * 1e5) / 1e5;
    const { width, height, top } = way.view;
    return Array.from({ length: STEPS + 1 }, (_, step) => {
        const t = step / STEPS;
        const atSec = way.startSec + t * way.moveSec;
        const eased = t * t * (3 - 2 * t);
        const from = way.cameraAt(atSec);
        const x = from + (way.there - from) * (way.back ? 1 - eased : eased);
        return {
            atUs: Math.round(atSec * 1e6),
            x: 0.5,
            y: 0.5,
            width: 1,
            crop: { x: round(x), y: round(top), width: round(width), height: round(height) },
        };
    });
}

export const lookThere = new LookThere();
