import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { type Condition, defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import { type Notes, readNotes } from "../notes";
import type { ValuesOf } from "../params";
import { spanOf, TEXT, writeText } from "./text-parts";
import { label, wordsOf } from "./words-of";

const SHOWN_SEC = 2.2;
/** A thought that stands shorter than this is gone before anybody has read it. */
const LEAST_SEC = 1;
type Thought = Notes["voice"][number];

export class InnerVoice extends ClipEffect<typeof TEXT> {
    readonly id = "inner-voice";
    readonly title = "Subtitle of the inner voice";
    readonly about =
        `In a pause, one made-up thought, marked as such. Ask for it with \`${toolCommand("clips notes")} <movie> --voice\`.`;
    readonly group = "words";
    readonly size = "large";
    readonly worth = 0.4;
    // Words that nobody said are a joke at his cost, so a careful clip has none.
    readonly limits = { perClip: { careful: 0, normal: 1, wild: 1 }, apartSec: 0, notWith: [] };
    readonly params = TEXT;
    readonly when: Condition;
    private readonly thoughts: FactCondition<Thought>;

    constructor(thoughtsOf: (movie: string) => readonly Thought[] = (movie) => readNotes(movie).voice) {
        super();
        this.thoughts = defineFact<Thought>({
            id: "thoughts",
            phrase: "a thought was written for a pause",
            none: "no thought was written for a pause of this clip",
            find: ({ facts }) =>
                thoughtsOf(facts.movie).map((thought) => ({
                    fromSec: thought.atSec,
                    toSec: thought.atSec,
                    peakSec: thought.atSec,
                    score: 1,
                    sure: 1,
                    say: "he says nothing there and his face says it all",
                    data: thought,
                })),
        });
        this.when = this.thoughts;
    }

    build(moment: Moment, own: ValuesOf<typeof TEXT>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const thought = own.text ?? this.thoughts.of(moment)?.text;

        if (!thought) {
            return refuse("no thought was written for this clip, so write one yourself");
        }

        const words = wordsOf(facts);
        // A word that is on at the start is waited for: the thought stands in the pause after it.
        const from = words.reduce(
            (at, word) => (word.fromSec <= at && word.toSec > at ? word.toSec : at),
            moment.peakSec + 0.15
        );
        // It ends when the voice comes back, so that it never stands over the words that follow.
        const next = words.find((word) => word.fromSec > from)?.fromSec ?? facts.durationSec;
        const found = { fromSec: from, toSec: Math.min(facts.durationSec, moment.peakSec + SHOWN_SEC, next) };

        if (!own.when && found.toSec - found.fromSec < LEAST_SEC) {
            return refuse("he speaks again before anybody could read it");
        }

        const during = spanOf(own.when, found);
        // Always marked, whoever wrote it, so that nobody reads it as a quote.
        const written = writeText({
            scene,
            own,
            text: `💭 ${label(context.language, "inner")}:\n${thought}`,
            during,
            sizes: [0.05, 0.042, 0.036],
            wanted: { x: 0.5, y: 0.6 },
            animate: { kind: "fade", ms: 200 },
            insists: own.text !== null,
        });
        return "refused" in written
            ? written
            : {
                  ops: [written.op],
                  does: `Write a made-up thought at ${clockAt(during.fromSec)}, marked as the inner voice`,
                  ...during,
                  values: { ...written.values, text: thought, when: during },
              };
    }
}

export const innerVoice = new InnerVoice();
