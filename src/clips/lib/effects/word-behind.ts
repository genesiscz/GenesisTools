import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, defineFact, type Moment, rule, type Scene } from "../conditions";
import type { FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { clamp, layoutAt, onCanvas } from "../layout";
import { steadyMatte } from "../matte";
import { defineParams, type ValuesOf } from "../params";
import { type TextOp, textBox } from "../place-text";
import type { ClipContext } from "../proposals";
import { nameMatcher } from "../viewer-names";
import { sec } from "./make";

const LETTERS = { min: 4, max: 13 };
/** A loudness fact is the middle of a quarter second. */
const HALF_WINDOW = 0.125;
const SHOWN_SEC = { min: 0.8, max: 1.5, after: 0.5, before: 0.06 };
/** The widths that the word may fill, widest first. */
const WIDTHS = [0.94, 0.86, 0.78, 0.7];
/**
 * The head may hide this much of the letters' height, from below. A word is read by its upper half, and a letter that
 * is gone is gone for the reader too, so the head never stands in front of whole letters.
 */
const MAX_HIDDEN = 0.45;
/** Less than this behind the person, and it is only a text above him. */
const MIN_HIDDEN = 0.12;
const SIZE_AT = 0.1;
const SIZE = { min: 0.12, max: 0.4 };
const TOP = 0.05;
/** Capital letters fill this part of their line, from its top. */
const CAPITALS = { top: 0.2, bottom: 0.79 };
/** The editor keeps the text with its margin inside the picture: 0.38 of the letter size above and below the line. */
const MARGIN = 0.76;

const PARAMS = defineParams([
    { id: "text", label: "The word", kind: "text", maxChars: 24, default: null, main: true },
    {
        id: "size",
        label: "Size",
        kind: "number",
        min: 0.08,
        max: 0.4,
        step: 0.005,
        unit: "percent",
        default: null,
        main: true,
        part: "size",
    },
    { id: "place", label: "Place", kind: "place", default: null, main: true },
    { id: "capitals", label: "In capital letters", kind: "switch", default: true },
    { id: "when", label: "When it shows", kind: "span", minSec: 0.5, maxSec: 6, default: null },
]);

/**
 * As large and as low behind the head as it can still be read, so that the head stands in the word and not under it.
 * `tops` are the upper ends of the head while the word shows, 0..1 of the canvas from its top.
 */
export function placeBehind(
    word: string,
    tops: readonly number[],
    canvas: ClipContext["canvas"]
): Pick<TextOp, "size" | "y"> | null {
    const highest = Math.min(...tops);
    const usual = [...tops].sort((a, b) => a - b)[Math.floor(tops.length / 2)];
    const shape = { text: word, style: "plain", block: { width: 0.95 } } as const;
    const measured = textBox({ ...shape, size: SIZE_AT }, { x: 0.5, y: 0.5 }, canvas).width;

    for (const width of WIDTHS) {
        const size = clamp((SIZE_AT * width) / measured, SIZE.min, SIZE.max);
        const margin = (MARGIN * size * Math.min(canvas.width, canvas.height)) / canvas.height;

        const line = textBox({ ...shape, size }, { x: 0.5, y: 0.5 }, canvas).height;
        const letters = line * (CAPITALS.bottom - CAPITALS.top);
        const above = line * (0.5 - CAPITALS.top);
        const y = highest - letters * (1 - MAX_HIDDEN) + above;
        const lowest = y - above + letters;

        if (y >= (line + margin) / 2 && y - above >= TOP && lowest - usual >= letters * MIN_HIDDEN) {
            return { size: sec(size), y: sec(y) };
        }
    }

    return null;
}

interface Loud {
    word: FactOf<"word">;
    text: string;
    louder: number;
}

/** The mean over the word, because its loudest instant often belongs to the word beside it. */
function loudnessIn(facts: FactsFile): (word: FactOf<"word">) => number {
    const loudness = factsOf(facts, "loudness");
    return ({ fromSec, toSec }) => {
        const heard = loudness.filter(
            (fact) => fact.atSec >= fromSec - HALF_WINDOW && fact.atSec <= toSec + HALF_WINDOW
        );
        return heard.reduce((sum, fact) => sum + fact.z, 0) / Math.max(1, heard.length);
    };
}

function loudWords({ facts, context }: Scene, louderBy: number): Loud[] {
    const zOf = loudnessIn(facts);
    const names = nameMatcher(context.viewers);
    const words = factsOf(facts, "word").map((word) => ({ word, z: zOf(word) }));
    const usual = words.map(({ z }) => z).sort((a, b) => a - b)[Math.floor(words.length / 2)] ?? 0;
    return words
        .map(({ word, z }) => ({ word, text: word.text.replace(/[^\p{L}\p{N}]/gu, ""), louder: z - usual }))
        .filter(
            ({ text, louder }) =>
                louder >= louderBy && text.length >= LETTERS.min && text.length <= LETTERS.max && !names.isName(text)
        );
}

/** The two seconds around a word in which the cut-out of the person has to hold still. */
function shownFor({ word }: Pick<Loud, "word">, { facts, context }: Scene) {
    const span = layoutAt(context.layout, word.fromSec);
    const fromSec = Math.max(word.fromSec - SHOWN_SEC.before, span?.fromSec ?? 0);
    const length = clamp(word.toSec - fromSec + SHOWN_SEC.after, SHOWN_SEC.min, SHOWN_SEC.max);
    return { fromSec, toSec: Math.min(fromSec + length, span?.toSec ?? facts.durationSec, facts.durationSec) };
}

const loudest = defineFact<Loud>({
    id: "loud-word",
    phrase: "he says one word much louder than the others",
    none: "no single word is said much louder than the others",
    numbers: [
        {
            param: {
                id: "louder",
                label: "How much louder than his other words",
                kind: "number",
                min: 0.3,
                max: 4,
                step: 0.1,
                unit: "times",
                default: null,
            },
            // In steps of the loudness facts: 1 is one usual spread of his voice.
            value: { careful: 1.4, normal: 0.8, wild: 0.6 },
            loosest: "least",
        },
    ],
    find: (scene, read) =>
        loudWords(scene, read("louder")).map((loud) => ({
            ...shownFor(loud, scene),
            peakSec: loud.word.fromSec,
            score: clamp(0.3 + 0.15 * loud.louder, 0, 1),
            sure: loud.word.estimated ? 0.6 : 0.9,
            say: `"${loud.text}" is said louder than the other words`,
            data: loud,
        })),
});

export class WordBehind extends ClipEffect<typeof PARAMS> {
    readonly id = "word-behind";
    readonly title = "The word behind the head";
    readonly about =
        `The loudest word stands huge behind the person for about a second. It needs the cut-out: ${toolCommand("clips scan")} --matte.`;
    readonly group = "words";
    readonly size = "large";
    readonly worth = 0.85;
    readonly needs = ["words", "cut-out"] as const;
    readonly limits = { perClip: { careful: 0, normal: 1, wild: 2 }, apartSec: 6, notWith: [] };
    readonly params = PARAMS;
    readonly when = all(
        loudest,
        rule("the cut-out of the person holds still there", ({ fromSec, toSec }, { facts }) =>
            steadyMatte(facts, fromSec, toSec) ? null : "the cut-out of the person flickers there"
        )
    );

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const loud = loudest.of(moment);
        const word = own.text ?? loud?.text;

        if (!word) {
            return refuse("no word is said louder there, so write one yourself");
        }

        const usual = loud ? shownFor(loud, scene) : { fromSec: moment.fromSec, toSec: moment.fromSec + SHOWN_SEC.max };
        const during = own.when ?? usual;
        const steady = steadyMatte(facts, during.fromSec, during.toSec);
        const tops = steady?.tops.filter((top) => top.atSec > during.fromSec - 0.2 && top.atSec < during.toSec) ?? [];

        if (!steady || tops.length === 0) {
            return refuse("the cut-out of the person does not hold still there");
        }

        if (!own.when && during.toSec - during.fromSec < SHOWN_SEC.min) {
            return refuse("the scene changes before anybody could read it");
        }

        const span = layoutAt(context.layout, during.fromSec);
        const text = own.capitals ? word.toLocaleUpperCase(context.language ?? "cs") : word;
        const onTop = tops.map(({ y }) => onCanvas({ ...context, box: { x: 0.5, y, width: 0, height: 0 }, span }).y);
        const found = placeBehind(text, onTop, context.canvas);
        const isMoved = own.place !== null || own.size !== null || own.text !== null;

        if (!found && !isMoved) {
            return refuse("the head stands so high that the word would be hidden or cut");
        }

        const size = sec(own.size ?? found?.size ?? 0.2);
        const place = { x: sec(own.place?.x ?? 0.5), y: sec(own.place?.y ?? found?.y ?? Math.min(...onTop)) };
        return {
            ops: [
                {
                    op: "text",
                    from: sec(during.fromSec),
                    to: sec(during.toSec),
                    text,
                    ...place,
                    size,
                    style: "plain",
                    animate: { kind: "fade", ms: 100 },
                    block: { width: 0.95, align: "center" },
                    behind: "person",
                },
            ],
            does: `Put "${text}" large behind the head at ${clockAt(during.fromSec)}`,
            note: loud?.word.estimated ? "The time of the word is estimated, so check it with the voice." : undefined,
            quality: 0.85 + 0.15 * steady.score,
            ...during,
            values: { text: word, size, place, when: during },
        };
    }
}

export const wordBehind = new WordBehind();
