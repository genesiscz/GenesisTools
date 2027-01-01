import { z } from "zod";
import { hexColor } from "../hex-color";

/**
 * A transition is data: two sides of numbers, the leaving picture and the coming one. The renderer draws the numbers
 * (Render/RenderTransitions.swift) and knows no name. Each value runs over the length of the transition.
 */

/**
 * `[from, to]` goes from one value to the other with the look's ease. `[from, mid, to]` also reaches `mid` at the
 * middle, as a bell (a blur that peaks at the join).
 */
export type Range = [from: number, to: number] | [from: number, mid: number, to: number];

/**
 * What each number of a side can be, at both ends and at every moment between them. RenderTransitions.swift has the
 * same table.
 */
export const SIDE_LIMITS = {
    opacity: [0, 1],
    scale: [0.05, 4],
    blur: [0, 0.3],
    shiftX: [-2, 2],
    shiftY: [-2, 2],
    turn: [-180, 180],
} as const satisfies Record<string, readonly [min: number, max: number]>;

/**
 * The most of a transition that its colour stays, as a share of the look's own `ms`: each side keeps at least a tenth
 * to go into the colour or to come out of it. A longer `through.holdMs` draws as this much.
 */
export const MAX_HOLD_SHARE = 0.8;

const rangeSchema = ([min, max]: readonly [number, number]) => {
    const value = z.number().min(min).max(max);
    return z.union([z.tuple([value, value]), z.tuple([value, value, value])]);
};

export const WIPE_EDGES = ["left", "right", "top", "bottom"] as const;

export const transitionSideSchema = z
    .object({
        /** 0 to 1. */
        opacity: rangeSchema(SIDE_LIMITS.opacity).optional(),
        /** 1 is the whole picture, about its centre. */
        scale: rangeSchema(SIDE_LIMITS.scale).optional(),
        /** A share of the picture's height, as a blur sigma. On a side that moves it smears along the move. */
        blur: rangeSchema(SIDE_LIMITS.blur).optional(),
        /** Shares of the picture's width and height; right and down are positive. */
        shiftX: rangeSchema(SIDE_LIMITS.shiftX).optional(),
        shiftY: rangeSchema(SIDE_LIMITS.shiftY).optional(),
        /** Degrees, clockwise. The side is scaled up so no corner shows a gap. */
        turn: rangeSchema(SIDE_LIMITS.turn).optional(),
        /** A soft edge that runs across from `edge`: the coming side appears behind it, the leaving side goes. */
        wipe: z
            .object({ edge: z.enum(WIPE_EDGES), soft: z.number().min(0).max(1) })
            .strict()
            .optional(),
    })
    .strict();
export type TransitionSide = z.infer<typeof transitionSideSchema>;

export const TRANSITION_EASES = ["smooth", "linear", "snap"] as const;
export type TransitionEase = (typeof TRANSITION_EASES)[number];

export const transitionLookSchema = z
    .object({
        title: z.string().max(60).optional(),
        /** The length a join gets when nobody gives one; 0 plays nothing (a cut). */
        ms: z.number().int().min(0).max(2000),
        ease: z.enum(TRANSITION_EASES).default("smooth"),
        out: transitionSideSchema.default({}),
        in: transitionSideSchema.default({}),
        /**
         * A colour between the sides: the leaving one goes into it, holds, and the coming one comes out of it. The hold
         * counts against `ms` above and takes at most MAX_HOLD_SHARE of it.
         */
        through: z
            .object({ color: hexColor, holdMs: z.number().int().min(0).max(1000) })
            .strict()
            .optional(),
        /** Which library style this copy came from. */
        from: z.object({ style: z.string(), revision: z.number().int().nonnegative() }).strict().optional(),
    })
    .strict();
export type TransitionLook = z.infer<typeof transitionLookSchema>;

export interface TransitionRow {
    id: string;
    title: string;
    about: string;
    look: TransitionLook;
}
