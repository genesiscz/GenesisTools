import type { Box, FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";

/** A board of the game that opens for a while and has to be read: a menu, a result, the sound that he has to make. */

/** Lines that appear within this time belong together, because the reader reads once a second. */
const TOGETHER_SEC = 1.5;
/** So many lines make a panel. One or two are a message, and those have their own rule. */
const LINES = 4;
/** It stands there at least this long. */
const LEAST_SEC = 3;
/** And it is a board and no list of numbers in a corner. */
const SIZE = { width: 0.2, height: 0.2, most: 0.75 };
/** Its frame stands around its words. */
const FRAME = { x: 0.035, y: 0.03 };

type Line = FactOf<"screen-text">;

/** The lines of a board stand below or beside each other, this near. A list in a corner and a ticker far below are two. */
const APART = { x: 0.12, y: 0.45 };

const isBoard = ({ width, height }: Box) => width >= SIZE.width && height >= SIZE.height && width * height <= SIZE.most;

const isNear = (a: Box, b: Box) =>
    Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width) <= APART.x &&
    Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height) <= APART.y;

/** The lines that hang together with the first one. */
function beside(first: Line, lines: readonly Line[]): Line[] {
    const found = [first];

    for (const line of found) {
        found.push(...lines.filter((other) => !found.includes(other) && isNear(line.box, other.box)));
    }

    return found;
}

function unionOf(a: Box, b: Box): Box {
    const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)];
    return {
        x,
        y,
        width: Math.max(a.x + a.width, b.x + b.width) - x,
        height: Math.max(a.y + a.height, b.y + b.height) - y,
    };
}

export interface Panel {
    box: Box;
    fromSec: number;
    toSec: number;
}

const middleIn = (box: Box, { x, y, width, height }: Box) => {
    const [across, down] = [x + width / 2, y + height / 2];
    return across >= box.x && across <= box.x + box.width && down >= box.y && down <= box.y + box.height;
};

function around(lines: readonly Line[]): Box {
    const x = Math.max(0, Math.min(...lines.map(({ box }) => box.x)) - FRAME.x);
    const y = Math.max(0, Math.min(...lines.map(({ box }) => box.y)) - FRAME.y);
    const right = Math.min(1, Math.max(...lines.map(({ box }) => box.x + box.width)) + FRAME.x);
    const bottom = Math.min(1, Math.max(...lines.map(({ box }) => box.y + box.height)) + FRAME.y);
    return { x, y, width: right - x, height: bottom - y };
}

/** The panels of a stretch, beside the cameras in it. `always`: lines that belong to the stream and not to the game. */
export function panelsIn(
    facts: FactsFile,
    span: { fromSec: number; toSec: number },
    windows: readonly Box[],
    isAlways: (line: Line) => boolean,
    /** So many of its lines have to stand for a while. */
    least = LINES
): Panel[] {
    const lines = factsOf(facts, "screen-text")
        .filter(({ atSec, toSec = atSec }) => atSec < span.toSec && toSec > span.fromSec)
        .filter((line) => !isAlways(line) && !windows.some((window) => middleIn(window, line.box)))
        .sort((a, b) => a.atSec - b.atSec);
    const panels: Panel[] = [];

    for (const [index, first] of lines.entries()) {
        const near = beside(
            first,
            lines.slice(index).filter(({ atSec }) => atSec - first.atSec <= TOGETHER_SEC)
        );
        const lasting = near.filter(({ atSec, toSec = atSec }) => toSec - atSec >= LEAST_SEC - 1);

        // The signs of a street and the names of cars come and go after a second.
        if (lasting.length < least) {
            continue;
        }

        const box = around(near);
        const toSec = Math.min(span.toSec, Math.max(...lasting.map((line) => (line.toSec ?? line.atSec) + 1)));
        if (!isBoard(box)) {
            continue;
        }

        // The same board with some more lines. One that closed and opened again is a second one, and what would fill the
        // picture together is two things.
        const known = panels.find(
            (panel) =>
                first.atSec - 1 <= panel.toSec + TOGETHER_SEC &&
                (middleIn(panel.box, box) || middleIn(box, panel.box)) &&
                isBoard(unionOf(panel.box, box))
        );

        if (known) {
            known.toSec = Math.max(known.toSec, toSec);
            known.box = unionOf(known.box, box);
        } else {
            panels.push({ box, fromSec: Math.max(span.fromSec, first.atSec - 1), toSec });
        }
    }

    return panels;
}
