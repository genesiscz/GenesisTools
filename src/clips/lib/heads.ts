import { middleOf } from "./crop";
import { type FactOf, type FactsFile, factsOf } from "./facts";
import { NOTHING, reactionOf } from "./scenes/side-by-side";

export type HeadFact = FactOf<"head">;

export function headsIn(facts: FactsFile, fromSec: number, toSec: number): HeadFact[] {
    return factsOf(facts, "head")
        .filter((head) => head.atSec >= fromSec && head.atSec <= toSec)
        .sort((a, b) => a.atSec - b.atSec);
}

/** A face this much smaller than the largest one hangs on a wall or stands far behind. */
const SMALL = 0.5;
/** Of two people the one who does so much more in the seconds around a moment is meant by it. */
const CLEARLY = 1.5;
const AROUND_SEC = 0.5;

/** The head closest to a moment; with several in one frame, the one who clearly reacts, else the largest. */
export const headNear = (facts: FactsFile, atSec: number, withinSec?: number): HeadFact | undefined =>
    meantAt(facts, atSec, withinSec)?.head;

/** The same, and whether another one stands beside him who reacts as much, so that nobody can say who is meant. */
export function meantAt(
    facts: FactsFile,
    atSec: number,
    withinSec = 0.8
): { head: HeadFact; isClear: boolean } | undefined {
    const [nearest, ...others] = headsIn(facts, atSec - withinSec, atSec + withinSec).sort((a, b) => {
        const apart = Math.abs(a.atSec - atSec) - Math.abs(b.atSec - atSec);
        return Math.abs(apart) > 0.05 ? apart : b.box.width * b.box.height - a.box.width * a.box.height;
    });
    if (!nearest) {
        return undefined;
    }

    const beside = others.filter(
        (head) => head.atSec === nearest.atSec && head.box.height >= SMALL * nearest.box.height
    );

    if (beside.length === 0) {
        return { head: nearest, isClear: true };
    }

    const during = { fromSec: atSec - AROUND_SEC, toSec: atSec + AROUND_SEC };
    const near = headsIn(facts, atSec - 2 * withinSec, atSec + 2 * withinSec);
    const [first, second] = [nearest, ...beside]
        .map((head, _, all) => {
            const isHis = (other: HeadFact) =>
                all.every((one) => Math.abs(across(other) - across(head)) <= Math.abs(across(other) - across(one)));
            return { head, much: reactionOf(facts, near.filter(isHis), during) };
        })
        .sort((a, b) => b.much - a.much);
    // Two who do nothing at all are a tie too.
    const isClear = first.much > NOTHING && first.much >= CLEARLY * second.much;
    return { head: isClear ? first.head : nearest, isClear };
}

const across = ({ box }: HeadFact) => middleOf(box).x;
