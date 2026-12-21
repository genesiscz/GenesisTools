import { z } from "zod";

export const clustering = Object.freeze({ numClusters: -1, threshold: 0.5 });
export const settings = Object.freeze({ clustering, minDurationOn: 0.3, minDurationOff: 0.5 });

export const segments = z
    .array(
        z.object({
            start: z.number().nonnegative(),
            end: z.number().positive(),
            speaker: z.number().int().nonnegative(),
        })
    )
    .max(10000);

/** sherpa pads a short clip, so a segment can end several frames past it. Keep what lies inside the clip. */
export function boundNativeTail(raw: z.infer<typeof segments>, length: number) {
    const rate = 16000;
    return raw
        .filter((segment) => Math.round(segment.start * rate) < length)
        .map((segment) => (Math.round(segment.end * rate) > length ? { ...segment, end: length / rate } : segment));
}
