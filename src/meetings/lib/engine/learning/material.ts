import { sha256Json } from "@genesiscz/utils/hash";
import { sourceClockMs, type VoiceSample, voicePrintSchema } from "@genesiscz/utils/meetings/voice-library";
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
