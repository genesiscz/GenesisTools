import { BREATHING, type BreathingValues, breathingBeats } from "./breathing";
import { clamp, cropBetween, cropOf, gameCut, middleOf, place, type Size } from "./crop";
import type { Box, FactOf, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { cutsLine, gameIn, gameLines, insideOf, LINE_ROOM } from "./game-view";
import type { Stack } from "./layout";
import { median } from "./motion";
import { cutBy, cutsHeadsDown, headsDownIn, personsIn, placeDown, placeForAll } from "./scenes/persons";

/** The webcam above and the game below: how high the seam stands and what each half shows. */

/**
 * The steady seam. The face gets its own shape where that lies between these, and moves away from it only when the
 * game needs it: for a whole line of dialogue, or to leave an overlay out.
 */
const SEAM = { least: 0.36, most: 0.5, step: 0.02 };
/** A face that has to show its head whole can take so much, when no usual seam gives it the height. */
const TALLEST_FACE = 0.6;
/** Somebody who is cut away costs more than everything that can be wrong with the game. */
const PERSON_CUT = 20;
/** What a seam away from the shape of the webcam costs, on the scale of the costs in crop.ts. */
const SEAM_COST = 1.5;
/** Hair or a cap stands above the found face, this much of its height. */
const HEAD_TOP = 0.6;

/** Where the person usually is in this scene, with the hair; the middle of the window when nobody was seen. */
function personIn(facts: FactsFile, { fromSec, toSec }: { fromSec: number; toSec: number }, webcam: Box) {
    const heads = factsOf(facts, "head").filter(({ atSec, box }) => {
        const { x, y } = middleOf(box);
        const isNow = atSec >= fromSec && atSec <= toSec;
        return isNow && x > webcam.x && x < webcam.x + webcam.width && y > webcam.y && y < webcam.y + webcam.height;
    });
    return heads.length === 0
        ? middleOf(webcam)
        : {
              x: median(heads.map(({ box }) => middleOf(box).x)),
              y: median(heads.map(({ box }) => box.y + (box.height * (1 - HEAD_TOP)) / 2)),
          };
}

/** What a person wants of the steady layout. Null: the picture itself decides. */
export interface StackWishes {
    faceHeight: number | null;
    swap: boolean;
    facePart: Box | null;
    gamePart: Box | null;
    /** The face fills the whole picture, and the game does not show. */
    alone: boolean;
    /** A person chose the face over the game himself, so a board of the game is no reason to turn them round. */
    asked?: boolean;
}

/** Where the two pictures of a stack stand, 0..1 of the canvas from the top. */
export function bandsOf({ seam, swapped }: Pick<Stack, "seam" | "swapped">) {
    return {
        face: { top: swapped ? 1 - seam : 0, height: seam },
        game: { top: swapped ? 0 : seam, height: 1 - seam },
    };
}

export interface StackInput {
    facts: FactsFile;
    fact: Pick<FactOf<"webcam-box">, "box" | "fromSec" | "toSec">;
    source: Size;
    canvas: Size;
    wishes?: StackWishes;
    /** He stands in front of the game without a window around him. */
    cutOut?: boolean;
    /**
     * No head loses its top or its chin: the face window is placed for that, and takes more of the height when it has
     * to. For a picture as low as the square one, where the face window is wide and low.
     */
    wholeHeads?: boolean;
}

const holds = (box: Box, { x, y }: { x: number; y: number }) =>
    x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;

/** The two pictures of a stacked layout whose face takes `seam` of the height, and what is wrong with them. */
function cutAt({ facts, fact, source, canvas, wishes, seam, cutOut, wholeHeads }: StackInput & { seam: number }): {
    stack: Stack;
    cost: number;
    cutsHead: boolean;
} {
    const { fromSec, toSec, box } = fact;
    // A part that was chosen in one scene is another thing in a scene whose webcam stands somewhere else.
    const own = wishes?.facePart && holds(box, middleOf(wishes.facePart)) ? wishes.facePart : null;
    const persons = own ? [] : personsIn(facts, fact, box);
    const part = (centre: { x: number; y: number }) =>
        cropOf({ within: own ?? insideOf(box), aspect: canvas.width / (canvas.height * seam), centre, source });
    const usual = own ? middleOf(own) : personIn(facts, fact, box);
    const size = part(usual);
    const heads = wholeHeads ? headsDownIn(facts, fact, box) : [];
    const webcam = part({
        x: placeForAll(persons, size.width, usual.x),
        y: heads.length > 0 ? placeDown(heads, size.height, usual.y - size.height / 2) + size.height / 2 : usual.y,
    });
    const cutsHead = cutsHeadsDown(heads, webcam);
    const lost = PERSON_CUT * (cutBy(persons, webcam) + (cutsHead ? 1 : 0));
    const face = { kind: "stack", fromSec, toSec, webcam, seam: place(seam) } as const;

    if (seam >= 1) {
        return { stack: { ...face, game: webcam }, cost: lost, cutsHead };
    }

    const aspect = canvas.width / (canvas.height * (1 - seam));
    const stack = { ...face, ...(wishes?.swap ? { swapped: true as const } : {}) };

    if (wishes?.gamePart) {
        const within = wishes.gamePart;
        const game = cropOf({ within, aspect, centre: middleOf(within), source });
        return { stack: { ...stack, game }, cost: lost, cutsHead };
    }

    const game = gameCut({ aspect, source, ...gameIn(facts, fact, [box], cutOut) });
    return { stack: { ...stack, game: game.crop }, cost: game.cost + lost, cutsHead };
}

/** The layout on the way from one stack to the next, `share` of the way. */
export function stackBetween({
    from,
    to,
    share,
    source,
    canvas,
}: {
    from: Stack;
    to: Stack;
    share: number;
    source: Size;
    canvas: Size;
}): Stack {
    const seam = from.seam + (to.seam - from.seam) * share;
    const part = (a: Box, b: Box, height: number) =>
        cropBetween({ from: a, to: b, share, aspect: canvas.width / (canvas.height * height), source });
    return {
        ...from,
        seam: place(seam),
        webcam: part(from.webcam, to.webcam, seam),
        game: part(from.game, to.game, 1 - seam),
    };
}

/** The seam and the two pictures that are best for the whole time, chosen once, so that nothing moves. */
export function steadyStack(input: StackInput): Stack {
    const { box } = input.fact;
    const chosen = input.wishes?.alone ? 1 : (input.wishes?.faceHeight ?? null);

    if (chosen !== null) {
        return cutAt({ ...input, seam: chosen }).stack;
    }

    const own = (box.width * input.source.width) / (box.height * input.source.height);
    const whole = input.canvas.width / own / input.canvas.height;
    const wanted = clamp(whole, SEAM.least, SEAM.most);
    const steps = Math.round((SEAM.most - SEAM.least) / SEAM.step);
    const usual = Array.from({ length: steps + 1 }, (_, step) => SEAM.least + step * SEAM.step);
    // Lower than usual only for people who need the whole width of a wide camera.
    const seams = [wanted, ...usual, ...(whole < SEAM.least ? [(whole + SEAM.least) / 2, whole] : [])];
    const cutFor = (seam: number) => {
        const { stack, cost, cutsHead } = cutAt({ ...input, seam });
        return { stack, cutsHead, cost: cost + SEAM_COST * Math.abs(seam - wanted) };
    };
    const low = seams.map(cutFor);
    // A head that is whole counts more than anything about the game.
    const safe = low.filter(({ cutsHead }) => !cutsHead);
    const cheapest = (cuts: typeof low) => cuts.reduce((best, cut) => (cut.cost < best.cost - 1e-9 ? cut : best)).stack;

    if (safe.length > 0) {
        return cheapest(safe);
    }

    // Higher than usual only when no usual seam shows the head whole, and no higher than that takes.
    for (let seam = SEAM.most + SEAM.step; seam <= TALLEST_FACE + 1e-9; seam += SEAM.step) {
        const cut = cutFor(seam);

        if (!cut.cutsHead) {
            return cut.stack;
        }
    }

    // No seam has the height: the tallest face shows the most of him.
    return cutFor(TALLEST_FACE).stack;
}

/** The scene in stretches with the face or the game large; null when it has no reason to change. */
export function breathingStacks(input: StackInput, values: BreathingValues = BREATHING): Stack[] | null {
    const { facts, fact } = input;
    const [wide, narrow] = [values.face, values.game].map((seam) => cutAt({ ...input, seam }).stack.game);
    // A long line of the game is whole only while the game is the small one, because that shows more of its width.
    const long = gameLines(facts, [fact.box]).filter(
        (line) => cutsLine(narrow, line, LINE_ROOM) && !cutsLine(wide, line)
    );
    const beats = breathingBeats(facts, fact, { game: narrow, long, values });
    const persons = personsIn(facts, fact, fact.box);
    const cutsSomebody = [values.face, values.game].some(
        (seam) => cutBy(persons, cutAt({ ...input, seam }).stack.webcam) > 0
    );
    return beats.length === 0 || cutsSomebody
        ? null
        : beats.map(({ large, fromSec, toSec }) => ({
              ...cutAt({ ...input, fact: { ...fact, fromSec, toSec }, seam: values[large] }).stack,
              large,
          }));
}
