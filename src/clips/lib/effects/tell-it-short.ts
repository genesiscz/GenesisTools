import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { type FactsFile, factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import type { Told } from "../reader/reader-check";
import { sec } from "./make";

const PARAMS = defineParams([
    {
        id: "room",
        label: "Seconds left around each part",
        help: "More lets each part breathe, less makes the story faster.",
        kind: "number",
        min: 0,
        max: 2,
        step: 0.1,
        unit: "seconds",
        default: 0.2,
        main: true,
    },
]);

type Part = Told["parts"][number];

/** A reader names whole seconds, and a word can begin so long before or end so long after them. */
const WORD_ROOM_SEC = 0.8;
/** Two parts this close are one: a cut for less than that is only a jump. */
const JOIN_SEC = 0.6;
/** Less than this is not worth a cut. */
const LEAST_GONE_SEC = 3;

const ROLES: Record<Part["role"], string> = {
    "set-up": "the set-up",
    act: "what happens",
    "pay-off": "the pay-off",
    "last-line": "the last line",
};

/** A part from its first whole word to its last one. */
function onWords(facts: FactsFile, part: Part): Part {
    const words = factsOf(facts, "word").filter(
        (word) => word.fromSec >= part.fromSec - WORD_ROOM_SEC && word.toSec <= part.toSec + WORD_ROOM_SEC
    );
    const [first, last] = [words[0], words.at(-1)];
    return first && last && last.toSec - first.fromSec >= 1
        ? { ...part, fromSec: first.fromSec, toSec: last.toSec }
        : part;
}

/** The seconds that stay, in their order, with a little room around each part. */
export function keptParts(
    facts: FactsFile,
    parts: readonly Part[],
    room: number,
    within: { fromSec: number; toSec: number }
) {
    const kept: Array<{ fromSec: number; toSec: number }> = [];

    for (const part of parts.map((item) => onWords(facts, item))) {
        const next = {
            fromSec: Math.max(within.fromSec, part.fromSec - room),
            toSec: Math.min(within.toSec, part.toSec + room),
        };
        const last = kept.at(-1);

        if (last && next.fromSec - last.toSec < JOIN_SEC) {
            last.toSec = Math.max(last.toSec, next.toSec);
        } else if (next.toSec > next.fromSec) {
            kept.push(next);
        }
    }

    return kept;
}

const story = defineFact<Part[]>({
    id: "told-parts",
    phrase: "a reader found the parts that are enough to tell the story",
    none: "nobody read this clip as a long story",
    find({ context }) {
        const parts = context.told?.parts ?? [];
        const [whole, ...more] = context.kept;

        // Somebody has cut it already.
        if (parts.length < 2 || !whole || more.length > 0) {
            return [];
        }

        return [
            {
                fromSec: parts[0].fromSec,
                toSec: parts[parts.length - 1].toSec,
                peakSec: context.told?.quoteSec ?? parts[0].fromSec,
                score: 1,
                sure: 0.7,
                say: `${parts.length} parts tell the story`,
                data: parts,
            },
        ];
    },
});

/** A good story of a stream takes two minutes, and a viewer gives it thirty seconds. */
export class TellItShort extends ClipEffect<typeof PARAMS> {
    readonly id = "tell-it-short";
    readonly title = "Tell it short";
    readonly about =
        "Cuts a long story to the parts that tell it: the set-up, what happens, the pay-off and the last line.";
    readonly group = "picture";
    readonly worth = 1;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["perfect-loop"] };
    readonly params = PARAMS;
    readonly when = story;

    build(moment: Moment, { room }: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const parts = story.of(moment) ?? [];
        const [whole] = context.kept;

        if (!whole) {
            return refuse("nothing of the clip is left");
        }

        const kept = keptParts(facts, parts, room, whole);
        const seconds = kept.reduce((sum, part) => sum + part.toSec - part.fromSec, 0);

        if (kept.length < 2 || whole.toSec - whole.fromSec - seconds < LEAST_GONE_SEC) {
            return refuse("its parts are nearly the whole clip");
        }

        const gaps = [
            { from: whole.fromSec, to: kept[0].fromSec },
            ...kept.map((part, index) => ({ from: part.toSec, to: kept[index + 1]?.fromSec ?? whole.toSec })),
        ].filter(({ from, to }) => to - from > 0.05);
        const told = parts.map(({ role, fromSec }) => `${ROLES[role]} at ${fromSec.toFixed(0)} s`).join(", ");
        return {
            ops: gaps.map(({ from, to }): EditOp => ({ op: "cut", from: sec(from), to: sec(to) })),
            does: `Tell it in ${seconds.toFixed(0)} of ${(whole.toSec - whole.fromSec).toFixed(0)} s`,
            note: `It keeps ${told}.`,
            fromSec: kept[0].fromSec,
            toSec: kept[kept.length - 1].toSec,
        };
    }
}

export const tellItShort = new TellItShort();
