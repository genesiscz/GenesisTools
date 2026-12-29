import type { TextLook } from "@genesiscz/utils/recording-editor/text-look";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { colorLight, contrast, greyLight } from "./light";
import type { Backdrop } from "./place-text";

/** Whether the letters can be read on the picture behind them, and what a look gets when they cannot. */

/**
 * What WCAG 2.2 asks for letters of the usual size (1.4.3). It allows 3 for large ones, but over a green game that moves
 * white letters with 3.5 were hard to read.
 */
export const LEAST_CONTRAST = 4.5;
const LIGHT = "#FFFFFF";
const DARK = "#101014";
/** An edge this wide, or a box this dense, carries the letters by itself. */
const OWN_EDGE = 0.04;
const OWN_BOX = 0.5;
/** Behind this much detail an edge is lost, and only a box helps. */
const BUSY = 42;

export type Help = "edge" | "box";

export const isLight = (look: TextLook, color?: string) => colorLight(color ?? look.fill.color) > 0.3;

/** The colour that the letters stand on by the look itself, or null when they stand on the picture. */
function ownGround(look: TextLook): string | null {
    const [edge] = look.outline;

    if (edge && edge.width >= OWN_EDGE) {
        return edge.color;
    }

    return look.box && look.box.opacity >= OWN_BOX ? look.box.color : null;
}

/** The contrast of the letters with what they stand on, at the worst part of it. */
export function letterContrast(look: TextLook, back: Backdrop | undefined, color?: string): number | null {
    const letters = colorLight(color ?? look.fill.color);
    const ground = ownGround(look);

    if (ground) {
        return contrast(letters, colorLight(ground));
    }

    if (!back) {
        return null;
    }

    // One bright spot does not hide a word, and an average hides the spot.
    const worst = isLight(look, color) ? (back.bright + back.brightest) / 2 : (back.bright + back.darkest) / 2;
    return contrast(letters, greyLight(worst));
}

export function helpFor(look: TextLook, back: Backdrop | undefined, color?: string): Help | null {
    const now = letterContrast(look, back, color);

    if (now === null || now >= LEAST_CONTRAST) {
        return null;
    }

    return back && back.rough > BUSY && !look.box ? "box" : "edge";
}

/** The look with a stronger edge, or on a dense box, in the colour that its letters are not. */
export function helped(look: TextLook, help: Help, letters?: string): TextLook {
    const color = isLight(look, letters) ? DARK : LIGHT;
    const change =
        help === "edge"
            ? { outline: [{ color, width: 0.08 }, ...look.outline.slice(0, 2)] }
            : { box: { around: "line", shape: "round", color, opacity: 0.66, padX: 0.3, padY: 0.16 } };
    return textLookSchema.parse({ ...look, ...change });
}
