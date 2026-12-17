import { cleanRuns, type SamplingInterval, VoiceSampler, type VoiceSamplingInput } from "./VoiceSampler";

const INTERIOR_MARGIN_SEC = 0.08;
export class CleanInteriorSampler extends VoiceSampler {
    readonly id = "clean-interior";
    protected cut(input: VoiceSamplingInput, intervals: readonly SamplingInterval[]) {
        const margin = Math.ceil(INTERIOR_MARGIN_SEC * input.pcm.address.sampleRate);
        return cleanRuns(intervals).map(({ fromSample, toSample }) => ({
            fromSample: fromSample + margin,
            toSample: toSample - margin,
            canTeach: true,
        }));
    }
}
