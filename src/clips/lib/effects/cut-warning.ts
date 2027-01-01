import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactOf } from "../facts";
import { factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { sec } from "./make";

const NEAR_SEC = 0.15;
const SENTENCE_NEAR_SEC = 0.3;
/** Longer than this and the better place is another clip. */
const MOST_SEC = 8;
const PAUSE_SEC = 0.4;
const MOST_CHOICES = 5;
const ENDS_SENTENCE = /[.!?…]["“”'»)]*$/u;
type Word = FactOf<"word">;

const PARAMS = defineParams([
    {
        id: "action",
        label: "What to do about it",
        kind: "choice",
        options: [
            { id: "tell", title: "Only tell me" },
            { id: "move", title: "Move the cut to a pause" },
        ],
        default: "tell",
        main: true,
    },
    { id: "to", label: "Where the cut goes", kind: "choice", options: [], default: null, main: true, after: "action" },
]);

interface BadCut {
    atSec: number;
    side: "start" | "end";
    /** The kept part that this cut belongs to. */
    part: { fromSec: number; toSec: number };
    reason: string;
}

const wordsOf = ({ facts }: Scene) => factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);

/** Captions of YouTube have no full stops at all. There a missing one says nothing. */
const hasStops = (words: readonly Word[]) => words.some((word) => ENDS_SENTENCE.test(word.text));

function badCuts(scene: Scene): BadCut[] {
    const { facts, context } = scene;
    const laughs = factsOf(facts, "sound").filter((fact) => fact.label === "laugh" && fact.score >= 0.5);
    const words = wordsOf(scene);
    const punctuated = hasStops(words);
    // A teaser and a replay play a part a second time. Their edges are no cuts of the clip.
    const parts = context.kept
        .filter(
            (part) =>
                !context.kept.some(
                    (other) => other !== part && other.fromSec <= part.fromSec && other.toSec >= part.toSec
                )
        )
        .sort((a, b) => a.fromSec - b.fromSec);
    const inLaugh = (atSec: number, side: BadCut["side"]) =>
        laughs.some((laugh) =>
            side === "end"
                ? laugh.toSec >= atSec - NEAR_SEC && laugh.fromSec < atSec - 0.3
                : laugh.fromSec <= atSec + NEAR_SEC && laugh.toSec > atSec + 0.3
        );
    const straddles = (atSec: number) =>
        words.some((word) => !word.estimated && word.fromSec < atSec - 0.05 && word.toSec > atSec + 0.05);

    return parts.flatMap((part, index): BadCut[] => {
        const splitBefore = parts[index - 1]?.toSec === part.fromSec;
        const splitAfter = parts[index + 1]?.fromSec === part.toSec;
        const first = words.find((word) => word.fromSec >= part.fromSec - 0.05);
        const last = words.filter((word) => word.toSec <= part.toSec + 0.05).at(-1);
        const found = (side: BadCut["side"], why: string): BadCut => {
            const atSec = side === "start" ? part.fromSec : part.toSec;
            return { atSec, side, part, reason: `The cut at ${clockAt(atSec)} ${why}` };
        };
        const start = inLaugh(part.fromSec, "start")
            ? found("start", "starts inside a laugh. Start a little earlier.")
            : straddles(part.fromSec) || startsInside(first, part.fromSec, punctuated)
              ? found("start", "starts in the middle of a sentence.")
              : null;
        const end = inLaugh(part.toSec, "end")
            ? found("end", "ends inside a laugh. Let it finish.")
            : straddles(part.toSec) || endsInside(last, part.toSec, punctuated)
              ? found("end", "ends in the middle of a sentence.")
              : null;
        return [...(start && !splitBefore ? [start] : []), ...(end && !splitAfter ? [end] : [])];
    });
}

function startsInside(word: Word | undefined, atSec: number, punctuated: boolean): boolean {
    return Boolean(
        punctuated && word && word.fromSec - atSec < SENTENCE_NEAR_SEC && /^["„“'«(]*\p{Ll}/u.test(word.text.trim())
    );
}

function endsInside(word: Word | undefined, atSec: number, punctuated: boolean): boolean {
    return Boolean(
        punctuated && word && atSec - word.toSec < SENTENCE_NEAR_SEC && !ENDS_SENTENCE.test(word.text.trim())
    );
}

/** The pauses inside the clip that a cut could go to, the nearest first; the end of a sentence goes before a breath. */
function betterPlaces(cut: BadCut, scene: Scene): Array<{ atSec: number; ends: boolean }> {
    const words = wordsOf(scene).filter((word) => word.toSec > cut.part.fromSec && word.fromSec < cut.part.toSec);
    const stops = hasStops(words);
    return words
        .slice(0, -1)
        .flatMap((word, index) => {
            const next = words[index + 1];
            const gap = next.fromSec - word.toSec;
            const ends = stops && ENDS_SENTENCE.test(word.text.trim());
            // Half of the pause stays with the words that remain, at most a third of a second.
            const atSec =
                cut.side === "end" ? word.toSec + Math.min(0.3, gap / 2) : next.fromSec - Math.min(0.3, gap / 2);
            return ends || gap >= PAUSE_SEC ? [{ atSec: sec(atSec), ends }] : [];
        })
        .filter(({ atSec }) => Math.abs(atSec - cut.atSec) <= MOST_SEC && Math.abs(atSec - cut.atSec) > 0.05)
        .sort(
            (a, b) => Number(b.ends) - Number(a.ends) || Math.abs(a.atSec - cut.atSec) - Math.abs(b.atSec - cut.atSec)
        )
        .slice(0, MOST_CHOICES);
}

const cuts = defineFact<BadCut>({
    id: "bad-cut",
    phrase: "the clip starts or ends inside a laugh or a sentence",
    none: "every cut stands between two sentences",
    find: (scene) =>
        badCuts(scene).map((cut) => ({
            fromSec: Math.max(0, cut.atSec - 0.5),
            toSec: Math.min(scene.facts.durationSec, cut.atSec + 0.5),
            peakSec: cut.atSec,
            score: 1,
            sure: 1,
            say: cut.reason,
            data: cut,
        })),
});

/** A clip without its context made streamers angry at clip channels, so a cut inside a laugh or a sentence is named. */
export class CutWarning extends ClipEffect<typeof PARAMS> {
    readonly id = "cut-warning";
    readonly title = "Cut in the middle";
    readonly about = "Warns when the clip starts or ends inside a laugh or a sentence.";
    readonly group = "guards";
    readonly worth = 1;
    readonly guard = true;
    readonly limits = { perClip: 20, apartSec: 0, notWith: [], overlap: true };
    readonly params = PARAMS;
    readonly when = cuts;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const cut = cuts.of(moment);

        if (!cut) {
            return refuse("no cut stands there");
        }

        const places = betterPlaces(cut, scene);
        const idOf = (atSec: number) => atSec.toFixed(2);
        const place = places.find(({ atSec }) => idOf(atSec) === own.to) ?? places[0];
        const options = {
            to: places.map(({ atSec, ends }) => ({
                id: idOf(atSec),
                title: `${clockAt(atSec)}, ${ends ? "where a sentence ends" : "in a pause"}`,
            })),
        };

        if (own.action !== "move") {
            return { ops: [], does: "", reason: cut.reason, options };
        }

        if (!place) {
            return refuse("no pause is near enough to that cut");
        }

        const range =
            cut.side === "end"
                ? { from: place.atSec, to: sec(cut.part.toSec) }
                : { from: sec(cut.part.fromSec), to: place.atSec };
        return {
            ops: [{ op: "cut", ...range }],
            does: "",
            reason: `${cut.reason} The clip now ${cut.side === "end" ? "ends" : "starts"} at ${clockAt(place.atSec)}.`,
            values: { to: idOf(place.atSec) },
            options,
        };
    }
}

export const cutWarning = new CutWarning();
