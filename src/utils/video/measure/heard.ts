import { type Channel, type Span, timeAt } from "./channel";
import { joined } from "./spans";

/** From here on a window counts as laughter. Apple's classifier gives no better number than its own score. */
export const LAUGH_SCORE = 0.5;

/** Where the score of a classifier is at least so high. Windows that touch or overlap are one span. */
export function spansOver({ clock, values }: Channel, least: number): Span[] {
    const half = clock.kind === "steps" ? clock.windowSec / 2 : 0;
    const spans: Span[] = [];

    for (const [i, value] of values.entries()) {
        if (value >= least) {
            const middle = timeAt(clock, i);
            spans.push({ fromSec: middle - half, toSec: middle + half });
        }
    }

    return joined(spans);
}
