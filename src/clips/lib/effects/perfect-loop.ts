import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { findMoments } from "../moments";
import { defineParams, type ValuesOf } from "../params";
import { sec } from "./make";

/** Close enough: far less than two pictures with two seconds between them, or hardly more than one step of the motion. */
const MAX_SHARE = 0.4;
const MAX_STEPS = 2;
/** In a clip of fast cuts everything is far from everything, so the pictures must also be close in themselves. */
const MAX_DIFFERENCE = 25;
/** And no more than this share of how bright the clip is. */
const MOST_OF_LIGHT = 0.3;
/** With less than this between two pictures everything is alike, and a loop says nothing about the clip. */
const MIN_USUAL = 4;
const MIN_LEFT_SEC = 7;
const AFTER_MOMENT_SEC = 0.8;
const EDGE_SEC = 0.05;
/** What the whole clip is worth against its loop. */
const CUT_COST = 0.6;

/** More places than this to choose from are the same place a few frames apart. */
const MOST_CHOICES = 6;
const APART_SEC = 0.5;

const PARAMS = defineParams([
    { id: "end", label: "Where it ends", kind: "choice", options: [], default: null, main: true },
    { id: "start", label: "It may cut the start too", kind: "switch", default: true, main: true },
]);

type Pair = FactOf<"loop">;
const jump = (pair: Pair) => Math.max(pair.difference, pair.step) / pair.usual;

const partOf = ({ facts, context }: Scene) => ({
    start: context.kept[0]?.fromSec ?? 0,
    end: context.kept.at(-1)?.toSec ?? facts.durationSec,
});

/** People say about so many words in a second. */
const WORDS_PER_SEC = 2.5;

/** The words that go with the end, and with the start when nobody wrote down what is said: then all of it is a guess. */
function lostWords(scene: Scene, { fromSec, toSec }: Pair): number {
    const words = factsOf(scene.facts, "word");
    const { start, end } = partOf(scene);
    return words.length === 0
        ? Math.round((fromSec - start + (end - toSec)) * WORDS_PER_SEC)
        : words.filter((word) => word.fromSec >= toSec - 0.06 && word.fromSec < end).length;
}

/** How far two pictures of this clip may be apart. In the dark every picture is close to every other one. */
function closeEnough(facts: FactsFile): number {
    const means = factsOf(facts, "light").map(({ mean }) =>
        average(mean.match(/../g)?.map((cell) => Number.parseInt(cell, 16)) ?? [])
    );
    return means.length > 0 ? Math.min(MAX_DIFFERENCE, average(means) * MOST_OF_LIGHT) : MAX_DIFFERENCE;
}
const average = (values: readonly number[]) =>
    values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

/** The places where the clip can run round, the best first: a small jump, and little of the clip lost. */
function loopsOf(scene: Scene, mostWords: number): Pair[] {
    const { facts } = scene;
    const { start, end } = partOf(scene);
    const words = factsOf(facts, "word");
    const inWord = (atSec: number) => words.some((word) => word.fromSec < atSec - 0.06 && word.toSec > atSec + 0.06);
    const most = closeEnough(facts);
    // A reaction that is cut away already is nothing that a loop could lose.
    const { kept } = scene.context;
    const isKept = ({ atSec, toSec }: { atSec: number; toSec: number }) =>
        kept.length === 0 || kept.some((part) => part.fromSec < toSec && part.toSec > atSec);
    const moments = findMoments(facts).filter((moment) => moment.score >= 0.2 && isKept(moment));
    const cost = (pair: Pair) =>
        0.5 * jump(pair) + (CUT_COST * (pair.fromSec - start + (end - pair.toSec))) / Math.max(1, end - start);
    return factsOf(facts, "loop")
        .filter(
            (item) =>
                item.usual >= MIN_USUAL &&
                item.difference <= most &&
                (item.difference <= item.usual * MAX_SHARE || item.difference <= item.step * MAX_STEPS) &&
                item.fromSec >= start - 0.01 &&
                item.toSec <= end + 0.01 &&
                item.toSec - item.fromSec >= MIN_LEFT_SEC &&
                !inWord(item.fromSec) &&
                !inWord(item.toSec) &&
                lostWords(scene, item) <= mostWords &&
                // What people react to stays, and so do the words before the start.
                !moments.some(
                    (moment) => moment.toSec + AFTER_MOMENT_SEC > item.toSec || moment.atSec < item.fromSec
                ) &&
                !words.some((word) => word.fromSec < item.fromSec - 0.06 && word.toSec > start)
        )
        .sort((a, b) => cost(a) - cost(b))
        .filter(farFromBetter());
}

