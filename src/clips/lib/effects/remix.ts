import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { all, defineFact, type Moment, rule, type Scene } from "../conditions";
import type { FactOf } from "../facts";
import { factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { drumsPath } from "../sounds";
import { foldChat } from "../words";
import { sec } from "./make";

const MAX_PHRASE = 4;
/** A single word must come back more often than a phrase before anybody hears it as a habit. */
const MIN_TIMES = { word: 4, phrase: 3 };
const MIN_LETTERS = 4;
const PHRASE_SEC = { min: 0.35, max: 2.2 };
const BPM = { min: 88, max: 160 };
const GAP_SEC = 0.25;

const PARAMS = defineParams([
    {
        id: "times",
        label: "How many times it comes again",
        kind: "number",
        min: 1,
        max: 8,
        step: 1,
        unit: "count",
        default: 3,
        main: true,
    },
    {
        id: "drums",
        label: "How loud the drums are",
        kind: "number",
        min: 0,
        max: 1,
        step: 0.05,
        unit: "percent",
        default: 0.7,
        main: true,
    },
    {
        id: "beat",
        label: "How fast the drums are",
        kind: "choice",
        options: [
            { id: "slow", title: "Half as fast" },
            { id: "usual", title: "As he speaks" },
            { id: "fast", title: "Twice as fast" },
        ],
        default: "usual",
    },
]);
const PACE: Readonly<Record<string, number>> = { slow: 0.5, usual: 1, fast: 2 };

export interface Refrain {
    text: string;
    times: number;
    /** The last time he says it. */
    fromSec: number;
    toSec: number;
}

const bare = (text: string) => foldChat(text).replace(/[^\p{L}\p{N}]/gu, "");

/** The longest group of words that he says again and again, with its last place. */
export function refrainOf(
    words: readonly FactOf<"word">[],
    /** The stretches that play: only what stands whole inside one of them is said. */
    kept?: ReadonlyArray<{ fromSec: number; toSec: number }>
): Refrain | undefined {
    const plays = (fromSec: number, toSec: number) =>
        !kept || kept.some((part) => part.fromSec <= fromSec && part.toSec >= toSec);

    for (let size = MAX_PHRASE; size >= 1; size--) {
        const groups = new Map<string, FactOf<"word">[][]>();

        for (let first = 0; first + size <= words.length; first++) {
            const said = words.slice(first, first + size);
            const joined = said.map((word) => bare(word.text));
            const seconds = said[size - 1].toSec - said[0].fromSec;
            const close = said.slice(1).every((word, index) => word.fromSec - said[index].toSec < GAP_SEC);

            // A cut on an estimated time cuts into a word, and then he says something that he did not say.
            if (
                !close ||
                said.some((word) => word.estimated) ||
                !plays(said[0].fromSec, said[size - 1].toSec) ||
                joined.some((text) => !text) ||
                joined.join("").length < MIN_LETTERS ||
                seconds < PHRASE_SEC.min ||
                seconds > PHRASE_SEC.max
            ) {
                continue;
            }

            const key = joined.join(" ");
            const before = groups.get(key) ?? [];

            if (before.length === 0 || before[before.length - 1][size - 1].toSec <= said[0].fromSec + 0.01) {
                groups.set(key, [...before, said]);
            }
        }

        const best = [...groups.values()]
            .filter((times) => times.length >= (size === 1 ? MIN_TIMES.word : MIN_TIMES.phrase))
            .sort((a, b) => b.length - a.length)[0];
        const last = best?.at(-1);

        if (last) {
            return {
                text: last.map((word) => word.text).join(" "),
                times: best.length,
                fromSec: last[0].fromSec,
                toSec: last[size - 1].toSec,
            };
        }
    }

    return undefined;
}

const refrains = defineFact<Refrain>({
    id: "refrain",
    phrase: "he says the same words three times or more, and their times were heard",
    none: "no sentence comes back often enough with times that were heard",
    find({ facts, context }) {
        const words = factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);
        const refrain = refrainOf(words, context.kept);
        return refrain
            ? [
                  {
                      fromSec: refrain.fromSec,
                      toSec: refrain.toSec,
                      peakSec: refrain.fromSec,
                      score: Math.min(1, 0.3 + 0.08 * refrain.times),
                      sure: 0.9,
                      say: `he says it ${refrain.times} times in this clip`,
                      data: refrain,
                  },
              ]
            : [];
    },
});

export class Remix extends ClipEffect<typeof PARAMS> {
    readonly id = "remix";
    readonly title = "Remix";
    readonly about =
        "A sentence that he repeats becomes a rhythm with drums. Only for a streamer whose programme or word allows it.";
    readonly group = "sound";
    readonly size = "star";
    readonly worth = 0.8;
    readonly needs = ["words"] as const;
    readonly offAtFirst = true;
    readonly whyOff = "The streamer has to allow it.";
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["instant-replay", "rewind"] };
    readonly params = PARAMS;
    readonly when = all(
        refrains,
        rule("the streamer allows edited clips", (_, { context }) =>
            context.permission ? null : "nothing says that this streamer allows a remix"
        )
    );

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { context }: Scene): Built | Refused {
        const refrain = refrains.of(moment);

        if (!context.permission) {
            return refuse("nothing says that this streamer allows a remix");
        }

        if (!refrain) {
            return refuse("no sentence comes back often enough there");
        }

        const seconds = refrain.toSec - refrain.fromSec;
        const usual = [1, 2, 3, 4, 6].find((count) => (60 * count) / seconds >= BPM.min) ?? 1;
        // Whole beats in one sentence, or the drums would run away from the voice.
        const beats = Math.max(1, Math.round(usual * (PACE[own.beat] ?? 1)));
        const bpm = (60 * beats) / seconds;

        if ((60 * usual) / seconds > BPM.max) {
            return refuse("the sentence is too short for drums");
        }

        const from = sec(refrain.fromSec);
        const to = sec(refrain.toSec);
        return {
            ops: [
                ...Array.from(
                    { length: own.times },
                    () => ({ op: "speed", from, to, factor: 1, replayAt: to }) as const
                ),
                ...(own.drums > 0
                    ? [
                          {
                              op: "voiceover",
                              at: from,
                              file: drumsPath(bpm, beats * (own.times + 1)),
                              volume: own.drums,
                              label: "Remix: drums",
                          } as const,
                      ]
                    : []),
            ],
            does: `Play "${refrain.text}" ${own.times + 1} times in a row over drums with ${Math.round(bpm)} beats a minute`,
            note: `${context.permission} allows edited clips of him; read its rules before you post a remix.`,
            fromSec: from,
            toSec: to + own.times * seconds,
        };
    }
}

export const remix = new Remix();
