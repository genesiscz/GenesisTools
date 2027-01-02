import { median } from "@genesiscz/utils/math";
import { usualAndSpread } from "@genesiscz/utils/stats/robust";
import { LEAST_RUNS, type Usual } from "../baseline";
import { basisOf } from "../basis";
import { standsOut } from "../chance";
import { type Channel, indexesOf, type Span, type Subject, timeAt } from "../channel";
import type { Found, Missing } from "../detector";
import type { QuantityId } from "../quantity";
import { type Cause, type Draft, errorOf } from "../reading";
import { againstOthers, type Compared, spanOf } from "./shared";

const hasValue = (value: number): boolean => !Number.isNaN(value);

/** The time from the first value to the last one. */
function readSpan({ clock, values }: Channel): Span | null {
    const first = values.findIndex(hasValue);
    return first < 0 ? null : { fromSec: timeAt(clock, first), toSec: timeAt(clock, values.findLastIndex(hasValue)) };
}

/** A whole channel as one reading: its middle over all the time that may be compared. The values stay in the channel. */
export function curveOf(
    channel: Channel,
    {
        of,
        quantity,
        usual,
        say,
        also = () => [],
    }: {
        of: Subject;
        quantity: QuantityId;
        usual: Usual;
        say: string;
        /** What else makes this value wrong, however long the recording is. */
        also?: (value: number) => Cause[];
    }
): Found | Missing {
    const span = readSpan(channel);

    if (!span) {
        return { missing: "no value could be read" };
    }

    const when = spanOf(span.fromSec, span.toSec);
    return {
        windows: 1,
        found: [
            {
                quantity,
                of,
                when,
                shape: { kind: "curve", channel: channel.name },
                outcome:
                    "tooLittle" in usual
                        ? { state: "inconclusive", because: usual.tooLittle }
                        : {
                              state: "measured",
                              value: usual.middle,
                              error: errorOf([
                                  { from: "change from moment to moment", size: 2 * usual.error },
                                  ...also(usual.middle),
                              ]),
                          },
                against: null,
                basis: basisOf([channel], when),
                assumes: [],
                say,
            },
        ],
    };
}

/**
 * The middle value of each window of one length, when half of it was read and its values lie together. A window never goes
 * over its span.
 */
export function windowsOf(
    channel: Channel,
    spans: readonly Span[],
    { windowSec, mostSpread }: { windowSec: number; mostSpread: number }
): Compared[] {
    return spans.flatMap((span) =>
        Array.from({ length: Math.floor((span.toSec - span.fromSec) / windowSec + 1e-6) }, (_, i) => {
            const fromSec = span.fromSec + i * windowSec;
            const { from, to } = indexesOf(channel.clock, { fromSec, toSec: fromSec + windowSec });
            const read = Array.from(channel.values.subarray(from, to)).filter(hasValue);
            const isRead = read.length > 0 && read.length >= (to - from) / 2;
            const value = isRead && usualAndSpread(read).spread <= mostSpread ? median(read) : undefined;
            return value === undefined ? [] : [{ value, when: spanOf(fromSec, fromSec + windowSec) }];
        }).flat()
    );
}

/**
 * The windows that stand further from the other ones than chance explains, else the farthest one. Neighbours on the same side
 * are one event, which has the value of its farthest window.
 */
export function unusualOf(
    windows: readonly Compared[],
    {
        name,
        channel,
        of,
        quantity,
        error,
        also = () => [],
        say,
    }: {
        name: string;
        channel: Channel;
        of: Subject;
        quantity: QuantityId;
        error: number;
        /** What else makes a value wrong, however clean its window is. */
        also?: (value: number) => Cause[];
        say: (event: Compared, difference: number) => string;
    }
): Found | Missing {
    if (windows.length <= LEAST_RUNS) {
        return { missing: `${windows.length} moments to compare, ${LEAST_RUNS + 1} are needed` };
    }

    const { against, baselines } = againstOthers(windows, { name, of, quantity, noise: channel.noise });
    const events: { first: number; last: number; far: number }[] = [];

    for (const [i, compared] of against.entries()) {
        if (!compared || !standsOut({ ...compared, runs: windows.length - 1 })) {
            continue;
        }

        const open = events.at(-1);
        const top = open && against[open.far];
        const touches = open?.last === i - 1 && windows[i].when.fromSec - windows[i - 1].when.toSec < 1e-6;

        if (open && top && touches && Math.sign(top.robustZ) === Math.sign(compared.robustZ)) {
            open.last = i;
            open.far = Math.abs(compared.robustZ) > Math.abs(top.robustZ) ? i : open.far;
        } else {
            events.push({ first: i, last: i, far: i });
        }
    }

    // Somebody who sees no moment asks which one came nearest, and its row says that it does not stand out.
    if (events.length === 0) {
        const farthest = against.reduce(
            (far, one, i) => (Math.abs(one?.robustZ ?? 0) > Math.abs(against[far]?.robustZ ?? 0) ? i : far),
            0
        );
        events.push({ first: farthest, last: farthest, far: farthest });
    }

    return {
        windows: windows.length,
        baselines,
        found: events.map(({ first, last, far }): Draft => {
            const when = {
                fromSec: windows[first].when.fromSec,
                toSec: windows[last].when.toSec,
                peakSec: windows[far].when.peakSec,
            };
            return {
                quantity,
                of,
                when,
                shape: { kind: "event" },
                outcome: {
                    state: "measured",
                    value: windows[far].value,
                    error: errorOf([{ from: "frame", size: error }, ...also(windows[far].value)]),
                },
                against: against[far],
                basis: basisOf([channel], when),
                assumes: [],
                say: say(windows[far], against[far]?.difference ?? 0),
            };
        }),
    };
}
