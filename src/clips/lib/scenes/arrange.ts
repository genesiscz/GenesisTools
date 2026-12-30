import { clamp, cropOf, gameCut, middleOf, place, type Size, WHOLE } from "../crop";
import { type Box, type FactsFile, factsOf } from "../facts";
import { gameIn, insideOf } from "../game-view";
import type { LayoutSpan, Stack } from "../layout";
import { median } from "../motion";
import type { ParamValues } from "../params";
import { bandsOf, type StackWishes, steadyStack } from "../stack";
import { backdrops, coversOn } from "./backdrop";
import { closerCamera } from "./camera-closer";
import { columnsOf } from "./columns";
import { cornerFor } from "./corner";
import { faceAlone } from "./face-alone";
import { roomFor } from "./head-room";
import {
    isFull,
    isPerson,
    type LayoutBand,
    type LayoutCard,
    type LayoutRow,
    layoutRow,
    type Part,
    type PartBoxes,
} from "./layouts";
import { personsIn, placeForAll } from "./persons";
import type { FoundPeople } from "./side-by-side";
import { shotsOf } from "./speaker";
import { cleanStream, wideGame } from "./wide-game";

/** One part of the source at its place in the finished picture. */
export interface PlacedPart {
    part: Part;
    /** What it shows, 0..1 of the source. Its shape is the shape of `canvas`. */
    source: Box;
    /** Where it stands, 0..1 of the finished picture. */
    canvas: Box;
    shape: "rect" | "rounded" | "circle";
    /** "backdrop": a soft copy behind the others. "cover": a soft piece of the wall over a text that is cut in half. */
    role?: "backdrop" | "cover";
}

/** What a stretch of the clip shows, from the bottom to the top. Empty: the movie itself, cut or followed. */
export function partsOf(span: LayoutSpan | undefined): PlacedPart[] {
    if (span?.kind === "parts") {
        return span.parts;
    }

    if (span?.kind !== "stack") {
        return [];
    }

    const { face, game } = bandsOf(span);
    const row = (part: Part, source: Box, { top, height }: { top: number; height: number }): PlacedPart => ({
        part,
        source,
        canvas: { x: 0, y: top, width: 1, height },
        shape: "rect",
    });
    return [...(game.height > 0 ? [row("game", span.game, game)] : []), row("camera", span.webcam, face)];
}

/**
 * Where a box of the source stands in the finished picture; the upper part wins where two show it. With `only` it is
 * measured on that part, also when it lies beside what the part shows.
 */
export function placedOn(parts: readonly PlacedPart[], box: Box, only?: Part): Box | null {
    const { x, y } = middleOf(box);
    const part = parts.findLast(
        ({ part, source, role }) =>
            !role &&
            (only !== undefined
                ? part === only
                : x >= source.x && x <= source.x + source.width && y >= source.y && y <= source.y + source.height)
    );

    if (!part) {
        return null;
    }

    const { source, canvas } = part;
    return {
        x: canvas.x + ((box.x - source.x) / source.width) * canvas.width,
        y: canvas.y + ((box.y - source.y) / source.height) * canvas.height,
        width: (box.width / source.width) * canvas.width,
        height: (box.height / source.height) * canvas.height,
    };
}

export interface ArrangeInput {
    row: LayoutRow;
    boxes: PartBoxes;
    /** Parts whose box a person drew: they show what he drew, and the picture decides nothing about them. */
    byHand: ReadonlySet<Part>;
    values: ParamValues;
    facts: FactsFile;
    span: { fromSec: number; toSec: number };
    source: Size;
    canvas: Size;
    /** What is chosen for the whole clip. */
    wishes?: StackWishes;
    /** He stands in front of the game without a window around him. */
    cutOut?: boolean;
    /** No head loses its top or its chin (stack.ts). */
    wholeHeads?: boolean;
    /** The two people in the camera, when it holds two. */
    people?: FoundPeople;
}

const HAIR = 0.6;

