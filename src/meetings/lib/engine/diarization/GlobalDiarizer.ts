import { SherpaDiarizer } from "./SherpaDiarizer";

/** Segment in bounded windows, then group every local voice of this recording at once, inside the roster bound. */
export class GlobalDiarizer extends SherpaDiarizer {
    override readonly id = "global";
    protected override readonly grouping = "global";
}
