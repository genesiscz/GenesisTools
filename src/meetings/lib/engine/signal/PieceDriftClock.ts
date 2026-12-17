import type { ClockEndpoints, ClockModel } from "./clock";
export class PieceDriftClock implements ClockModel {
    readonly needsMeasurements = true;
    fit({ first, last }: ClockEndpoints) {
        const secPerSample = (last.transcriptSec - first.transcriptSec) / (last.sample - first.sample);
        return { zeroSec: first.transcriptSec - first.sample * secPerSample, secPerSample };
    }
}
