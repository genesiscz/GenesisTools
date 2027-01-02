import { againstUsual, type Baseline, usualOfValues } from "../baseline";
import type { Channel, Span, Subject } from "../channel";
import type { QuantityId } from "../quantity";
import { type Against, type Basis, type ErrorBar, errorOf, type Outcome } from "../reading";

/** One value of the level covers a window, so an edge is known to half of it. */
export const edgeSec = ({ clock }: Channel): number => (clock.kind === "steps" ? clock.windowSec / 2 : 0);

export const edgesError = (level: Channel): ErrorBar =>
    errorOf([
        { from: "start edge", size: edgeSec(level) },
        { from: "end edge", size: edgeSec(level) },
    ]);

/** A time between two sounds is the time of a person only when no cut lies inside it. */
export function timeOutcome(measured: Outcome, when: Span, cuts: readonly number[] | null): Outcome {
    const isCut = cuts?.some((cut) => cut > when.fromSec && cut < when.toSec);
    return isCut
        ? { state: "inconclusive", because: "a cut of the picture lies inside, so an editor made this time" }
        : measured;
}

export const assumesNoCut = (cuts: readonly number[] | null): string[] =>
    cuts ? [] : ["no cut of the picture lies inside; nobody looked"];

export interface Compared {
    value: number;
    when: Span & { peakSec: number };
}

/** Each value against the other ones of the same list. */
export function againstOthers(
    list: readonly Compared[],
    { name, of, quantity, noise }: { name: string; of: Subject; quantity: QuantityId; noise: number }
): { against: (Against | null)[]; baselines: Baseline[] } {
    const baselines: Baseline[] = [];
    const against = list.map(({ value, when }, index) => {
        const others = list.filter((_, other) => other !== index);
        const usual = usualOfValues({
            id: `${name}/${of}/without ${when.peakSec.toFixed(2)}/${index}`,
            of,
            channel: "sound.level",
            values: others.map((entry) => entry.value),
            spans: others.map((entry) => ({ fromSec: entry.when.fromSec, toSec: entry.when.toSec })),
            noise,
        });

        if (!("tooLittle" in usual)) {
            baselines.push(usual);
        }

        return againstUsual(value, usual, { quantity, noise, windows: list.length });
    });
    return { against, baselines };
}

/** What a count in a transcript was read from: no channel of the movie. */
export const wordBasis = (count: number): Basis => ({
    channels: [],
    count,
    seen: 1,
    fps: null,
    quality: "good",
    because: [],
});

export const spanOf = (fromSec: number, toSec: number): Span & { peakSec: number } => ({
    fromSec,
    toSec,
    peakSec: (fromSec + toSec) / 2,
});
