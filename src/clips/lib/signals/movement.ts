import type { PictureTrack } from "./picture-track";
import { usualOf } from "./series";

export interface Move {
    atSec: number;
    /** How much of his window changed since the frame before, for a thirtieth of a second. */
    stir: number;
    /** How far it went up or down, in thousandths of its height. */
    bob: number;
}

export interface Movement {
    /** Stretches of frames without a gap. */
    looks: Move[][];
    usual: number;
    spread: number;
}

const LONGEST_GAP_SEC = 0.3;
const known = new WeakMap<PictureTrack, Movement>();

/** How he moves in the stretches that were looked at closely. */
export function movementOf(picture: PictureTrack): Movement {
    const saved = known.get(picture);

    if (saved) {
        return saved;
    }

    const looks: Move[][] = [];

    for (const { atSec, stir, bob } of picture.frames) {
        if (stir === undefined || bob === undefined) {
            continue;
        }

        const last = looks.at(-1);
        const move = { atSec, stir, bob };

        if (last && atSec - last[last.length - 1].atSec <= LONGEST_GAP_SEC) {
            last.push(move);
        } else {
            looks.push([move]);
        }
    }

    const { usual, spread } = usualOf(looks.flat().map((move) => move.stir));
    const movement = { looks, usual, spread: Math.max(0.15, spread) };
    known.set(picture, movement);
    return movement;
}

/** The mean stir of the frames of a look between two times, or null without any. */
export function stirIn(look: readonly Move[], fromSec: number, toSec: number): number | null {
    const own = look.filter((move) => move.atSec >= fromSec && move.atSec < toSec);
    return own.length > 0 ? own.reduce((sum, move) => sum + move.stir, 0) / own.length : null;
}
