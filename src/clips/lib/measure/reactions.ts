import type { MeasuredSignal } from "../signals/registry";
import type { ScreenZone } from "../signals/types";
import { type Asked, briefCovers, isBrief, type Range } from "./chunks";
import type { Segment } from "./segments";

/** What he does with his voice when something happens to him. */
const REACTIONS: ReadonlySet<string> = new Set(["scream", "shout", "laugh", "loud", "sing"]);
/** What he reacts to stands on the screen before he does, and often a moment longer. */
const BEFORE_SEC = 12;
const AFTER_SEC = 6;
/** The whole picture of a recording is some gigabytes, so only the strongest reactions get it. */
const MOST_SHARE = 0.1;

type Where = Asked & Range & { dir: string };

const lengthOf = (ranges: readonly Range[]) =>
    ranges.reduce((sum, { fromSec, toSec }) => sum + Math.max(0, toSec - fromSec), 0);

const cut = (ranges: readonly Range[], to: Range): Range[] =>
    ranges
        .map(({ fromSec, toSec }) => ({
            fromSec: Math.max(fromSec, to.fromSec),
            toSec: Math.min(toSec, to.toSec),
        }))
        .filter(({ fromSec, toSec }) => toSec > fromSec);

const touching = (segments: readonly Segment[], ranges: readonly Range[]): Segment[] =>
    segments.filter((segment) =>
        ranges.some((range) => segment.fromSec < range.toSec && segment.fromSec + segment.durationSec > range.fromSec)
    );

/** The segments around the strongest reactions, at most a tenth of the time played; a quiet evening gets less. */
export function reactionSegments(
    found: readonly MeasuredSignal[],
    played: readonly Range[],
    segments: readonly Segment[]
): Segment[] {
    const moments = found
        .filter(({ signal }) => REACTIONS.has(signal.id))
        .flatMap(({ signal, spans }) =>
            spans.map(({ peakSec, score, sure }) => ({ peakSec, worth: signal.weight * score * sure }))
        )
        .filter(({ peakSec }) => played.some(({ fromSec, toSec }) => peakSec >= fromSec && peakSec < toSec))
        .sort((a, b) => b.worth - a.worth);
    const taken = new Set<Segment>();
    let leftSec = lengthOf(played) * MOST_SHARE;

    for (const { peakSec } of moments) {
        const around = { fromSec: peakSec - BEFORE_SEC, toSec: peakSec + AFTER_SEC };
        const more = touching(segments, [around]).filter((segment) => !taken.has(segment));
        leftSec -= more.reduce((sum, segment) => sum + segment.durationSec, 0);

        if (leftSec < 0) {
            break;
        }

        for (const segment of more) {
            taken.add(segment);
        }
    }

    return segments.filter((segment) => taken.has(segment));
}

const playedIn = (context: Where, { during = [context] }: ScreenZone): Range[] => cut(during, context);

/** The segments that hold what the zones want to have read, and that nobody has read for them yet. */
export function briefSegments(
    context: Where,
    segments: readonly Segment[],
    found: () => readonly MeasuredSignal[]
): Segment[] {
    const covers = briefCovers(context);
    const wanted = new Set(
        context.zones.filter(isBrief).flatMap((zone) => {
            const played = playedIn(context, zone);
            return zone.beside === "reactions"
                ? reactionSegments(found(), played, segments)
                : touching(segments, played);
        })
    );
    return segments.filter((segment) => {
        const middleSec = segment.fromSec + segment.durationSec / 2;
        return wanted.has(segment) && !covers.some(({ fromSec, toSec }) => middleSec >= fromSec && middleSec <= toSec);
    });
}

/** About how many seconds are left to read; where he reacts is known only after the sound was read. */
export function briefSecondsLeft(context: Where): number {
    const covers = briefCovers(context);
    const leftOf = (zone: ScreenZone) => {
        const played = playedIn(context, zone);

        if (zone.beside === "reactions") {
            return covers.length > 0 ? 0 : lengthOf(played) * MOST_SHARE;
        }

        return lengthOf(played) - played.reduce((sum, range) => sum + lengthOf(cut(covers, range)), 0);
    };
    return Math.max(0, ...context.zones.filter(isBrief).map(leftOf));
}
