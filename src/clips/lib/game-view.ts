import { clamp, type GameView, middleOf, WHOLE } from "./crop";
import type { Box, FactOf, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { movingColumns } from "./motion";
import { type Panel, panelsIn } from "./scenes/panels";

/** Screen text is read once a second, so a line can stand this long before its first and after its last reading. */
const READ_EVERY_SEC = 1;
/** Lines of dialogue stand low and in the middle; a sign, a list of keys and a name do not. */
const LINE = { top: 0.6, offMiddle: 0.12, least: 0.1 };
/** Text that is read in this share of the clip belongs to the stream and not to the moment. */
const ALWAYS = 0.5;
/** Bars that show for less than this in a scene are a change of scene and no reason to cut the picture. */
const MIN_BARS_SEC = 0.5;
/** A still thing larger than this is a menu that the moment is about, and no overlay. */
const MAX_STILL = 0.2;

interface Span {
    fromSec: number;
    toSec: number;
}

export interface GameLine extends Span {
    box: Box;
}

const shared = (a: Span, b: Span) => Math.min(a.toSec, b.toSec) - Math.max(a.fromSec, b.fromSec);

const holds = (outer: Box, box: Box) => {
    const { x, y } = middleOf(box);
    return x >= outer.x && x <= outer.x + outer.width && y >= outer.y && y <= outer.y + outer.height;
};

export const isAlways = (facts: FactsFile, { readings = 1 }: FactOf<"screen-text">) =>
    readings >= ALWAYS * facts.durationSec;

/** Whether a line can stand in this stretch, with the second that the reader may miss before and after it. */
const isReadIn = ({ atSec, toSec = atSec }: FactOf<"screen-text">, span: Span) =>
    shared({ fromSec: atSec - READ_EVERY_SEC, toSec: toSec + READ_EVERY_SEC }, span) > 0;

/** The part of the source that shows the game, when it stands between two bars for a while of this scene. */
export function pictureIn(facts: FactsFile, scene: Span): Box {
    const bars = factsOf(facts, "bars").filter((fact) => shared(fact, scene) >= MIN_BARS_SEC);
    const x = Math.max(0, ...bars.map(({ box }) => box.x));
    const right = Math.min(1, ...bars.map(({ box }) => box.x + box.width));
    return { ...WHOLE, x, width: right - x };
}

/** Lines this near below each other are one message, and one mistake when a crop cuts them. */
const LINES_APART = 0.03;

function asOne(boxes: readonly Box[]): Box[] {
    const joined: Box[] = [];

    for (const box of [...boxes].sort((a, b) => a.y - b.y)) {
        const above = joined.find((other) => {
            const isBelow = box.y - other.y - other.height <= LINES_APART;
            return isBelow && box.x < other.x + other.width && box.x + box.width > other.x;
        });

        if (above) {
            const x = Math.min(above.x, box.x);
            const right = Math.max(above.x + above.width, box.x + box.width);
            const bottom = Math.max(above.y + above.height, box.y + box.height);
            Object.assign(above, { x, width: right - x, height: bottom - above.y });
        } else {
            joined.push({ ...box });
        }
    }

    return joined;
}

/** What stands still over the game while this scene plays: a goal of the stream, a map, a menu. */
export function stillIn(facts: FactsFile, scene: Span, windows: readonly Box[]): Box[] {
    const things = factsOf(facts, "still").filter((fact) => shared(fact, scene) > 0);
    // The reader names lines whose edges are too weak for the other sensor. What both found counts once.
    const texts = factsOf(facts, "screen-text").filter(
        (line) => isAlways(facts, line) && isReadIn(line, scene) && !things.some((thing) => holds(thing.box, line.box))
    );
    return asOne([...things, ...texts].map(({ box }) => box)).filter(
        (box) => !windows.some((window) => holds(window, box)) && box.width * box.height <= MAX_STILL
    );
}

/** The lines of dialogue that the game writes, with the time in which each can stand there. */
export function gameLines(facts: FactsFile, windows: readonly Box[]): GameLine[] {
    return factsOf(facts, "screen-text")
        .filter(
            (line) =>
                line.box.width >= LINE.least &&
                middleOf(line.box).y >= LINE.top &&
                Math.abs(middleOf(line.box).x - 0.5) <= LINE.offMiddle &&
                !isAlways(facts, line) &&
                !windows.some((window) => holds(window, line.box))
        )
        .map(({ atSec, toSec = atSec, box }) => ({
            fromSec: Math.max(0, atSec - READ_EVERY_SEC),
            toSec: Math.min(facts.durationSec, toSec + READ_EVERY_SEC),
            box,
        }));
}

export const during = <T extends Span>(items: readonly T[], span: Span): T[] =>
    items.filter((item) => shared(item, span) > 0);

/** The boards that the game opens in a stretch, and when. */
export const boardsIn = (facts: FactsFile, scene: Span, windows: readonly Box[], least?: number): Panel[] =>
    panelsIn(facts, scene, windows, (line) => isAlways(facts, line), least);

/**
 * Everything that decides which part of the game shows in a stretch. `cutOut`: he stands in front of the game without a
 * window around him, so a part of him may show there too, as it does in the stream.
 */
export function gameIn(
    facts: FactsFile,
    scene: Span,
    windows: readonly Box[],
    cutOut = false
): Omit<GameView, "aspect" | "source"> {
    const panels = boardsIn(facts, scene, windows).map(({ box }) => box);
    const picture = pictureIn(facts, scene);
    // The dark game on both sides of an open board looks like two bars. A board that reaches over them says it is none.
    const isBoard = panels.some(({ x, width }) => x < picture.x && x + width > picture.x + picture.width);
    return {
        windows: cutOut ? [] : windows,
        persons: cutOut ? windows : [],
        picture: isBoard ? WHOLE : picture,
        still: stillIn(facts, scene, windows),
        lines: during(gameLines(facts, windows), scene).map((line) => line.box),
        panels,
        moving: movingColumns(facts, scene, windows),
    };
}

/** So many lines of a page, a chat or a table say that the picture is there to be read. */
const PAGE = { lines: 8, cut: 4 };

/** Whether a stretch shows a page, whose lines a tall crop would cut. */
export function isPage(facts: FactsFile, scene: Span, crop: Box): boolean {
    const lines = factsOf(facts, "screen-text").filter(
        ({ atSec, toSec = atSec, readings = 1 }) => readings >= 2 && shared({ fromSec: atSec, toSec }, scene) > 0
    );
    return lines.length >= PAGE.lines && lines.filter((line) => cutsLine(crop, line)).length >= PAGE.cut;
}

/** Whether a crop cuts a line at its left or right end. `room`: what it wants to have beside it. */
export const cutsLine = (crop: Box, { box }: Pick<GameLine, "box">, room = 0) =>
    box.x < crop.x + room || box.x + box.width > crop.x + crop.width - room;

/** Beside a line that touches the edge of the picture nobody can tell that it is whole. */
export const LINE_ROOM = 0.004;

/** The webcam picture without the frame that streams draw around it, and without the game that a rough box takes in. */
export function insideOf(webcam: Box): Box {
    const inset = 0.015;
    const x = clamp(webcam.x, 0, 1);
    const y = clamp(webcam.y, 0, 1);
    const width = Math.min(webcam.width, 1 - x);
    const height = Math.min(webcam.height, 1 - y);
    return {
        x: x + width * inset,
        y: y + height * inset,
        width: width * (1 - 2 * inset),
        height: height * (1 - 2 * inset),
    };
}
