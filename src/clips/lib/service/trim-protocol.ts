import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { ownCutSchema, pieceSchema } from "./piece-protocol";
import { shape } from "./shape";

/** The ends of a clip: what plays, how much more there is, and the clean places for a cut. */

const id = z.string().min(1);

export const shownTrimSchema = z.object({
    /** What plays, in seconds of the clip's movie. */
    fromSec: z.number(),
    toSec: z.number(),
    /** How much more the recording has before the movie begins and after it ends. */
    beforeSec: z.number().nonnegative(),
    afterSec: z.number().nonnegative(),
    /** What a person reads when the bracket stops there. */
    whyBefore: z.string(),
    whyAfter: z.string(),
    /** Seconds between two sentences or in a pause, where a cut sounds clean. */
    edges: z.object({ starts: z.array(z.number()), ends: z.array(z.number()) }),
    /** What plays, piece by piece, in the seconds of the movie. More than one: somebody cut inside the clip. */
    pieces: z.array(pieceSchema),
    /** What does not play and belongs to no effect, so it is a cut of the person. "piece.back" undoes one. */
    ownCuts: z.array(ownCutSchema).default([]),
    /** What an accepted effect took out, with the id of its proposal. */
    effectCuts: z.array(z.object({ id: z.string(), fromSec: z.number(), toSec: z.number() })).default([]),
});

export const trimMethods = <D extends z.ZodObject>(detail: D) =>
    [
        defineMethod({
            name: "clip.trim",
            params: z.object({ clipId: id, format: shape, fromSec: z.number(), toSec: z.number().positive() }).strict(),
            result: detail.extend({
                warnings: z.array(z.string()),
                /** Seconds that every time of the clip moved, because its movie begins earlier now. */
                shiftedSec: z.number(),
                /** More of the recording came in, and no scan has looked at it. */
                loaded: z.boolean(),
            }),
            doc: "Makes these seconds of the clip's movie its first and its last, as one change of the edit. Below 0 or past the end of the movie more of the recording is loaded first, which can take a minute.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.ahead",
            params: z.object({ clipId: id }).strict(),
            result: z.object({
                /** Waits until nothing else is to do; null when the seconds lie ready or there are none. */
                jobId: z.string().nullable(),
            }),
            doc: "Loads some seconds more of the recording on both sides of a clip that a person opened, once, so that a longer clip is there at once.",
            effect: "reversible",
        }),
    ] as const;
