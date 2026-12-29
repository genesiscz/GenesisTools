import { type GameView, gameCut, type Size, showsAll, WHOLE } from "../crop";
import { type Box, type FactsFile, factsOf } from "../facts";
import { boardsIn, gameIn, isAlways, stillIn } from "../game-view";
import { headFactsIn, personsIn, reachOfAll } from "./persons";

/**
 * Which part of the stream a wide picture shows. The stream is wide too, so a closer picture is worth it only when it
 * leaves something out: the window of the camera, the names of donors, the bar with the goal. In return it may cut
 * nothing that a viewer reads.
 */

interface Span {
    fromSec: number;
    toSec: number;
}

/** Only a closer picture of the game leaves the window of the camera out. Up to here it stays sharp. */
const LEAST = { game: 0.66, stream: 0.8 };
/** A line that touches the lower edge of a wide picture looks cut. */
const BELOW_LINE = 0.03;
/** A picture stands to the left of a line of the stream, as wide as the line is high, and nobody reads it. */
const ICON = 1.8;
/** A text that stands this long is read, and so is one in letters as large as this. */
const READ = { readings: 3, tall: 0.05, most: 12 };
/** A board that shows for less than this in a stretch was closed already, or opens for the next one. */
const BOARD_SEC = 2;
/** So many of the lines of a board have to stand for a while. An upright picture asks for more: it cuts most of them. */
export const BOARD_LINES = 3;
/** A board whose middle is this near to the middle of the picture stands in it. */
const CENTRE = 0.12;
/** With so many lines at once the game is a page that is read as a whole. Each one stands for a second at least. */
const PAGE = { lines: 10, standsSec: 1 };
/** So much of a text may be missing before it looks cut, and so little of it may still show. */
const PART = { least: 0.05, most: 0.95 };
/** The hair above a face and the neck below it, in heights of the face. */
const HEAD = { above: 0.75, below: 0.35 };

const lengthIn = (own: Span, span: Span) => Math.min(own.toSec, span.toSec) - Math.max(own.fromSec, span.fromSec);

/** The words say where a board begins, and rarely where it ends. One in the middle is as wide to the other side. */
function centred(box: Box): Box {
    if (Math.abs(box.x + box.width / 2 - 0.5) > CENTRE) {
        return box;
    }

    const half = Math.min(0.5, Math.max(0.5 - box.x, box.x + box.width - 0.5));
    return { ...box, x: 0.5 - half, width: 2 * half };
}

/** The boards that are open in a stretch. */
export const boardsOf = (facts: FactsFile, span: Span, windows: readonly Box[]): Box[] =>
    boardsIn(facts, span, windows, BOARD_LINES)
        .filter((board) => lengthIn(board, span) >= BOARD_SEC)
        .map(({ box }) => centred(box));

/** What the game writes for a viewer to read, the longest and the largest texts first. */
function textsIn(facts: FactsFile, span: Span, windows: readonly Box[], least: number): Box[] {
    const isIn = (outer: Box, { x, y, width, height }: Box) =>
        x + width / 2 >= outer.x &&
        x + width / 2 <= outer.x + outer.width &&
        y + height / 2 >= outer.y &&
        y + height / 2 <= outer.y + outer.height;
    return factsOf(facts, "screen-text")
        .filter(({ atSec, toSec = atSec, readings = 1, box }) => {
            const isNow = atSec <= span.toSec && toSec >= span.fromSec;
            return isNow && (readings >= least || box.height >= READ.tall);
        })
        .filter((line) => !isAlways(facts, line) && !windows.some((window) => isIn(window, line.box)))
        .sort((a, b) => (b.readings ?? 1) * b.box.height - (a.readings ?? 1) * a.box.height)
        .map(({ box }) => box);
}

export const readIn = (facts: FactsFile, span: Span, windows: readonly Box[]): Box[] =>
    textsIn(facts, span, windows, READ.readings).slice(0, READ.most);

/** How much of a box a part of the picture shows. */
export function shareIn(crop: Box, box: Box): number {
    const width = Math.min(box.x + box.width, crop.x + crop.width) - Math.max(box.x, crop.x);
    const height = Math.min(box.y + box.height, crop.y + crop.height) - Math.max(box.y, crop.y);
    return (Math.max(0, width) * Math.max(0, height)) / Math.max(1e-6, box.width * box.height);
}

