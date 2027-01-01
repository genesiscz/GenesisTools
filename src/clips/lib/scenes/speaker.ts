import { type Box, type FactOf, type FactsFile, factsOf } from "../facts";
import { phrasesOf } from "../phrases";
import { blockedBy, type LayoutRow, type PartBoxes } from "./layouts";
import { pairIn, type Side, spreadOf } from "./side-by-side";

/** Who of two people speaks in each sentence, and the hard cuts that follow from it. */

interface Span {
    fromSec: number;
    toSec: number;
}

export interface Shot extends Span {
    side: Side;
}

const SIDES: readonly Side[] = ["left", "right"];

/** Nobody can follow cuts that come faster than this. */
export const LEAST_SHOT_SEC = 1.2;
/** A mouth that speaks opens and closes at least so much. */
const SPEAKS = 0.06;
/** So much more than the mouth of the other one, or it stays open who speaks. */
const CLEARLY = 1.8;
/** With fewer readings of a mouth nobody can tell. */
export const LEAST_READINGS = 3;
const NEAR_SEC = 0.1;
/** The picture is there just before the voice. */
export const AHEAD_SEC = 0.12;

/** Whose mouth speaks in one sentence. Null: more than one moves, or none, or somebody cannot be seen. */
export function speakerAmong(
    { fromSec, toSec }: Span,
    people: ReadonlyArray<ReadonlyArray<FactOf<"head">>>
): number | null {
    const mouths = people.map((heads) => {
        const during = heads.filter(({ atSec }) => atSec >= fromSec - NEAR_SEC && atSec <= toSec + NEAR_SEC);
        const open = during.flatMap(({ mouthOpen }) => (mouthOpen === null ? [] : [mouthOpen]));
        return open.length >= LEAST_READINGS ? spreadOf(open) : null;
    });
    const read = mouths.flatMap((mouth) => (mouth === null ? [] : [mouth]));
    const most = Math.max(0, ...read);

    if (read.length < people.length || most < SPEAKS) {
        return null;
    }

    const speaker = read.indexOf(most);
    return read.every((mouth, index) => index === speaker || most >= CLEARLY * mouth) ? speaker : null;
}

/**
 * The stretch in shots, each on the one who speaks. A cut comes at the end of a sentence, and only for somebody who then
 * speaks long enough. Where the mouths do not tell it, the picture stays. Empty: nobody can tell who speaks at all.
 */
export function shotsOf(facts: FactsFile, span: Span, camera: Box): Shot[] {
    const pair = pairIn(facts, span, camera);

    if (!pair) {
        return [];
    }

    const words = factsOf(facts, "word")
        .filter((word) => word.toSec > span.fromSec && word.fromSec < span.toSec)
        .sort((a, b) => a.fromSec - b.fromSec);
    const said = phrasesOf(words).map((phrase, index, all) => {
        const during = { fromSec: phrase[0].fromSec, toSec: phrase.at(-1)?.toSec ?? phrase[0].toSec };
        const speaker = speakerAmong(during, [pair.left, pair.right]);
        const side = speaker === null ? null : SIDES[speaker];
        return { ...during, before: all[index - 1]?.at(-1)?.toSec ?? span.fromSec, side };
    });
    const joined = (turns: readonly Turn[]): Turn[] => {
        const list: Turn[] = [];

        for (const turn of turns) {
            const last = list.at(-1);

            if (last?.side === turn.side) {
                last.toSec = turn.toSec;
            } else {
                list.push({ ...turn });
            }
        }

        return list;
    };
    const turns = joined(said.flatMap(({ side, ...times }) => (side ? [{ ...times, side }] : [])));
    // One word of the other one in between is no turn.
    const kept = joined(turns.filter(({ fromSec, toSec }) => toSec - fromSec >= LEAST_SHOT_SEC));
    const cuts = kept.map(({ side, fromSec, before }, index) => ({
        side,
        atSec: index === 0 ? span.fromSec : Math.min(fromSec, Math.max(before, fromSec - AHEAD_SEC)),
    }));
    return cuts.map(({ side, atSec }, index) => ({
        side,
        fromSec: atSec,
        toSec: cuts[index + 1]?.atSec ?? span.toSec,
    }));
}

interface Turn extends Span {
    side: Side;
    /** Where the sentence before it ends. */
    before: number;
}

/** Why a layout cannot show a stretch, in words for a person, or null. */
export function blockedHere(row: LayoutRow, boxes: PartBoxes, facts: FactsFile, span: Span): string | null {
    const why = blockedBy(row, boxes);

    if (why || !row.turns) {
        return why;
    }

    const isTold = boxes.camera && shotsOf(facts, span, boxes.camera).length > 0;
    return isTold ? null : "Nobody can tell who speaks here: the words are missing, or both mouths move alike.";
}