/** The head as it usually stands in a box, with hair or a cap; null when nobody was seen there. */
export function headIn(facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box): Box | null {
    const heads = factsOf(facts, "head").filter((head) => {
        const { x, y } = middleOf(head.box);
        return (
            head.atSec >= span.fromSec &&
            head.atSec <= span.toSec &&
            x > box.x &&
            x < box.x + box.width &&
            y > box.y &&
            y < box.y + box.height
        );
    });

    if (heads.length === 0) {
        return null;
    }

    const usual = (of: (box: Box) => number) => median(heads.map((head) => of(head.box)));
    const height = usual((head) => head.height);
    const y = Math.max(0, usual((head) => head.y) - HAIR * height);
    return {
        x: place(usual((head) => head.x)),
        y: place(y),
        width: place(usual((head) => head.width)),
        height: place(usual((head) => head.y) + height - y),
    };
}

const numberOf = (value: ParamValues[string] | undefined): number | null => (typeof value === "number" ? value : null);
const placeOf = (value: ParamValues[string] | undefined) =>
    value && typeof value === "object" && "x" in value && !("width" in value) ? value : null;

/** The camera above or below the game: its seam is searched, so that nothing of the game is cut in half. */
const SEAMED: ReadonlySet<string> = new Set(["split", "camera-below", "half", "detail", "camera-full"]);

/** How a layout shows this stretch of the clip, in time order: one that cuts between two people is several. */
export function layOut(input: ArrangeInput): LayoutSpan[] {
    const { row, boxes, byHand, facts, span, people } = input;

    if (row.id === "camera-full" && !isFull(boxes.camera)) {
        return faceAlone(input) ?? [arrange(input)];
    }

    if (!row.turns) {
        return [arrange(input)];
    }

    const shots = people && boxes.camera ? shotsOf(facts, span, boxes.camera) : [];

    if (!people || shots.length === 0) {
        // Nobody can tell who speaks, so both show.
        return [arrange({ ...input, row: layoutRow("two-people") })];
    }

    const [above, below] = row.turns;
    return shots.map(({ side, fromSec, toSec }) => {
        const part = side === people.above ? above : below;
        // His box is made for a half of the picture. For the whole height he gets all of the camera that is his.
        const own = byHand.has(part) ? boxes : { ...boxes, [part]: people[side].region };
        // Each shot stands where he sits then: after a cut nobody sees that the picture moved a little.
        const source = shownIn(part, WHOLE, { ...input, boxes: own, span: { fromSec, toSec } });
        return {
            kind: "parts",
            fromSec,
            toSec,
            layout: row.id,
            parts: [{ part, source, canvas: WHOLE, shape: "rect" }],
        };
    });
}

/** How a layout shows this stretch of the clip. Its parts have to be there (`blockedBy`). */
export function arrange(given: ArrangeInput): LayoutSpan {
    const input = given.row.id === "camera-wide" ? withRoom(given) : given;
    const { row, boxes, values, span } = input;
    const { camera } = boxes;

    if (row.id === "camera-full" && isFull(camera)) {
        return { kind: "head", ...span, layout: row.id };
    }

    if (row.id === "as-streamed") {
        return streamed(input);
    }

    if (SEAMED.has(row.id) && camera && !isFull(camera)) {
        const stack = seamed(input, camera);
        const cards = row.cards.flatMap((card) => cardOf(card, input, partsOf(stack)));
        const own = { ...stack, layout: row.id };
        return cards.length === 0
            ? own
            : { kind: "parts", ...span, layout: row.id, parts: [...partsOf(stack), ...cards] };
    }

    const bands = values.swap === true ? [...row.bands].reverse() : row.bands;
    const heights = heightsOf(bands, input);
    // Rows that leave room stand in the middle, on the soft copy.
    const all = heights.reduce((sum, height) => sum + height, 0);
    let top = clamp((row.middle ?? 0.5) - all / 2, 0, 1 - all);
    const rows = bands.flatMap((band, index) => {
        const height = heights[index];
        const y = top;
        top += height;
        return columnsOf(band, height, input).map(({ part, x, width }): PlacedPart => {
            const canvas = { x, y: place(y), width, height: place(height) };
            return { part, source: shownIn(part, canvas, input, band.height === "whole"), canvas, shape: "rect" };
        });
    });
    const behind = row.backdrop ? backdrops(row.backdrop, rows, given) : [];
    const covers = row.id === "camera-wide" ? coversOn(rows, given) : [];
    const cards = row.cards.flatMap((card) => cardOf(card, input, rows));
    return { kind: "parts", ...span, layout: row.id, parts: [...behind, ...rows, ...covers, ...cards] };
}

