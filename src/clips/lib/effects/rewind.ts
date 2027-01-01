import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, type Moment, reaction, rule, type Scene } from "../conditions";
import type { FactOf } from "../facts";
import { factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { soundPath } from "../sounds";
import { sec } from "./make";

/** What plays twice: one sentence that a person can hold in mind. */
const SENTENCE = { minWords: 3, minSec: 0.9, maxSec: 4.5 };
const PAUSE_SEC = 0.45;
const ENDS_SENTENCE = /[.!?…]["“”'»)]*$/u;
const ENDS_PART = /[,;:]["“”'»)]*$/u;
const BREATH_SEC = 0.2;
const TO_REACTION_SEC = 1.5;
const AFTER_SEC = 0.35;
const WAIT_SEC = 2.5;
/** The picture runs back in still frames. Below a quarter of the speed the editor plays no sound with them. */
const STEP_FACTOR = 0.24;
const FRAME_SEC = 1 / 60 + 0.000001;

const PARAMS = defineParams([
    { id: "when", label: "What plays again", kind: "span", minSec: 0.8, maxSec: 8, default: null, main: true },
    {
        id: "back",
        label: "How long it runs back",
        kind: "number",
        min: 0.4,
        max: 2,
        step: 0.1,
        unit: "seconds",
        default: 1,
        main: true,
    },
    {
        id: "volume",
        label: "How loud the scratch is",
        kind: "number",
        min: 0,
        max: 1,
        step: 0.05,
        unit: "percent",
        default: 0.6,
        main: true,
    },
]);

export interface Sentence {
    fromSec: number;
    toSec: number;
    text: string;
}

/** The sentence that people react to. Of a long one it is the last part that starts after a comma. */
export function sentenceBefore(words: readonly FactOf<"word">[], atSec: number): Sentence | undefined {
    const last = words.findLastIndex((word) => word.fromSec < atSec - 0.1);

    if (last < 0 || atSec - words[last].toSec > TO_REACTION_SEC) {
        return undefined;
    }

    let first = last;
    const starts = (index: number) =>
        index === 0 ||
        words[index].fromSec - words[index - 1].toSec >= PAUSE_SEC ||
        ENDS_SENTENCE.test(words[index - 1].text);

    while (!starts(first) && words[last].toSec - words[first - 1].fromSec <= SENTENCE.maxSec) {
        first--;
    }

    if (!starts(first)) {
        first = words.findIndex((_, index) => index > first && ENDS_PART.test(words[index - 1].text));
    }

    if (first < 0 || first > last) {
        return undefined;
    }

    const said = words.slice(first, last + 1);
    const seconds = words[last].toSec - said[0].fromSec;
    return said.length >= SENTENCE.minWords && seconds >= SENTENCE.minSec
        ? {
              fromSec: said[0].fromSec,
              toSec: words[last].toSec,
              text: said
                  .map((word) => word.text)
                  .join(" ")
                  .replace(/[,;:]+$/u, ""),
          }
        : undefined;
}

/** Where the picture can turn round after the reaction: at a breath, else between two words, and never inside one. */
function breathAfter(words: readonly FactOf<"word">[], fromSec: number): number | undefined {
    const ends = words
        .map((word, index) => ({ atSec: word.toSec, gap: (words[index + 1]?.fromSec ?? word.toSec + 1) - word.toSec }))
        .filter(({ atSec, gap }) => atSec + gap > fromSec && atSec <= fromSec + WAIT_SEC);
    const end = ends.find(({ gap }) => gap >= BREATH_SEC) ?? ends.find(({ atSec }) => atSec >= fromSec);
    // The turn stays in the gap: the room after the word may not reach into the next one.
    return end
        ? Math.min(end.atSec + end.gap, Math.max(fromSec, end.atSec) + (end.gap >= BREATH_SEC ? 0.02 : 0))
        : undefined;
}

const micro = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * The picture running back: still frames from `latestSec` to `earliestSec`, each a short clip that plays when the movie
 * reaches `replayAt`, together `seconds` long.
 */
export function stillsBack({
    earliestSec,
    latestSec,
    replayAt,
    seconds,
}: {
    earliestSec: number;
    latestSec: number;
    replayAt: number;
    seconds: number;
}) {
    const steps = Math.max(4, Math.floor((seconds * STEP_FACTOR) / FRAME_SEC));
    const factor = Math.round(((steps * FRAME_SEC) / seconds) * 1e4) / 1e4;
    return Array.from({ length: steps }, (_, index) => {
        const from = micro(latestSec - FRAME_SEC - ((latestSec - FRAME_SEC - earliestSec) * index) / (steps - 1));
        return { op: "speed" as const, from, to: micro(from + FRAME_SEC), factor, replayAt: micro(replayAt) };
    });
}

/** Still frames from `atSec` back to `toSec`, each a short clip, and then the range once more as it was. */
export function rewindOps(
    toSec: number,
    atSec: number,
    { back: seconds, volume } = { back: 1, volume: 0.6 }
): EditOp[] {
    return [
        ...stillsBack({ earliestSec: toSec, latestSec: atSec, replayAt: atSec, seconds }),
        { op: "speed", from: micro(toSec), to: micro(atSec), factor: 1, replayAt: micro(atSec) },
        // It starts at the end of the first pass, because the second one has the same times of the movie.
        ...(volume > 0
            ? [
                  {
                      op: "voiceover",
                      at: sec(atSec - 0.02),
                      file: soundPath("scratch", seconds),
                      volume,
                      label: "Rewind",
                  } as const,
              ]
            : []),
    ];
}

const wordsIn = ({ facts }: Scene) => factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);

export class Rewind extends ClipEffect<typeof PARAMS> {
    readonly id = "rewind";
    readonly title = "Record scratch and rewind";
    readonly about =
        "After a sentence that people react to, the picture runs back with a scratch, and the sentence plays again.";
    readonly group = "sound";
    readonly size = "star";
    readonly worth = 0.85;
    readonly needs = ["words"] as const;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["instant-replay"] };
    readonly params = PARAMS;
    readonly when = all(
        reaction(0.1),
        rule("one short sentence comes right before it", ({ peakSec }, scene) =>
            sentenceBefore(wordsIn(scene), peakSec) ? null : "no short sentence comes right before it"
        )
    );

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const words = wordsIn(scene);
        const sentence = sentenceBefore(words, moment.peakSec);

        if (!sentence && !own.when) {
            return refuse("no short sentence comes right before it");
        }

        const said = sentence?.toSec ?? moment.peakSec;
        const at = own.when ? own.when.toSec : breathAfter(words, Math.max(moment.peakSec, said) + AFTER_SEC);
        const from = Math.max(0, own.when?.fromSec ?? (sentence?.fromSec ?? 0) - 0.08);

        if (at === undefined || at + 0.5 > facts.durationSec) {
            return refuse("nobody takes a breath after it, so the picture would turn round inside a word");
        }

        if (!context.kept.some((part) => part.fromSec <= from + 0.01 && part.toSec >= at)) {
            return refuse("a part of it is cut away");
        }

        const estimated = words.some((word) => word.estimated && word.toSec > from && word.fromSec < at);
        return {
            ops: rewindOps(from, at, own),
            does: `Run back from ${clockAt(at)} to ${clockAt(from)} with a scratch${sentence ? ` and play "${sentence.text}" again` : ""}`,
            note: `The clip gets ${(own.back + at - from).toFixed(1)} s longer.${
                estimated ? " The word times are estimated, so check where it starts." : ""
            }`,
            quality: estimated ? 0.85 : 1,
            fromSec: at,
            toSec: at + own.back + (at - from),
            values: { when: { fromSec: sec(from), toSec: sec(at) } },
        };
    }
}

export const rewind = new Rewind();
