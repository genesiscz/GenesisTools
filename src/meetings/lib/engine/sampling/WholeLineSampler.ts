import { type SamplingInterval, VoiceSampler, type VoiceSamplingInput } from "./VoiceSampler";

export class WholeLineSampler extends VoiceSampler {
    readonly id = "whole-line";
    protected minimumSamples() {
        return 1;
    }
    protected cut(input: VoiceSamplingInput, intervals: readonly SamplingInterval[]) {
        return intervals.every((interval) => interval.reason === "quiet")
            ? []
            : [
                  {
                      fromSample: input.span.fromSample,
                      toSample: input.span.toSample,
                      canTeach: intervals.every((interval) => interval.reason === "clean"),
                  },
              ];
    }
}
