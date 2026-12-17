import { z } from "zod";

export const clustering = Object.freeze({ numClusters: -1, threshold: 0.5 });
export const settings = Object.freeze({ clustering, minDurationOn: 0.3, minDurationOff: 0.5 });

// The interpretation of the seven scores, frame stride and receptive field are model-specific.
export const frameModelDigest = "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079";
export const groupingMethod = z.enum(["native", "constrained", "frame-aware"]);
export const segments = z
    .array(
        z.object({
            start: z.number().nonnegative(),
            end: z.number().positive(),
            speaker: z.number().int().nonnegative(),
        })
    )
    .max(10000);

export function localTurns(raw: z.infer<typeof segments>) {
    return raw.map(({ start, end, speaker }) => ({
        fromSample: Math.round(start * 16000),
        toSample: Math.round(end * 16000),
        group: String(speaker),
    }));
}
