import { z } from "zod";
import { boxSchema } from "../facts";

/** One number over a part of a recording, a value per step. */
export const trackSchema = z.object({
    name: z.string(),
    fromSec: z.number(),
    stepSec: z.number().positive(),
    values: z.array(z.number().nullable()),
});

const number = z.number().optional();

const faceSchema = z.object({
    box: boxSchema,
    sure: z.number(),
    yaw: number,
    pitch: number,
    roll: number,
    mouthOpen: number,
    mouthGap: number,
    mouthWide: number,
    corners: number,
    eyesOpen: number,
    brows: number,
});

/** What was read of one frame (signals/picture-track.ts). */
export const frameSchema = z.object({
    atSec: z.number(),
    movesOnly: z.boolean().optional(),
    window: boxSchema.optional(),
    /** A frame that was read for movement only has none. */
    faces: z.array(faceSchema).optional(),
    others: number,
    hands: number,
    handOnFace: number,
    handHigh: number,
    stir: number,
    bob: number,
    words: z.array(z.object({ text: z.string(), box: boxSchema })).optional(),
    zones: z.record(z.string(), z.array(z.string())).optional(),
});