/** Keeps a place only when no better one, kept or not, stands within APART_SEC of its second. */
function farFromBetter(): (pair: Pair) => boolean {
    const seen = new Map<number, number[]>();

    return ({ toSec }) => {
        const cell = Math.floor(toSec / APART_SEC);
        const isNear = [cell - 1, cell, cell + 1].some((at) =>
            seen.get(at)?.some((other) => Math.abs(other - toSec) < APART_SEC)
        );
        const own = seen.get(cell);

        if (own) {
            own.push(toSec);
        } else {
            seen.set(cell, [toSec]);
        }

        return !isNear;
    };
}

const loops = defineFact<Pair[]>({
    id: "same-picture",
    phrase: "a picture comes back that is nearly the first one, and at most {lost} words stand behind it",
    none: (scene, read) =>
        loopsOf(scene, Number.POSITIVE_INFINITY).length > 0
            ? `more than ${read("lost")} words would be gone behind that picture`
            : "no picture of the clip is close enough to its first one",
    numbers: [
        {
            param: {
                id: "lost",
                label: "How many words may be lost at the end",
                kind: "number",
                min: 0,
                max: 60,
                step: 1,
                unit: "count",
                default: null,
            },
            // A loop is a small gift for the viewer, and never worth a sentence.
            value: { careful: 0, normal: 3, wild: 10 },
            loosest: "most",
        },
    ],
    find(scene, read) {
        const found = loopsOf(scene, read("lost"));
        const [best] = found;
        const { start, end } = partOf(scene);
        const cut = best ? (best.fromSec - start + (end - best.toSec)) / Math.max(1, end - start) : 0;
        return best
            ? [
                  {
                      fromSec: best.toSec,
                      toSec: Math.max(end, best.toSec + 0.1),
                      peakSec: best.toSec,
                      score: Math.max(0, 1 - 0.7 * jump(best) - 0.8 * cut),
                      sure: 0.8,
                      say: `these two pictures are nearly the same: 95 of 100 points differ by at most ${best.difference} of 255, and with two seconds between two pictures of this clip it is ${best.usual}`,
                      data: found,
                  },
              ]
            : [];
    },
});

export class PerfectLoop extends ClipEffect<typeof PARAMS> {
    readonly id = "perfect-loop";
    readonly title = "Perfect loop";
    readonly about = "Cuts the clip where its last picture is close to its first one, so it runs round without a jump.";
    readonly group = "sound";
    readonly stands = "end";
    readonly worth = 0.7;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["unfinished-end"] };
    readonly params = PARAMS;
    readonly when = loops;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { start, end } = partOf(scene);
        const all = (loops.of(moment) ?? loopsOf(scene, Number.POSITIVE_INFINITY)).filter(
            (item) => own.start || item.fromSec - start <= EDGE_SEC
        );
        const idOf = (item: Pair) => item.toSec.toFixed(1);
        const pair = all.find((item) => idOf(item) === own.end) ?? all[0];

        if (!pair) {
            return refuse("no picture of the clip is close enough to its first one");
        }

        const cutsStart = pair.fromSec - start > EDGE_SEC;
        const ops: EditOp[] = [
            ...(cutsStart ? [{ op: "cut", from: sec(start), to: sec(pair.fromSec) } as const] : []),
            ...(end - pair.toSec > EDGE_SEC ? [{ op: "cut", from: sec(pair.toSec), to: sec(end) } as const] : []),
        ];

        if (ops.length === 0) {
            return refuse("the clip runs round without a jump already");
        }

        const lost = lostWords(scene, pair);
        const words = factsOf(scene.facts, "word");
        const guessed = words.some((word) => word.estimated);
        const gone = words.length > 0 ? `the last ${lost} words are gone` : "nobody knows which words are gone";
        return {
            ops,
            does: `End the clip at ${clockAt(pair.toSec)}${cutsStart ? ` and start it at ${clockAt(pair.fromSec)}` : ""}`,
            note: `The clip then has ${(pair.toSec - pair.fromSec).toFixed(1)} s${lost > 0 ? `, but ${gone}` : ""}.${guessed ? " The word times are estimated, so check that no word is cut." : ""}`,
            fromSec: pair.toSec,
            toSec: Math.max(end, pair.toSec + 0.1),
            values: { end: idOf(pair) },
            options: {
                end: all.slice(0, MOST_CHOICES).map((item) => ({ id: idOf(item), title: `At ${idOf(item)} s` })),
            },
        };
    }
}

export const perfectLoop = new PerfectLoop();
