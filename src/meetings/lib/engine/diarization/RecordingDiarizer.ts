import { SherpaDiarizer } from "./SherpaDiarizer";

/** Segment in bounded windows, then resolve recurring anonymous voices across this recording only. */
export class RecordingDiarizer extends SherpaDiarizer {
    override readonly id = "recording";
    protected override readonly grouping = "recording";
}
