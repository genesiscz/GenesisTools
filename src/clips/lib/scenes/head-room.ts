import { clamp, middleOf, place, type Size } from "../crop";
import { type Box, type FactsFile, factsOf } from "../facts";
import { stillIn } from "../game-view";
import {
    acrossOf,
    CUT,
    cutBy,
    headFactsIn,
    inFront,
    isCut,
    personsIn,
    placeForAll,
    reachOfAll,
    withinCamera,
} from "./persons";

/** How much room a head needs beside it. A cap that is cut on every lean looks like a mistake. */

/** A usual head may fill this share of the width, or its owner cannot move without a cut. */
const MOST = 0.75;
/** So many heads are wider than the usual one. */
const USUAL = 0.8;
/** A taller window leaves no room for words above and below it: a hook of two lines, and captions over the buttons. */
const TALLEST = 0.48;
const WIDER_BY = 0.02;
/** A window may be this much wider when that keeps the texts of the stream whole. */
const FOR_TEXTS = 0.05;
/**
 * How far the face may stand from the middle, as a share of the window. A person at its edge looks like a mistake, but
 * one who leans far to one side is better a little off the middle than small.
 */
const ASIDES = [0.08, 0.14, 0.2];
/** So many places across the camera are tried for each window. */
const PLACES = 8;

/** The heads that a window of this camera has to think of. */
const headsOfCamera = (facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box) =>
    inFront(headFactsIn(facts, span, box));

/** Where they stand across the picture, without what lies outside of the camera: no window can cut that. */
const headsIn = (facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box) =>
    headsOfCamera(facts, span, box).map((head) => withinCamera(acrossOf(head), box));

const usualWidth = (heads: ReadonlyArray<{ width: number }>) =>
    heads.map(({ width }) => width).sort((a, b) => a - b)[Math.floor(USUAL * (heads.length - 1))] ?? 0;

/** Whether a crop of this width is too narrow: for one head that it follows, or for all who are in the camera. */
export function isTooWide({
    facts,
    span,
    box,
    shown,
    everybody = true,
}: {
    facts: FactsFile;
    span: { fromSec: number; toSec: number };
    box: Box;
    shown: number;
    everybody?: boolean;
}): boolean {
    const persons = everybody ? personsIn(facts, span, box) : [];
    const reach = persons.length > 1 ? reachOfAll(persons) : null;
    return usualWidth(headsIn(facts, span, box)) > MOST * shown || (reach?.width ?? 0) > shown;
}

/** Without a cut-out: hair and a cap end this far above the face, in heights of the face. */
const ABOVE = 0.7;

/** Where the heads end above, with everything on them, the highest first. */
function topsIn(facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box): number[] {
    const isNow = ({ atSec }: { atSec: number }) => atSec >= span.fromSec && atSec <= span.toSec;
    const tops = factsOf(facts, "matte").flatMap((fact) => fact.tops.filter(isNow).map(({ y }) => y));
    const known = tops.filter((y) => y >= box.y && y <= box.y + box.height);
    const guessed = headsOfCamera(facts, span, box).map((head) => head.box.y - ABOVE * head.box.height);
    return (known.length > 0 ? known : guessed).sort((a, b) => a - b);
}

/** So much air stays above a cap, and so far down a text is one of the upper edge. */
const AIR = 0.02;
const UPPER = 0.2;

/** The upper edge of a window that starts below the texts of the stream, as far as the heads leave room for it. */
function topBelow(texts: readonly Box[], box: Box, tops: readonly number[]): number {
    const highest = tops[Math.floor(CUT.pictures * tops.length)] ?? box.y;
    const ends = texts
        .map((text) => text.y + text.height + AIR / 2)
        .filter((end) => end > box.y && end < box.y + UPPER * box.height && end + AIR <= highest);
    return Math.max(box.y, ...ends);
}

/** What stands still in the picture of a camera: the goals and the names that a stream writes there. */
export const textsIn = (facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box): Box[] =>
    stillIn(facts, span, []).filter(({ x, y, width, height }) => {
        const isBeside = x >= box.x + box.width || x + width <= box.x;
        return !isBeside && y < box.y + box.height && y + height > box.y;
    });

/** The texts of the stream that a window cuts in half: they are shown whole or not at all. */
const halvesOf = ({ x, width }: Box, texts: readonly Box[]): Box[] =>
    texts.filter((text) => {
        const shown = Math.min(x + width, text.x + text.width) - Math.max(x, text.x);
        return shown > 0.05 * text.width && shown < 0.99 * text.width;
    });

/** Two lines closer than this are one thing. */
const LINES_APART = 0.035;
/** Room around the letters, because the reader boxes them tightly. */
const AROUND_TEXT = 0.012;
const AT_EDGE = 0.08;
/** The edge of a cover is soft, so it may lie over the rim of a head now and then. */
const TOUCHED = 0.1;