/** Whether a part of the picture cuts a text in two. */
export const cutsText = (crop: Box, texts: readonly Box[]): boolean =>
    texts.some((text) => {
        const share = shareIn(crop, text);
        return share > PART.least && share < PART.most;
    });

/** A game that is a page of names, buttons and chat: a part of it says nothing. */
export function isPageOfLines(facts: FactsFile, span: Span): boolean {
    const seconds = factsOf(facts, "screen-text")
        .filter((line) => !isAlways(facts, line))
        .reduce((sum, { atSec, toSec = atSec }) => {
            const line = { fromSec: atSec, toSec: toSec + PAGE.standsSec };
            return sum + Math.max(0, lengthIn(line, span));
        }, 0);
    return seconds >= PAGE.lines * (span.toSec - span.fromSec);
}

const withIcon = ({ x, y, width, height }: Box, source: Size): Box => {
    const room = Math.min(x, (ICON * Math.min(height, 0.05) * source.height) / source.width);
    return { x: x - room, y, width: width + room, height };
};

/** The game in a picture of this shape. `windows`: his cameras; `cutOut`: he stands in front of the game without one. */
export function wideGame({
    facts,
    span,
    windows,
    cutOut,
    aspect,
    source,
}: {
    facts: FactsFile;
    span: Span;
    windows: readonly Box[];
    cutOut: boolean | undefined;
    aspect: number;
    source: Size;
}): Box {
    const game = gameIn(facts, span, windows, cutOut);
    const view: GameView = {
        ...{ aspect, source, ...game, least: aspect >= 1.5 ? LEAST.game : undefined },
        panels: boardsOf(facts, span, windows),
        lines: game.lines.map((line) => ({ ...line, height: Math.min(1 - line.y, line.height + BELOW_LINE) })),
        still: [...game.still.map((box) => withIcon(box, source)), ...readIn(facts, span, windows)],
    };
    return gameCut(view).crop;
}

/** Where each head usually is, with the hair and the neck. */
function headsOf(facts: FactsFile, span: Span): Box[] {
    return personsIn(facts, span, WHOLE).flatMap((person) => {
        const reach = reachOfAll([person]);
        const own = headFactsIn(facts, span, WHOLE).filter(
            ({ box }) => reach && box.x + box.width / 2 >= reach.x && box.x + box.width / 2 <= reach.x + reach.width
        );

        if (!reach || own.length === 0) {
            return [];
        }

        const top = Math.max(0, Math.min(...own.map(({ box }) => box.y - HEAD.above * box.height)));
        const bottom = Math.min(1, Math.max(...own.map(({ box }) => box.y + (1 + HEAD.below) * box.height)));
        return [{ x: Math.max(0, reach.x), y: top, width: Math.min(1, reach.width), height: bottom - top }];
    });
}

/**
 * The stream a little closer, so that its frames stay outside: all of them, else the largest one that can go. The whole
 * stream when that would cut a head, a window, a board or a text.
 */
export function cleanStream({
    facts,
    span,
    windows,
    aspect,
    source,
}: {
    facts: FactsFile;
    span: Span;
    windows: readonly Box[];
    aspect: number;
    source: Size;
}): Box {
    const frames = stillIn(facts, span, windows).sort((a, b) => b.width * b.height - a.width * a.height);

    if (frames.length === 0) {
        return WHOLE;
    }

    const texts = readIn(facts, span, windows);
    const whole = [...windows, ...headsOf(facts, span), ...boardsOf(facts, span, windows)];
    const without = (out: readonly Box[]): Box | null => {
        const others = [...frames.filter((frame) => !out.includes(frame)), ...texts];
        const { crop } = gameCut({
            ...{ aspect, source, persons: [], picture: WHOLE, moving: [], lines: [], least: LEAST.stream },
            // What has to go costs as much as a camera that shows twice.
            ...{ windows: out.map((box) => withIcon(box, source)), still: others, panels: whole },
        });
        const isClean =
            whole.every((box) => showsAll(crop, box)) &&
            out.every((box) => shareIn(crop, box) <= PART.least) &&
            !cutsText(crop, others);
        return isClean ? crop : null;
    };
    return (
        [frames, ...frames.map((frame) => [frame])].reduce<Box | null>((best, out) => best ?? without(out), null) ??
        WHOLE
    );
}
