import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import type { ValuesOf } from "../params";
import { defineParams } from "../params";
import { payoffs } from "./called-it";
import { sec } from "./make";
import { spanOf, TEXT_LOOK, WORDS, writeText } from "./text-parts";
import { label, wordsOf } from "./words-of";

/** A shorter clip than this gives nobody a reason to wait for a second part. */
const MIN_KEPT_SEC = 10;
const PAUSE_SEC = 0.35;
const CARD_SEC = 1.4;
/** A sentence that starts this long before the peak is not the one that ends in it. */
const MAX_BEFORE_SEC = 8;

const PARAMS = defineParams([
    WORDS,
    ...TEXT_LOOK,
    {
        id: "when",
        label: "When the words show; the clip ends with them",
        kind: "span",
        minSec: 0.6,
        maxSec: 6,
        default: null,
    },
]);

/** Where the sentence that leads into a peak starts: the last pause or full stop before it. */
export function cutPoint(facts: FactsFile): { atSec: number; peakSec: number } | null {
    const words = wordsOf(facts);
    const starts = words.filter((word, index) => {
        const before = words[index - 1];
        return before && (word.fromSec - before.toSec >= PAUSE_SEC || /[.!?…]["“”'»]*$/u.test(before.text));
    });

    for (const peakSec of payoffs(facts).filter((atSec) => atSec >= MIN_KEPT_SEC)) {
        const start = starts
            .filter((word) => word.fromSec <= peakSec - 0.5 && peakSec - word.fromSec <= MAX_BEFORE_SEC)
            .at(-1);

        if (start && start.fromSec >= MIN_KEPT_SEC) {
            return { atSec: start.fromSec, peakSec };
        }
    }

    return null;
}

const answers = defineFact<{ atSec: number; peakSec: number }>({
    id: "sentence-before-the-answer",
    phrase: `a sentence leads to a reaction, at least ${MIN_KEPT_SEC} s after the start`,
    none: `no sentence leads to a reaction later than ${MIN_KEPT_SEC} s after the start`,
    find({ facts }) {
        const found = cutPoint(facts);
        return found
            ? [
                  {
                      fromSec: found.atSec - CARD_SEC,
                      toSec: found.atSec,
                      peakSec: found.atSec,
                      score: 1,
                      sure: 0.8,
                      say: `the sentence there leads to the reaction at ${clockAt(found.peakSec)}`,
                      data: found,
                  },
              ]
            : [];
    },
});

export class UnfinishedEnd extends ClipEffect<typeof PARAMS> {
    readonly id = "unfinished-end";
    readonly title = "Unfinished end";
    readonly about =
        "Cuts the clip just before the answer and says that part two follows. You have to publish that part.";
    readonly group = "words";
    readonly size = "star";
    readonly worth = 0.45;
    readonly stands = "end";
    // It takes the point of the clip away, and it promises a second part that a person has to make.
    readonly offAtFirst = true;
    readonly whyOff = "It takes the point of the clip away and promises a part that you have to publish.";
    readonly params = PARAMS;
    readonly when = answers;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const during = spanOf(own.when, { fromSec: Math.max(0, moment.peakSec - CARD_SEC), toSec: moment.peakSec });

        if (facts.durationSec - during.toSec < 0.5) {
            return refuse("the clip ends there anyway");
        }

        const text = own.text ?? label(context.language, "next");
        const written = writeText({
            scene,
            own,
            text,
            during,
            sizes: [0.1, 0.08],
            wanted: { x: 0.5, y: 0.2 },
            animate: { kind: "slideUp", ms: 250 },
            insists: own.text !== null,
        });
        return "refused" in written
            ? written
            : {
                  ops: [written.op, { op: "cut", from: sec(during.toSec), to: sec(facts.durationSec) }],
                  does: `End at ${clockAt(during.toSec)} and write "${text}"`,
                  note: "You have to publish the second part.",
                  ...during,
                  values: { ...written.values, text, when: during },
              };
    }
}

export const unfinishedEnd = new UnfinishedEnd();
