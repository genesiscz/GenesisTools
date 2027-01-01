import { existsSync } from "node:fs";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { UPRIGHT_ONLY } from "../clip-format";
import { type Condition, defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import { type Box, type FactsFile, factsOf, readFacts } from "../facts";
import { readJsonFile, writeJsonFile } from "../json-file";
import { defineParams, type ValuesOf } from "../params";
import { textRoom } from "../place-text";
import { type Band, bandsOps, ownFace } from "./call-faces";
import { sec } from "./make";
import { portraitFrame } from "./portrait";
import { COLOR, LOOK, spanOf } from "./text-parts";
import { label } from "./words-of";

/** What the person chose with `tools clips before`: which clip was the earlier try. */
export const beforeSchema = z.object({
    version: z.literal(1),
    earlierMovie: z.string(),
    /** The second of the earlier clip, and of this one, where the two halves start. */
    earlierFromSec: z.number().nonnegative(),
    fromSec: z.number().nonnegative(),
    seconds: z.number().positive(),
    /** How long before this moment the earlier one happened, when both come from one recording. */
    apartSec: z.number().nonnegative().nullable(),
    source: z.object({ width: z.number().positive(), height: z.number().positive() }),
});
export type Before = z.infer<typeof beforeSchema>;

export const beforePathFor = (movie: string) => `${movie}.before.json`;
export const readBefore = (movie: string) => readJsonFile(beforePathFor(movie), beforeSchema);
export const saveBefore = (movie: string, before: Before) => writeJsonFile(beforePathFor(movie), beforeSchema, before);

/** How far the words stand from the line between the halves. */
const BESIDE = 0.065;
/** How far they go into their half when another text, such as the hook, stands at the line. */
const STEP = 0.03;
const STEPS = 8;

/** The person of the earlier clip: their webcam window, else the largest head seen in the part that is shown. */
function personIn(facts: FactsFile, fromSec: number, toSec: number): Pair["face"] {
    const webcam = factsOf(facts, "webcam-box").sort((a, b) => b.score - a.score)[0];

    if (webcam) {
        return { box: webcam.box, isWindow: true };
    }

    const heads = factsOf(facts, "head").filter((fact) => fact.atSec >= fromSec && fact.atSec <= toSec);
    const [largest] = heads.sort((a, b) => b.box.height - a.box.height);
    return largest ? { box: largest.box, isWindow: false } : null;
}

export function apartText(seconds: number): string {
    // Rounded first, so that the minutes never read 60.
    const total = Math.round(seconds / 60);
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    return hours > 0 ? `${hours} h ${minutes} min` : `${Math.max(1, minutes)} min`;
}

/** The two tries that a person paired, and where the person stands in the earlier one. */
interface Pair {
    before: Before;
    /** The person of the earlier clip around its start, so that the half shows the person and not the whole stream. */
    face: { box: Box; isWindow: boolean } | null;
    /** How long the earlier recording is. Absent: nobody measured it. */
    earlierSec?: number;
}

function readPair(movie: string): Pair | null {
    const before = readBefore(movie);

    if (!before || !existsSync(before.earlierMovie)) {
        return null;
    }

    const earlier = readFacts(before.earlierMovie);
    const face = earlier ? personIn(earlier, before.earlierFromSec, before.earlierFromSec + before.seconds) : null;
    return { before, face, ...(earlier ? { earlierSec: earlier.durationSec } : {}) };
}

const PARAMS = defineParams([
    { id: "above", label: "Words over the first try", kind: "text", maxChars: 60, default: null, main: true },
    { id: "below", label: "Words over this try", kind: "text", maxChars: 60, default: null, main: true },
    {
        id: "share",
        label: "Height of the first try",
        kind: "number",
        min: 0.3,
        max: 0.7,
        step: 0.01,
        unit: "percent",
        default: 0.5,
        main: true,
    },
    { id: "swap", label: "Swap top and bottom", kind: "switch", default: false },
    {
        id: "closer",
        label: "How close the first try is",
        kind: "number",
        min: 1,
        max: 3,
        step: 0.05,
        unit: "times",
        default: 1,
    },
    {
        id: "size",
        label: "Size of the words",
        kind: "number",
        min: 0.03,
        max: 0.12,
        step: 0.002,
        unit: "percent",
        default: 0.06,
        part: "size",
    },
    LOOK,
    COLOR,
    { id: "when", label: "When it shows", kind: "span", minSec: 1, maxSec: 60, default: null },
]);

export class BeforeAfter extends ClipEffect<typeof PARAMS> {
    readonly id = "before-after";
    readonly title = "Before and after";
    readonly about =
        `The first try above and this one below, after you pair the two with \`${toolCommand("clips before")}\`.`;
    readonly group = "picture";
    readonly size = "star";
    // A person paired the two, so nothing that the director found goes before it, and no calm start is asked for.
    readonly worth = 1;
    readonly formats = UPRIGHT_ONLY;
    readonly stands = "start";
    readonly params = PARAMS;
    readonly when: Condition;
    private readonly paired: FactCondition<Pair>;

    constructor(read: (movie: string) => Pair | null = readPair) {
        super();
        this.paired = defineFact<Pair>({
            id: "paired-tries",
            phrase: "you paired this clip with an earlier try",
            none: "this clip is not paired with an earlier try yet",
            find({ facts }) {
                const pair = read(facts.movie);
                return pair
                    ? [
                          {
                              fromSec: pair.before.fromSec,
                              toSec: Math.min(facts.durationSec, pair.before.fromSec + pair.before.seconds),
                              peakSec: pair.before.fromSec,
                              score: 1,
                              sure: 1,
                              say: "you paired them",
                              data: pair,
                          },
                      ]
                    : [];
            },
        });
        this.when = this.paired;
    }

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const pair = this.paired.of(moment);

        if (!pair) {
            return refuse("this clip is not paired with an earlier try yet");
        }

        const { before, face, earlierSec } = pair;
        const { language } = context;
        const asked = spanOf(own.when, moment);
        // The other half plays as long as this one, so it may not ask for more than the earlier recording has.
        const offsetSec = before.earlierFromSec - before.fromSec;
        const during = {
            fromSec: Math.max(asked.fromSec, -offsetSec),
            toSec: Math.min(asked.toSec, earlierSec === undefined ? asked.toSec : earlierSec - offsetSec),
        };

        if (during.toSec - during.fromSec < 0.5) {
            return refuse("the earlier clip does not last that long");
        }

        const apart = before.apartSec ? `\n${label(language, "earlier", { n: apartText(before.apartSec) })}` : "";
        const above = own.above ?? `${label(language, "before")}${apart}`;
        const below = own.below ?? label(language, "after");
        const room = textRoom({ facts, context });
        // Both words stand beside the line between the halves: there no app lays a button and no face stands.
        const line = own.swap ? 1 - own.share : own.share;
        const words = (text: string, side: 1 | -1): EditOp => {
            const shape = { text, size: own.size, look: own.look };
            const places = Array.from({ length: STEPS }, (_, step) => ({
                x: 0.5,
                y: sec(line + side * (BESIDE + step * STEP)),
            }));
            const place = room.offTexts(shape, places, during) ?? places[0];
            return {
                op: "text",
                from: sec(during.fromSec),
                to: sec(during.toSec),
                ...shape,
                ...place,
                ...(own.color ? { color: own.color } : {}),
            };
        };
        const firstSide = own.swap ? 1 : -1;
        const earlier = {
            other: { movie: before.earlierMovie, streamer: null, durationSec: earlierSec ?? 1e9, ...before.source },
            offsetSec,
            by: "clock" as const,
            score: 0,
            turns: [],
        };
        const mine = ownFace(facts, context, during.fromSec, during.toSec);
        const bands: Band[] = [
            {
                name: "Before",
                share: own.share,
                face: face?.box ?? null,
                window: face?.isWindow ?? false,
                closer: own.closer,
                other: { pair: earlier, fromSec: before.fromSec },
            },
            {
                name: "After",
                share: 1 - own.share,
                face: mine.box,
                window: mine.isWindow,
            },
        ];
        return {
            ops: [
                // The two halves are cut for an upright picture.
                portraitFrame(),
                ...bandsOps({ context, ...during, bands: own.swap ? bands.reverse() : bands }),
                ...(above ? [words(above, firstSide)] : []),
                ...(below ? [words(below, own.swap ? -1 : 1)] : []),
            ],
            does: "",
            reason: `The earlier try plays ${own.swap ? "below" : "above"} this one for ${(during.toSec - during.fromSec).toFixed(1)} s, as you paired them.`,
            fromSec: during.fromSec,
            toSec: during.toSec,
            values: { above, below, when: { fromSec: during.fromSec, toSec: during.toSec } },
        };
    }
}

export const beforeAfter = new BeforeAfter();