/** The picture of the stream, without a banner at its edge where that cuts nothing else. */
function streamed({ boxes, values, facts, span, source, canvas }: ArrangeInput): LayoutSpan {
    const layout = "as-streamed";
    const view = { facts, span, source, windows: smallCameras(boxes), aspect: canvas.width / canvas.height };
    // A camera that fills the picture has no small window beside it, so cleaning finds nothing: it comes closer instead.
    const closer =
        values.clean !== false && isFull(boxes.camera)
            ? closerCamera({ facts, span, source, aspect: view.aspect })
            : null;
    const crop = closer && "crop" in closer ? closer.crop : values.clean === false ? WHOLE : cleanStream(view);

    // A narrower shape than the canvas can cut height only, at the whole width.
    if (crop.width >= 1 && crop.height >= 1) {
        const why = closer && "why" in closer ? closer.why : undefined;
        return { kind: "source", ...span, layout, ...(why ? { why } : {}) };
    }

    return { kind: "parts", ...span, layout, parts: [{ part: "picture", source: crop, canvas: WHOLE, shape: "rect" }] };
}
/** The camera shows as much beside the head as it needs. A box that a person drew shows as he drew it. */
function withRoom(input: ArrangeInput): ArrangeInput {
    const { boxes, byHand, values, facts, span, source, canvas } = input;
    const { camera } = boxes;

    if (!camera || (byHand.has("camera") && values.room === undefined)) {
        return input;
    }

    const box = isFull(camera) ? camera : insideOf(camera);
    return {
        ...input,
        boxes: { ...boxes, camera: roomFor({ facts, span, box, source, canvas, share: numberOf(values.room) }) },
    };
}

/** The height that a person gave the first row. What another layout left behind does not count where there is no control. */
const chosenHeight = ({ row, values }: Pick<ArrangeInput, "row" | "values">): number | null =>
    row.params.some(({ id }) => id === "height") ? numberOf(values.height) : null;

function seamed(input: ArrangeInput, camera: Box): Stack {
    const { row, boxes, byHand, values, facts, span, source, canvas, wishes } = input;
    const first = row.bands[0];
    const height =
        row.id === "camera-full"
            ? 1
            : (chosenHeight(input) ?? (typeof first.height === "number" ? first.height : null));
    return {
        ...steadyStack({
            cutOut: input.cutOut,
            wholeHeads: input.wholeHeads,
            facts,
            fact: { ...span, box: camera },
            source,
            canvas,
            wishes: {
                faceHeight: height ?? wishes?.faceHeight ?? null,
                swap: (first.parts[0] === "game") !== (values.swap === true) || (wishes?.swap ?? false),
                facePart: wishes?.facePart ?? null,
                gamePart: byHand.has("game") ? (boxes.game ?? null) : (wishes?.gamePart ?? null),
                alone: row.id === "camera-full" || (wishes?.alone ?? false),
            },
        }),
        ...span,
    };
}

function heightsOf(bands: readonly LayoutBand[], input: ArrangeInput): number[] {
    const { boxes, source, canvas } = input;
    const chosen = chosenHeight(input);
    const fixed = bands.map((band) => {
        if (band.height === "rest") {
            return null;
        }

        if (band.height === "whole") {
            const { width, height } = boxes[band.parts[0]] ?? WHOLE;
            const tall = (height * source.height) / (width * source.width);
            return Math.min(1, (tall * canvas.width) / canvas.height);
        }

        const isCamera = band.parts[0].startsWith("camera");
        return isCamera && chosen !== null ? chosen : typeof band.height === "number" ? band.height : 0.4;
    });
    const left = 1 - fixed.reduce((sum: number, height) => sum + (height ?? 0), 0);
    const open = fixed.filter((height) => height === null).length;
    return fixed.map((height) => height ?? left / open);
}

