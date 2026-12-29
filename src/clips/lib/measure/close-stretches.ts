import type { MeasuredSignal } from "../signals/registry";
import type { Range } from "./chunks";

/** So many moments per hour are worth a close look; more of them cost loading and say little new. */
const PER_HOUR = 16;
const BEFORE_SEC = 7;
const AFTER_SEC = 8;
/** One signal alone never takes more than this share of the looks. */
const MOST_OF_ONE = 0.4;

/** The strongest moments that sound and key frames found, as stretches to look at closely. */
export function closeStretches(found: readonly MeasuredSignal[], { fromSec, toSec }: Range): Range[] {
    const budget = Math.ceil(((toSec - fromSec) / 3600) * PER_HOUR);
    const all = found
        .flatMap(({ signal, spans }) =>
            spans.map((span) => ({ id: signal.id, peakSec: span.peakSec, worth: span.score }))
        )
        .filter((moment) => moment.peakSec >= fromSec && moment.peakSec < toSec)
        .sort((a, b) => b.worth - a.worth);
    const taken: typeof all = [];

    for (const moment of all) {
        const isNear = taken.some((other) => Math.abs(other.peakSec - moment.peakSec) < BEFORE_SEC);
        const own = taken.filter((other) => other.id === moment.id).length;

        if (!isNear && own < budget * MOST_OF_ONE) {
            taken.push(moment);
        }

        if (taken.length >= budget) {
            break;
        }
    }

    return taken
        .map(({ peakSec }) => ({
            fromSec: Math.max(fromSec, peakSec - BEFORE_SEC),
            toSec: Math.min(toSec, peakSec + AFTER_SEC),
        }))
        .sort((a, b) => a.fromSec - b.fromSec);
}
