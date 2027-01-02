import { clamp, middleOf, place, WHOLE } from "../crop";
import { insideOf } from "../game-view";
import type { ArrangeInput } from "./arrange";
import { isFull, type LayoutBand, type Part } from "./layouts";
import { personsIn, reachOfAll } from "./persons";

/** The parts of one row beside each other: their order, and how the width is shared between them. */

/** The share of the width that a face gets. Less cuts his headphones, and more leaves no room for the game. */
const FACE = { least: 0.36, usual: 0.4, most: 0.5 };
/** Room beside the head, as a share of its reach. */
const BESIDE = 1.12;

export interface Column {
    part: Part;
    /** Shares of the width of the finished picture. */
    x: number;
    width: number;
}

/** So much of the width a face needs when its camera fills this height. */
function faceShare(part: Part, height: number, { boxes, byHand, facts, span, source, canvas }: ArrangeInput): number {
    const box = boxes[part] ?? WHOLE;
    const within = isFull(box) || byHand.has(part) ? box : insideOf(box);
    const reach = reachOfAll(personsIn(facts, span, box));

    if (!reach) {
        return FACE.usual;
    }

    const aspect = (BESIDE * reach.width * source.width) / (within.height * source.height);
    return clamp((aspect * height * canvas.height) / canvas.width, FACE.least, FACE.most);
}

export function columnsOf(band: LayoutBand, height: number, input: ArrangeInput): Column[] {
    const { boxes, values } = input;
    const { parts, widths, order } = band;
    const chosen = typeof values.share === "number" ? values.share : null;
    const shares = parts.map((part, index) => {
        const width = widths?.[index] ?? 1 / parts.length;
        return width === "face" ? (chosen ?? faceShare(part, height, input)) : width === "rest" ? null : width;
    });
    const left = 1 - shares.reduce((sum: number, share) => sum + (share ?? 0), 0);
    const open = shares.filter((share) => share === null).length;
    const columns = parts.map((part, index) => ({ part, width: shares[index] ?? left / open }));

    if (order === "stream") {
        const standsAt = (part: Part) => middleOf(boxes[part] ?? WHOLE).x;
        columns.sort((a, b) => standsAt(a.part) - standsAt(b.part));

        if (values.swap === true) {
            columns.reverse();
        }
    }

    return columns.map(({ part, width }, index) => {
        const x = columns.slice(0, index).reduce((sum, column) => sum + column.width, 0);
        return { part, x: place(x), width: place(width) };
    });
}
