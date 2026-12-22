import { interiors } from "./CleanInteriorSampler";
import type { SamplerId } from "./registry";
import { type SamplingInterval, VoiceSampler, type VoiceSamplingInput, type VoiceWindow } from "./VoiceSampler";

/** Retain exclusive voice evidence even when a line spans several anonymous speakers. */
export class ExclusiveTurnSampler extends VoiceSampler {
    readonly id: SamplerId = "exclusive-turn";
    protected override readonly unit = "turn";

    protected cut(input: VoiceSamplingInput, intervals: readonly SamplingInterval[]): VoiceWindow[] {
        const groups = new Set(intervals.flatMap((interval) => interval.groups));
        const partial = groups.size > 1 || intervals.some((interval) => interval.reason === "overlap");
        return interiors(input, intervals).map(
            ({ fromSample, toSample, group }): VoiceWindow =>
                partial
                    ? { fromSample, toSample, turnGroup: group, canTeach: false }
                    : { fromSample, toSample, canTeach: true }
        );
    }
}
