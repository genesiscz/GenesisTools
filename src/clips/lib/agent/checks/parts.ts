import type { Box } from "../../facts";
import type { View } from "../views";
import { type Grey, LOOK } from "./evidence";

export const STEP_SEC = 1 / LOOK.fps;

/** A stretch of the finished clip, in its own seconds. */
export interface Part {
    fromSec: number;
    toSec: number;
}

export const middleOf = ({ fromSec, toSec }: Part) => (fromSec + toSec) / 2;

/** The stretches in which something holds for frame after frame. */
export function stretches(frames: readonly Grey[], holds: (index: number) => boolean, leastSec: number): Part[] {
    const found: Part[] = [];

    for (const [index, { atSec }] of frames.entries()) {
        const last = found.at(-1);

        if (!holds(index)) {
            continue;
        }

        if (last && atSec - last.toSec < STEP_SEC / 2) {
            last.toSec = atSec + STEP_SEC;
        } else {
            found.push({ fromSec: atSec, toSec: atSec + STEP_SEC });
        }
    }

    return found.filter(({ fromSec, toSec }) => toSec - fromSec >= leastSec);
}

/** A box of the picture in points of a grey frame. */
export interface Cells {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export const cellsOf = ({ x, y, width, height }: Box): Cells => ({
    left: Math.max(0, Math.round(x * LOOK.width)),
    top: Math.max(0, Math.round(y * LOOK.height)),
    right: Math.min(LOOK.width, Math.round((x + width) * LOOK.width)),
    bottom: Math.min(LOOK.height, Math.round((y + height) * LOOK.height)),
});

/** The parts that a viewer takes for one picture each: the face and the game, or the whole. */
export function partsOf(views: readonly View[]): View[] {
    const [main, ...layers] = views;
    const large = layers.filter(({ stands }) => stands.width > 0.9 && stands.height > 0.12);
    const covered = large.reduce((sum, { stands }) => sum + Math.min(1, stands.height), 0) > 0.97;
    return covered || !main ? large : [main, ...large];
}

/** The place of a part without what lies over it: the one below begins where the one above ends. */
export function openPart(view: View, all: readonly View[]): Box {
    const top = Math.max(0, view.stands.y);
    const bottom = Math.min(1, view.stands.y + view.stands.height);
    const above = all.slice(all.indexOf(view) + 1);
    const cutTop = Math.max(
        top,
        ...above.filter(({ stands }) => stands.y <= top + 0.01).map(({ stands }) => stands.y + stands.height)
    );
    const cutBottom = Math.min(
        bottom,
        ...above.filter(({ stands }) => stands.y > top + 0.01).map(({ stands }) => stands.y)
    );
    return { x: 0, y: cutTop, width: 1, height: Math.max(0, cutBottom - cutTop) };
}
