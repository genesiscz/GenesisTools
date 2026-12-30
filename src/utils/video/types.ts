import { MAX_GRID_IMAGES } from "@genesiscz/utils/image/sheet-size";
import { z } from "zod";

/** The rates and groups that a picker offers. Any others inside `VIDEO_SAMPLING` work as well. */
export const VIDEO_FPS = [1, 2, 3, 4] as const;
export const VIDEO_GROUPS = [1, 4, 8, 16, 32] as const;
/** From one frame in 1,000 seconds (a day-long recording) to every frame of a 60 fps movie. */
export const VIDEO_SAMPLING = {
    minFps: 0.001,
    maxFps: 60,
    maxFramesPerImage: MAX_GRID_IMAGES,
    /** Four and a half hours at 60 fps. More would stall or run out of memory before a cancel is seen. */
    maxSamples: 1_000_000,
};
export const videoSettingsSchema = z
    .object({
        fps: z.number().min(VIDEO_SAMPLING.minFps).max(VIDEO_SAMPLING.maxFps),
        framesPerImage: z.number().int().min(1).max(VIDEO_SAMPLING.maxFramesPerImage),
        minimumDifferencePct: z.number().finite().min(0).max(100).default(0),
        startUs: z.number().int().min(0).optional(),
        endUs: z.number().int().positive().optional(),
    })
    .strict()
    .refine((settings) => settings.endUs === undefined || settings.endUs > (settings.startUs ?? 0), {
        message: "The selected video range must end after it starts",
        path: ["endUs"],
    });

export type VideoSettings = z.infer<typeof videoSettingsSchema>;
export interface VideoInfo {
    path: string;
    durationUs: number;
    width: number;
    height: number;
    displayWidth: number;
    displayHeight: number;
    rotation: number;
    bytes: number;
    codec: string;
    colorSpace?: string;
    colorTransfer?: string;
}
export interface VideoFrame {
    id: string;
    requestedUs: number;
    actualUs: number;
    sourceIndex: number;
    path: string;
    kept: boolean;
    differencePct: number | null;
    comparedToId: string | null;
}
export interface VideoSheet {
    path: string;
    frameIds: string[];
    firstUs: number;
    lastUs: number;
    columns: number;
    rows: number;
    /** The first tile's drawn size and how many times the source is scaled down in it (added 2026-10-30; a
     * manifest from before has none). At a scale above about 3 read the full-resolution frame for text. */
    tileWidth?: number;
    tileHeight?: number;
    scale?: number;
}
export interface VideoManifest {
    version: 1;
    id: string;
    source: VideoInfo & { sha256: string };
    settings: VideoSettings;
    frames: VideoFrame[];
    sheets: VideoSheet[];
    counts: { candidates: number; kept: number; skipped: number; images: number; lastImageFrames: number };
    manifestPath: string;
    createdAt: string;
}
export interface VideoProgress {
    /** `hashing` counts bytes, the others count seconds of the video or frames. */
    phase: "hashing" | "probing" | "extracting" | "comparing" | "composing" | "ready";
    completed: number;
    total: number;
}

const videoInfoSchema = z.object({
    path: z.string(),
    durationUs: z.number().positive(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    displayWidth: z.number().int().positive(),
    displayHeight: z.number().int().positive(),
    rotation: z.number(),
    bytes: z.number(),
    codec: z.string(),
    colorSpace: z.string().optional(),
    colorTransfer: z.string().optional(),
    sha256: z.string(),
});
export const videoManifestSchema = z.object({
    version: z.literal(1),
    id: z.string().uuid(),
    source: videoInfoSchema,
    settings: videoSettingsSchema,
    frames: z
        .array(
            z.object({
                id: z.string(),
                requestedUs: z.number(),
                actualUs: z.number(),
                sourceIndex: z.number().int(),
                path: z.string(),
                kept: z.boolean(),
                differencePct: z.number().nullable(),
                comparedToId: z.string().nullable(),
            })
        )
        .min(1)
        .max(VIDEO_SAMPLING.maxSamples),
    sheets: z
        .array(
            z.object({
                path: z.string(),
                frameIds: z.array(z.string()).min(1).max(VIDEO_SAMPLING.maxFramesPerImage),
                firstUs: z.number(),
                lastUs: z.number(),
                columns: z.number(),
                rows: z.number(),
                tileWidth: z.number().optional(),
                tileHeight: z.number().optional(),
                scale: z.number().optional(),
            })
        )
        .min(1)
        .max(VIDEO_SAMPLING.maxSamples),
    counts: z.object({
        candidates: z.number(),
        kept: z.number(),
        skipped: z.number(),
        images: z.number(),
        lastImageFrames: z.number(),
    }),
    manifestPath: z.string(),
    createdAt: z.string(),
});
