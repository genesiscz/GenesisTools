import { SherpaDiarizer } from "./SherpaDiarizer";

/** Keep the input on its recording clock and reconcile temporary cluster ids in shared context. */
export class WindowedDiarizer extends SherpaDiarizer {
    override readonly id = "windowed";
    protected override readonly grouping = "windowed";
}
