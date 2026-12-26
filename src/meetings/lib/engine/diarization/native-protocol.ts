import { z } from "zod";

export const clustering = Object.freeze({ numClusters: -1, threshold: 0.5 });
export const settings = Object.freeze({ clustering, minDurationOn: 0.3, minDurationOff: 0.5 });

// The interpretation of the seven scores, frame stride and receptive field are model-specific.
export const frameModelDigest = "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079";
export const frameGeometry = Object.freeze({ stride: 270, receptiveField: 991 });
export const groupingMethod = z.enum(["native", "global"]);

/** The global grouping runs the frame model over a fixed grid in bounded memory, then links the local voices of
 * its windows. The native grouping is the delegated compute route's. */
export function linksWindows(grouping: z.infer<typeof groupingMethod>) {
    return grouping === "global";
}

/**
 * The longest sound of one track that a run hears; of a longer one it hears this much from the start. The first limit was
 * three hours and no measurement stood behind it. The work and the memory grow with the length: eight hours took 190 s
 * and 4.1 GB in the worker, and 7.1 GB in the run that holds the sound (2026-12-26, ADR 0097).
 */
export const MAX_RECORDING_SEC = 8 * 60 * 60;

/** Only the bounded frame path avoids the native clusterer's quadratic memory growth. */
export function sampleLimit(grouping: z.infer<typeof groupingMethod>) {
    return (linksWindows(grouping) ? MAX_RECORDING_SEC : 300) * 16000;
}

/** Bounds of a worker's answer, for `MAX_RECORDING_SEC`. The liveliest real hour had 1,486 turns and 477 warnings. */
export const answerLimits = Object.freeze({ turns: 40_000, warnings: 20_000, bytes: 8 * 1024 * 1024 });

export const segments = z
    .array(
        z.object({
            start: z.number().nonnegative(),
            end: z.number().positive(),
            speaker: z.number().int().nonnegative(),
        })
    )
    .max(answerLimits.turns);

/** sherpa pads a short clip, so a segment can end several frames past it. Keep what lies inside the clip. */
export function boundNativeTail(raw: z.infer<typeof segments>, length: number) {
    const rate = 16000;
    return raw
        .filter((segment) => Math.round(segment.start * rate) < length)
        .map((segment) => (Math.round(segment.end * rate) > length ? { ...segment, end: length / rate } : segment));
}

export function localTurns(raw: z.infer<typeof segments>) {
    return raw.map(({ start, end, speaker }) => ({
        fromSample: Math.round(start * 16000),
        toSample: Math.round(end * 16000),
        group: String(speaker),
    }));
}
