import type { Span } from "./channel";

export const lengthOf = ({ fromSec, toSec }: Span): number => Math.max(0, toSec - fromSec);

export const isInside = ({ fromSec, toSec }: Span, sec: number): boolean => sec >= fromSec && sec < toSec;

/** Sorted, and two that touch or overlap are one. */
export function joined(spans: readonly Span[]): Span[] {
    const out: Span[] = [];

    for (const { fromSec, toSec } of [...spans].sort((a, b) => a.fromSec - b.fromSec)) {
        const last = out.at(-1);

        if (last && fromSec <= last.toSec) {
            last.toSec = Math.max(last.toSec, toSec);
        } else if (toSec > fromSec) {
            out.push({ fromSec, toSec });
        }
    }

    return out;
}

/** What is left of the spans when the others are cut out of them. */
export function without(spans: readonly Span[], others: readonly Span[]): Span[] {
    let left = joined(spans);

    for (const other of others) {
        left = left.flatMap((span) => [
            ...(other.fromSec > span.fromSec
                ? [{ fromSec: span.fromSec, toSec: Math.min(span.toSec, other.fromSec) }]
                : []),
            ...(other.toSec < span.toSec ? [{ fromSec: Math.max(span.fromSec, other.toSec), toSec: span.toSec }] : []),
        ]);
    }

    return left;
}

/** The parts of the spans that lie inside another one. */
export function inside(spans: readonly Span[], frame: Span): Span[] {
    return joined(
        spans.map((span) => ({
            fromSec: Math.max(span.fromSec, frame.fromSec),
            toSec: Math.min(span.toSec, frame.toSec),
        }))
    );
}
