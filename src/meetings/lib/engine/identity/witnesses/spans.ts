import type { Span } from "./types";

export function secondsOf(spans: readonly Span[]): number {
    return spans.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
}

/** The seconds that two ordered lists of spans share. The spans of one list do not overlap each other. */
export function sharedSeconds(a: readonly Span[], b: readonly Span[]): number {
    let sum = 0;
    for (let i = 0, j = 0; i < a.length && j < b.length; ) {
        const from = Math.max(a[i]!.fromSec, b[j]!.fromSec);
        const to = Math.min(a[i]!.toSec, b[j]!.toSec);
        sum += Math.max(0, to - from);
        if (a[i]!.toSec < b[j]!.toSec) {
            i++;
        } else {
            j++;
        }
    }

    return sum;
}

/** Ordered spans without overlaps: touching ones become one. */
export function joinSpans(spans: readonly Span[]): Span[] {
    const joined: Array<{ fromSec: number; toSec: number }> = [];
    for (const { fromSec, toSec } of spans.toSorted((a, b) => a.fromSec - b.fromSec)) {
        const last = joined.at(-1);
        if (last && fromSec <= last.toSec) {
            last.toSec = Math.max(last.toSec, toSec);
        } else if (toSec > fromSec) {
            joined.push({ fromSec, toSec });
        }
    }

    return joined;
}
