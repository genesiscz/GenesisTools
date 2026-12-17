import { sha256Json } from "@genesiscz/utils/hash";
import {
    sourceClockMs,
    type VoicePrint,
    type VoiceSample,
    voicePrintSchema,
} from "@genesiscz/utils/meetings/voice-library";

/** Bind a measured whole interval to its physical side and source line. No name or vector is part of the key. */
export function windowKey(
    cut: Pick<VoicePrint, "sourceSha" | "track" | "seat" | "fromSec" | "toSec">,
    lineKey: string,
    channel: 0 | 1
) {
    return sha256Json([
        "complete-speech/1",
        cut.sourceSha,
        channel,
        cut.track,
        cut.seat,
        cut.fromSec,
        cut.toSec,
        lineKey,
    ]);
}

export function learningMaterialDigest(sample: VoiceSample, model: string) {
    return sha256Json([
        model,
        sample.id,
        sample.owner,
        sample.project,
        voicePrintSchema.parse(sample),
        sample.source,
        sourceClockMs(sample.source),
    ]);
}
