import type { ClockEndpoints, ClockModel } from "./clock";
export class FixedOffsetClock implements ClockModel {
    readonly needsMeasurements = false;
    fit({ first, last, sampleRate }: ClockEndpoints) {
        const secPerSample = 1 / sampleRate;
        // The midpoint of the two measured offsets is the fixed model's estimate.
        const firstZero = first.transcriptSec - first.sample * secPerSample;
        const lastZero = last.transcriptSec - last.sample * secPerSample;
        return { zeroSec: (firstZero + lastZero) / 2, secPerSample };
    }
}
