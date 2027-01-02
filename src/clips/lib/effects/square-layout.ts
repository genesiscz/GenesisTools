import { type Built, ClipEffect } from "../clip-effect";
import type { Moment, Scene } from "../conditions";
import { defineParams, type ReadValues } from "../params";
import { SQUARE, type SquareWishes } from "../scenes/square-plan";
import { laidParts, wideParts } from "./wide-layout";

const PARAMS = defineParams([
    { id: "swap", label: "Game above, face below", kind: "switch", default: false, main: true },
]);

/** The layout is planned before any effect runs, so the plan reads this control. */
export const squareWishes = (read: ReadValues): SquareWishes => read(squareLayout.id, PARAMS);

export class SquareLayout extends ClipEffect<typeof PARAMS> {
    readonly id = "square-layout";
    readonly title = "Layout of a square picture";
    readonly about = "In a square picture: the face above the game, only the face, or only the game.";
    readonly group = "picture";
    readonly worth = 0.95;
    readonly needs = [] as const;
    readonly params = PARAMS;
    readonly formats = [SQUARE] as const;
    readonly when = wideParts;

    build(moment: Moment, _values: unknown, { context }: Scene): Built {
        return laidParts(wideParts.of(moment) ?? [], context, "square");
    }
}

export const squareLayout = new SquareLayout();