/** What a window shows of the texts that it cuts in half, where no head comes: these pieces can be covered. */
export function cutTexts({
    facts,
    span,
    box,
    window,
}: {
    facts: FactsFile;
    span: { fromSec: number; toSec: number };
    box: Box;
    window: Box;
}): Box[] {
    const cut = halvesOf(window, textsIn(facts, span, box))
        .filter((text) => text.y + text.height > window.y)
        .sort((a, b) => a.y - b.y);
    const pieces: Box[] = [];

    for (const text of cut) {
        const x = Math.max(window.x, text.x - AROUND_TEXT);
        // What a stream writes near the edge has a frame or a bar around it that reaches to the edge.
        const isAtEdge = text.y - window.y <= AT_EDGE;
        const y = isAtEdge ? window.y : text.y - AROUND_TEXT;
        const right = Math.min(window.x + window.width, text.x + text.width + AROUND_TEXT);
        const bottom = text.y + text.height + AROUND_TEXT;
        const last = pieces.at(-1);
        const isNext = last && y - last.y - last.height <= LINES_APART && x < last.x + last.width && right > last.x;

        if (last && isNext) {
            const end = Math.max(last.x + last.width, right);
            last.x = Math.min(last.x, x);
            last.width = end - last.x;
            // The pieces are in the order of their upper edges, so the earlier one can reach further down.
            last.height = Math.max(last.y + last.height, bottom) - last.y;
        } else {
            pieces.push({ x, y, width: right - x, height: bottom - y });
        }
    }

    const ovals = ovalsIn(facts, span, box);
    return pieces.filter(
        (piece) => ovals.filter((oval) => touches(oval, lettersOf(piece))).length <= TOUCHED * ovals.length
    );
}

/** A piece without the room around its letters. */
const lettersOf = ({ x, y, width, height }: Box): Box => ({
    x: x + AROUND_TEXT,
    y,
    width: Math.max(0, width - 2 * AROUND_TEXT),
    height: Math.max(0, height - AROUND_TEXT),
});

interface Oval {
    x: number;
    y: number;
    wide: number;
    tall: number;
}

/** Each head as an oval with everything on it. A box around it would have corners in which nobody is. */
function ovalsIn(facts: FactsFile, span: { fromSec: number; toSec: number }, box: Box): Oval[] {
    const tops = factsOf(facts, "matte").flatMap((fact) => fact.tops);
    return headsOfCamera(facts, span, box).map((head) => {
        const { x, width } = acrossOf(head);
        const near = tops.filter(({ atSec }) => Math.abs(atSec - head.atSec) <= TOP_NEAR_SEC);
        const top = near.length > 0 ? Math.min(...near.map(({ y }) => y)) : head.box.y - ABOVE * head.box.height;
        const chin = head.box.y + head.box.height;
        return { x, y: (top + chin) / 2, wide: width / 2, tall: (chin - top) / 2 };
    });
}

/** The cut-out and the faces are read at the same pace, but not in the same frames. */
const TOP_NEAR_SEC = 0.15;

function touches({ x, y, wide, tall }: Oval, piece: Box): boolean {
    const nearX = clamp(x, piece.x, piece.x + piece.width);
    const nearY = clamp(y, piece.y, piece.y + piece.height);
    return ((nearX - x) / wide) ** 2 + ((nearY - y) / tall) ** 2 < 1;
}

/**
 * The part of a camera that keeps the head whole and stands still: the narrowest that does, or a little more when that
 * cuts no text of the stream in half. Its height is the whole height of the camera, without the texts above the head.
 */
export function roomFor({
    facts,
    span,
    box,
    source,
    canvas,
    share,
}: {
    facts: FactsFile;
    span: { fromSec: number; toSec: number };
    box: Box;
    source: Size;
    canvas: Size;
    /** What a person chose: so much of the width of the camera. */
    share?: number | null;
}): Box {
    const heads = headsIn(facts, span, box);
    const all = textsIn(facts, span, box);
    // Most texts of a stream stand along its upper edge. Where the head leaves room there, the window starts below them.
    const top = topBelow(all, box, topsIn(facts, span, box));
    const texts = all.filter((text) => text.y + text.height > top);
    const middles = heads.map(({ x }) => x).sort((a, b) => a - b);
    const persons = personsIn(facts, span, box);
    const usual = middles[Math.floor(middles.length / 2)] ?? middleOf(box).x;
    const most = CUT.pictures * heads.length;
    const high = box.y + box.height - top;
    /** The best place for a window of this width: few cut heads first, then whole texts, then the middle of the heads. */
    const best = (width: number, aside = ASIDES[0]) => {
        const free = Math.max(0, box.width - width);
        const middle = persons.length > 1 ? placeForAll(persons, width, usual) : usual;
        const near = clamp(middle - width / 2, box.x, box.x + free);
        const places = Array.from(
            { length: 2 * PLACES + 1 },
            (_, index) => near + (index / PLACES - 1) * aside * width
        );
        return places
            .map((wanted) => {
                const x = clamp(wanted, box.x, box.x + free);
                const window = { x: place(x), y: place(top), width: place(width), height: place(high) };
                const cut = heads.filter((head) => isCut(head, x, width)).length;
                const lost = persons.length > 1 ? cutBy(persons, { x, width }) * heads.length : 0;
                return {
                    window,
                    cut: Math.max(0, cut - most) + lost,
                    halves: halvesOf(window, texts).length,
                    away: Math.abs(x - near),
                };
            })
            .sort((a, b) => a.cut - b.cut || a.halves - b.halves || a.away - b.away)[0];
    };

    if (share) {
        return best(share * box.width).window;
    }

    const calm = (high * source.height * canvas.width) / (TALLEST * canvas.height * source.width);
    const least = Math.min(box.width, calm);
    let first: { window: Box; halves: number } | null = null;

    for (let width = least; width <= box.width; width += WIDER_BY) {
        const tries = ASIDES.map((aside) => best(width, aside));
        const found = tries.find(({ cut }) => cut === 0) ?? tries[0];

        if (first && width > first.window.width + FOR_TEXTS) {
            break;
        }

        if (found.cut === 0 && (!first || found.halves < first.halves)) {
            first = found;
        }

        if (first?.halves === 0) {
            break;
        }
    }

    return first?.window ?? box;
}
