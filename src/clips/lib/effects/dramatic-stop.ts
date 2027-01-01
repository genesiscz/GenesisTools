import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, defineFact, type Moment, rule, type Scene } from "../conditions";
import type { FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { findMoments, listed } from "../moments";
import { defineParams, type ValuesOf } from "../params";
import { musicSpans, spokenUntil } from "../voice";
import { sec } from "./make";
import { MOVIE_SOUND } from "./music-out";

const MIN_SCORE = 0.2;
/** The breath before the punchline. Shorter it is no silence, longer it is a pause that needs no help. */
const GAP = { min: 0.3, max: 2.5 };
/** The punchline is short, and the reaction comes right after it. */
const PUNCHLINE_SEC = 3;
const TO_REACTION_SEC = 2;
const MAX_WORDS = 8;
const EDGE_SEC = 0.04;

const PARAMS = defineParams([
    {
        id: "silence",
        label: "How long it is silent before the words",
        kind: "number",
        min: 0.1,
        max: 2.5,
        step: 0.05,
        unit: "seconds",
        default: null,
        main: true,
    },
    {
        id: "stay",
        label: "Added music stays away during the words",
        help: "Only for music that you put under the clip. Music in the picture's own sound comes back with the words",
        kind: "switch",
        default: true,
        main: true,
    },
]);

interface Punchline {
    /** The end of the word before the breath. */
    gapFrom: number;
    /** The first word of the punchline starts. */
    fromSec: number;
    toSec: number;
    text: string;
    /** One of the times was spread over a sentence and not heard. */
    estimated: boolean;
}

/** The last words before the reaction that a breath stands in front of. */
export function punchlineBefore(words: readonly FactOf<"word">[], atSec: number): Punchline | undefined {
    const said = words.filter((word) => word.fromSec < atSec);

    for (let first = said.length - 1; first > 0 && said.length - first <= MAX_WORDS; first--) {
        const gap = said[first].fromSec - said[first - 1].toSec;
        const last = said.at(-1);

        if (!last || atSec - said[first].fromSec > PUNCHLINE_SEC || atSec - last.toSec > TO_REACTION_SEC) {
            return undefined;
        }

        if (gap >= GAP.min) {
            return gap > GAP.max
                ? undefined
                : {
                      gapFrom: said[first - 1].toSec,
                      fromSec: said[first].fromSec,
                      toSec: Math.min(last.toSec, atSec),
                      estimated: said.slice(first - 1).some((word) => word.estimated),
                      text: said
                          .slice(first)
                          .map((word) => word.text)
                          .join(" "),
                  };
        }
    }

    return undefined;
}

const heardWords = (facts: FactsFile) =>
    factsOf(facts, "word")
        .sort((a, b) => a.fromSec - b.fromSec)
        .map((word) => ({ ...word, toSec: spokenUntil(word, word.text.length) }));

const punchlines = defineFact<Punchline>({
    id: "breath-before-punchline",
    phrase: "he breathes in before a short sentence, and people react to it within 2 s",
    none: "no short sentence with a breath before it gets a reaction",
    find({ facts }) {
        const words = heardWords(facts);
        return findMoments(facts)
            .filter((moment) => moment.score >= MIN_SCORE)
            .flatMap((moment) => {
                const line = punchlineBefore(words, moment.atSec);
                // A breath between two estimated words is a guess about a guess.
                return line && !line.estimated
                    ? [
                          {
                              fromSec: line.gapFrom,
                              toSec: line.toSec,
                              peakSec: line.fromSec,
                              score: Math.min(1, 0.3 + moment.score),
                              sure: 0.7,
                              say: `no word falls for ${(line.fromSec - line.gapFrom).toFixed(1)} s before "${line.text}" and then ${listed(moment.why)}`,
                              data: line,
                          },
                      ]
                    : [];
            });
    },
});

const playsUnder = (facts: FactsFile, fromSec: number, toSec: number) =>
    musicSpans(facts).some((span) => span.fromSec <= fromSec && span.toSec >= toSec);

export class DramaticStop extends ClipEffect<typeof PARAMS> {
    readonly id = "dramatic-stop";
    readonly title = "Dramatic stop";
    readonly about =
        "The music stops one moment before the punchline. Only for a clip with music, its own or a new one.";
    readonly group = "sound";
    readonly size = "large";
    readonly worth = 0.7;
    readonly needs = ["words"] as const;
    readonly offAtFirst = true;
    readonly params = PARAMS;
    readonly when = all(
        punchlines,
        rule("music plays there", (moment, { facts, context }) => {
            const line = punchlines.of(moment);
            return context.music || playsUnder(facts, line?.gapFrom ?? moment.fromSec, line?.fromSec ?? moment.peakSec)
                ? null
                : "no music plays there that could stop";
        })
    );

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const line = punchlines.of(moment);
        const start = line?.fromSec ?? moment.peakSec;
        const breath = line ? line.fromSec - line.gapFrom - EDGE_SEC : 0.5;
        // The silence may not reach into the word before it.
        const long = Math.min(own.silence ?? breath, line ? breath : start);
        const silence = { from: sec(start - long), to: sec(start - EDGE_SEC) };
        const inMovie = playsUnder(facts, silence.from, silence.to);

        if (silence.to - silence.from < 0.05) {
            return refuse("there is no room for a silence before that second");
        }

        if (!context.music && !inMovie) {
            return refuse("no music plays there that could stop");
        }

        const back = own.stay ? (line?.toSec ?? start + 1) : start;
        return {
            ops: [
                ...(inMovie ? [{ op: "audioMute", id: MOVIE_SOUND, ...silence } as const] : []),
                ...(context.music
                    ? [
                          {
                              op: "audioMute",
                              id: "music",
                              from: silence.from,
                              to: sec(Math.max(back, silence.to)),
                          } as const,
                      ]
                    : []),
            ],
            does: `Stop ${context.music ? `the music ${context.music.name}` : "all sound"} at ${clockAt(silence.from)}`,
            note: context.music
                ? `The music comes back ${own.stay ? "after" : "with"} these words.`
                : "The words themselves stay as they are.",
            fromSec: silence.from,
            toSec: back,
            values: { silence: sec(long) },
        };
    }
}

export const dramaticStop = new DramaticStop();
