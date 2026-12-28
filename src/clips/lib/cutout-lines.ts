import { z } from "zod";
import { CUTOUT_METHODS } from "./cutout";

/** The JSON lines of the native sensor "cutout" (Sources/Parts/Clips/Sensors/CutoutSensor.swift). */
export const readingSchema = z.object({
    atSec: z.number(),
    box: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
    quality: z.number(),
    sharpness: z.number(),
    motion: z.number().nullable(),
    eyesOpen: z.number().nullable(),
    mouthOpen: z.number().nullable(),
    yaw: z.number().nullable(),
});

export const cutoutMaskShape = {
    method: z.enum(CUTOUT_METHODS),
    path: z.string(),
    neighbour: z.number().nullable(),
    cover: z.number(),
    softness: z.number(),
    faceCovered: z.number(),
    topTouch: z.number(),
    sideTouch: z.number(),
    mainPiece: z.number(),
    holes: z.number(),
};

export const cutoutFaceShape = {
    atSec: z.number().optional(),
    facePx: z.number(),
    quality: z.number(),
    agreement: z.number().nullable(),
};

const maskSchema = z.object(cutoutMaskShape);
const faceSchema = z.object(cutoutFaceShape);

export type CutoutReadingLine = z.infer<typeof readingSchema>;
export type CutoutMaskLine = z.infer<typeof maskSchema>;
export type CutoutFaceLine = z.infer<typeof faceSchema>;
