import { cleanRuns, type SamplingInterval, VoiceSampler, type VoiceSamplingInput } from "./VoiceSampler";

const MAX_WINDOW_SEC = 2.5;
export class BoundedWindowSampler extends VoiceSampler {
    readonly id = "bounded-window";
    protected cut(input: VoiceSamplingInput, intervals: readonly SamplingInterval[]) {
        const limit = Math.floor(MAX_WINDOW_SEC * input.pcm.address.sampleRate);
        return cleanRuns(intervals).flatMap(({ fromSample, toSample }) => {
            // Equal partitions keep a usable tail when the run is just over the cap.
            const count = Math.ceil((toSample - fromSample) / limit);
            return Array.from({ length: count }, (_, i) => ({
                fromSample: fromSample + Math.floor(((toSample - fromSample) * i) / count),
                toSample: fromSample + Math.floor(((toSample - fromSample) * (i + 1)) / count),
                canTeach: true,
            }));
        });
    }
}