/** The part of its box that a part shows at a place of this shape. */
function shownIn(part: Part, at: Box, input: ArrangeInput, isWhole = false): Box {
    const { boxes, byHand, facts, span, source, canvas } = input;
    const box = boxes[part] ?? WHOLE;
    const aspect = (at.width * canvas.width) / (at.height * canvas.height);

    if (isWhole) {
        return cropOf({ within: box, aspect, centre: middleOf(box), source });
    }

    if (part.startsWith("camera")) {
        const head = headIn(facts, span, box);
        const within = isFull(box) || isPerson(part) || byHand.has(part) ? box : insideOf(box);
        const usual = middleOf(head ?? box);
        const crop = cropOf({ within, aspect, centre: usual, source });
        const x = placeForAll(personsIn(facts, span, box), crop.width, usual.x);
        return cropOf({ within, aspect, centre: { ...usual, x }, source });
    }

    if (part !== "game" || byHand.has("game")) {
        return cropOf({ within: box, aspect, centre: middleOf(box), source });
    }

    const windows = smallCameras(boxes);
    return canvas.width > canvas.height
        ? wideGame({ facts, span, windows, cutOut: input.cutOut, aspect, source })
        : gameCut({ aspect, source, ...gameIn(facts, span, windows, input.cutOut) }).crop;
}

/** The windows of the cameras. One that fills the picture is no window on the game. */
export const smallCameras = (boxes: PartBoxes): Box[] =>
    [boxes.camera, boxes["camera-2"]].flatMap((box) => (box && !isFull(box) ? [box] : []));

/** A circle shows the head and not the room: so many heights of the head, with hair. */
const CLOSE = 1.55;
const CARD_SHAPE = { least: 1, most: 1.6 };

function cardOf(card: LayoutCard, input: ArrangeInput, below: readonly PlacedPart[]): PlacedPart[] {
    const { boxes, values, facts, span, source, canvas } = input;
    const box = boxes[card.part];

    if (!box || (card.optional && isFull(box))) {
        return [];
    }

    const width = numberOf(values.width) ?? card.width;
    const isRound = card.shape === "circle";
    const own = (box.width * source.width) / (box.height * source.height);
    const aspect = isRound ? 1 : clamp(own, CARD_SHAPE.least, card.most ?? CARD_SHAPE.most);
    const height = (width * canvas.width) / aspect / canvas.height;
    const wanted =
        placeOf(values.place) ?? (card.place === "corner" ? cornerFor({ width, height }, input, below) : card.place);
    const at = {
        x: place(clamp(wanted.x - width / 2, 0, 1 - width)),
        y: place(clamp(wanted.y - height / 2, 0, 1 - height)),
        width: place(width),
        height: place(height),
    };
    const head = card.part.startsWith("camera") ? headIn(facts, span, box) : null;

    if (!isRound || !head) {
        const near = below.length > 0 ? shownIn(card.part, at, input) : box;
        return [{ part: card.part, source: near, canvas: at, shape: card.shape }];
    }

    const tall = Math.min(box.height, head.height * CLOSE);
    const wide = Math.min(box.width, (tall * source.height) / source.width);
    const centre = middleOf(head);
    const within = {
        x: clamp(centre.x - wide / 2, box.x, box.x + box.width - wide),
        y: clamp(centre.y - tall / 2, box.y, box.y + box.height - tall),
        width: wide,
        height: tall,
    };
    return [
        {
            part: card.part,
            source: cropOf({ within, aspect: 1, centre: middleOf(within), source }),
            canvas: at,
            shape: "circle",
        },
    ];
}
