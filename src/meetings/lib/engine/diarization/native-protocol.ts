import { z } from "zod";

export const clustering = Object.freeze({ numClusters: -1, threshold: 0.5 });
export const settings = Object.freeze({ clustering, minDurationOn: 0.3, minDurationOff: 0.5 });

// The interpretation of the seven scores, frame stride and receptive field are model-specific.
export const frameModelDigest = "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079";
export const frameGeometry = Object.freeze({ stride: 270, receptiveField: 991 });
export const groupingMethod = z.enum(["native", "constrained", "frame-aware", "windowed", "recording", "global"]);

/** These two run the frame model over a fixed grid in bounded memory, then link the local voices of its windows. */
export function linksWindows(grouping: z.infer<typeof groupingMethod>) {
    return grouping === "recording" || grouping === "global";
}

/** Only the bounded frame path avoids the native clusterer's quadratic memory growth. */
export function sampleLimit(grouping: z.infer<typeof groupingMethod>) {
    return (linksWindows(grouping) ? 3 * 60 * 60 : 300) * 16000;
}
export const segments = z
    .array(
        z.object({
            start: z.number().nonnegative(),
            end: z.number().positive(),
            speaker: z.number().int().nonnegative(),
        })
    )
    .max(10000);

/** A final analysis frame can begin inside the PCM but have its centre beyond the last sample.
 * Only accept a known model's grid, within one sample of float32 timestamp error. */
export function boundNativeTail(raw: z.infer<typeof segments>, length: number, model: string) {
    const rate = 16000;
    const { stride, receptiveField } = frameGeometry;
    let clipped = 0;
    const bounded = raw.map((segment) => {
        const end = segment.end * rate;
        if (Math.round(end) <= length) {
            return segment;
        }
        const start = Math.round((end - receptiveField / 2) / stride) * stride;
        if (
            model !== frameModelDigest ||
            start < 0 ||
            start >= length ||
            Math.abs(start + receptiveField / 2 - end) > 1 ||
            Math.round(segment.start * rate) >= length
        ) {
            throw new RangeError("Native turn exceeds the verified route");
        }
        clipped++;
        return { ...segment, end: length / rate };
    });
    return { bounded, clipped };
}

export function localTurns(raw: z.infer<typeof segments>) {
    return raw.map(({ start, end, speaker }) => ({
        fromSample: Math.round(start * 16000),
        toSample: Math.round(end * 16000),
        group: String(speaker),
    }));
}
