import { type Channel, indexesOf, realRate, type Span } from "./channel";
import type { Basis, Quality } from "./reading";

const GOOD_SEEN = 0.8;
const FAIR_SEEN = 0.5;
const WORSE: Record<Quality, Quality> = { good: "fair", fair: "poor", poor: "poor" };

/** What a value over this span was read from. The first channel is the measured one; each doubt makes it one step worse. */
export function basisOf(channels: readonly [Channel, ...Channel[]], span: Span, doubts: readonly string[] = []): Basis {
    const [measured] = channels;
    const { from, to } = indexesOf(measured.clock, span);
    const count = measured.values.subarray(from, to).reduce((sum, value) => sum + (Number.isNaN(value) ? 0 : 1), 0);
    const seen = to > from ? count / (to - from) : 0;
    const because = [...doubts];
    let quality: Quality = "good";

    if (seen < GOOD_SEEN) {
        quality = seen < FAIR_SEEN ? "poor" : "fair";
        because.unshift(`read in ${Math.round(100 * seen)}% of the time`);
    }

    return {
        channels: channels.map(({ name }) => name),
        count,
        seen,
        fps: realRate(measured.clock, span),
        quality: doubts.reduce<Quality>((worse) => WORSE[worse], quality),
        because,
    };
}
