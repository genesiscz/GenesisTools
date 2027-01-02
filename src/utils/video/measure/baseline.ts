import { usualAndSpread } from "@genesiscz/utils/stats/robust";
import type { Channel, ChannelName, Span, Subject } from "./channel";
import { indexesOf, timeAt } from "./channel";
import { QUANTITIES, type QuantityId } from "./quantity";
import type { Against } from "./reading";
import { without as cutOut, joined } from "./spans";

/** What is usual for one subject in one channel, without the moment that is judged against it. */
export interface Baseline {
    id: string;
    of: Subject;
    channel: ChannelName;
    chosen: "all-own" | "by-hand";
    spans: readonly Span[];
    middle: number;
    spread: number;
    /** Separate stretches that were read, not frames: neighbours are not independent. */
    runs: number;
    /** Of the middle. */
    error: number;
}

export type Usual = Baseline | { tooLittle: string };

export const LEAST_RUNS = 20;
/** A hole this long ends a stretch; a consonant without a tone is shorter. */
const HOLE_SEC = 0.15;
/** A stretch without a hole counts once for each of these: a head that is always seen gives more than one look at it. */
const RUN_SEC = 2;
/** Kept out on both sides of the judged moment, because a voice rises before its peak. */
const AROUND_SEC = 0.5;

interface Where {
    spans: readonly Span[];
    without?: Span;
    leastRuns?: number;
    chosen?: Baseline["chosen"];
}

export function baselineOf(
    channel: Channel,
    { spans, without, leastRuns = LEAST_RUNS, chosen = "all-own" }: Where
): Usual {
    const judged = without && { fromSec: without.fromSec - AROUND_SEC, toSec: without.toSec + AROUND_SEC };
    const used = judged ? cutOut(spans, [judged]) : joined(spans);
    const read: number[] = [];
    let runs = 0;

    for (const span of used) {
        const { from, to } = indexesOf(channel.clock, span);
        let start = Number.NaN;
        let last = Number.NaN;
        const close = () => {
            if (!Number.isNaN(start)) {
                runs += 1 + Math.floor((last - start) / RUN_SEC);
            }
        };

        for (let i = from; i < to; i++) {
            if (Number.isNaN(channel.values[i])) {
                continue;
            }

            const at = timeAt(channel.clock, i);

            if (Number.isNaN(start) || at - last > HOLE_SEC) {
                close();
                start = at;
            }

            last = at;
            read.push(channel.values[i]);
        }

        close();
    }

    if (runs < leastRuns) {
        return {
            tooLittle: `${runs} separate ${runs === 1 ? "stretch" : "stretches"} to compare with, ${leastRuns} are needed`,
        };
    }

    const { usual, spread } = usualAndSpread(read);
    const moment = without ? `/without ${without.fromSec.toFixed(2)}-${without.toSec.toFixed(2)}` : "";
    return {
        id: `${channel.name}/${channel.of}${moment}`,
        of: channel.of,
        channel: channel.name,
        chosen,
        spans: used,
        middle: usual,
        spread,
        runs,
        // The standard error of a median is 1.25 times the one of a mean.
        error: (1.25 * Math.max(spread, channel.noise)) / Math.sqrt(runs),
    };
}

/** The usual of values that a detector found itself, such as the other pauses of the same person. */
export function usualOfValues({
    id,
    of,
    channel,
    values,
    spans,
    noise,
}: Pick<Baseline, "id" | "of" | "channel" | "spans"> & { values: readonly number[]; noise: number }): Usual {
    if (values.length < LEAST_RUNS) {
        return { tooLittle: `${values.length} others to compare with, ${LEAST_RUNS} are needed` };
    }

    const { usual, spread } = usualAndSpread(values);
    return {
        id,
        of,
        channel,
        chosen: "all-own",
        spans,
        middle: usual,
        spread,
        runs: values.length,
        error: (1.25 * Math.max(spread, noise)) / Math.sqrt(values.length),
    };
}

/** How far a value stands from the usual; null when there is too little to compare with. */
export function againstUsual(
    value: number,
    usual: Usual,
    { quantity, noise, windows }: { quantity: QuantityId; noise: number; windows: number }
): Against | null {
    if ("tooLittle" in usual) {
        return null;
    }

    const difference = value - usual.middle;
    const inPercent = QUANTITIES[quantity].by === "%" && usual.middle > 0;
    return {
        baseline: usual.id,
        difference,
        percent: inPercent ? (100 * difference) / usual.middle : null,
        robustZ: difference / Math.max(usual.spread, noise),
        windows,
    };
}
