import { SherpaDiarizer } from "./SherpaDiarizer";

/** Native turns plus a direct overlap observation from the same model. Never a second vote. */
export class FrameAwareDiarizer extends SherpaDiarizer {
    override readonly id = "frame-aware";
    protected override readonly grouping = "frame-aware";
}
