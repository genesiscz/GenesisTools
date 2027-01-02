import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { screamsIn } from "../audience/screams";
import { takePath } from "../audience/voice-takes";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import { defineParams, type ValuesOf } from "../params";
import { sec } from "./make";
import { MOVIE_SOUND } from "./music-out";

/** Shorter than this a piece between two hidden words is only a click. */
const LEAST_SEC = 0.12;

const PARAMS = defineParams([
    {
        id: "loud",
        label: "How much of it stays",
        kind: "number",
        min: 0,
        max: 1,
        step: 0.05,
        unit: "percent",
        default: 0.3,
        main: true,
    },
]);

const screams = defineFact<{ fromSec: number; toSec: number }>({
    id: "screams",
    phrase: "somebody screams",
    none: "nobody screams",
    find: ({ facts }) =>
        screamsIn(facts).map((item) => ({
            ...item,
            ...{ peakSec: item.fromSec, score: 0.5, sure: 0.8, say: "it is loud for a child", data: item },
        })),
});

/** A scream that a child may hear: the same second of the voice, dull and quiet. */
export class SofterScream extends ClipEffect<typeof PARAMS> {
    readonly id = "softer-scream";
    readonly title = "Softer scream";
    readonly about = "A scream becomes dull and quiet, and everybody still hears that it is one.";
    readonly group = "sound";
    readonly needsItsMoment = true;
    readonly hasOwnList = true;
    readonly worth = 0.5;
    readonly sameSec = 0.3;
    readonly limits = { perClip: 1000, apartSec: 0, notWith: [], overlap: true };
    readonly params = PARAMS;
    readonly when = screams;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const span = screams.of(moment);

        if (!span) {
            return refuse("nobody screams there");
        }

        // A hidden word inside the scream stays hidden: the quiet voice goes on after it.
        const inside = (context.hidden ?? [])
            .filter((part) => part.fromSec < span.toSec && part.toSec > span.fromSec)
            .sort((a, b) => a.fromSec - b.fromSec);
        const edges = [span.fromSec, ...inside.flatMap((part) => [part.fromSec, part.toSec]), span.toSec];
        const pieces = Array.from({ length: edges.length / 2 }, (_, index) => ({
            fromSec: edges[2 * index],
            toSec: edges[2 * index + 1],
        })).filter((piece) => piece.toSec - piece.fromSec >= LEAST_SEC);

        if (pieces.length === 0) {
            return refuse("every part of it is hidden already");
        }

        return {
            ops: pieces.flatMap((piece): EditOp[] => [
                { op: "audioMute", id: MOVIE_SOUND, from: sec(piece.fromSec), to: sec(piece.toSec) },
                {
                    ...{ op: "voiceover", at: sec(piece.fromSec), volume: own.loud, label: "Softer scream" },
                    file: takePath({ kind: "softer", movie: facts.movie, span: piece }),
                },
            ]),
            does: "",
            reason: `Makes the scream at ${clockAt(span.fromSec)} softer.`,
            ...span,
        };
    }
}

export const softerScream = new SofterScream();
