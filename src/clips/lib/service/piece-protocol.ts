import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { shape as format } from "./shape";

/** The pieces of a clip: a cut inside it, a part that goes out, and the way back. */

const clipId = z.string().min(1);
const sec = z.number().nonnegative();

export const pieceSchema = z.object({
    ...{ id: z.string(), fromSec: z.number(), toSec: z.number() },
    plays: z.int().positive().optional(),
});

export const ownCutSchema = z.object({ fromSec: z.number(), toSec: z.number(), say: z.string() });

export const pieceMethods = <S extends z.ZodRawShape>(detail: z.ZodObject<S>) => {
    const changed = detail.extend({ warnings: z.array(z.string()) });
    return [
        defineMethod({
            name: "piece.split",
            params: z.object({ clipId, format, atSec: sec }).strict(),
            result: changed,
            doc: "Cuts the clip in two at a second. Everything still plays; each piece can be taken out or moved at the cut.",
            effect: "reversible",
        }),
        defineMethod({
            name: "piece.cut",
            params: z
                .object({
                    clipId,
                    format,
                    fromSec: sec,
                    toSec: sec,
                    /** More parts of the same step: every pause, every "ehm". */
                    also: z
                        .array(z.object({ fromSec: sec, toSec: sec }))
                        .max(500)
                        .optional(),
                })
                .strict(),
            result: changed,
            doc: "Takes a part out of the middle, as cut() of an agent does, with `also` several parts as one step. The seconds of everything else stay the same.",
            effect: "reversible",
        }),
        defineMethod({
            name: "piece.edge",
            params: z
                .object({ clipId, format, piece: z.string().min(1), fromSec: sec.optional(), toSec: sec.optional() })
                .strict(),
            result: changed,
            doc: "Moves an end of a piece at a cut, at most to the next piece: outwards what was taken out comes back, inwards more goes.",
            effect: "reversible",
        }),
        defineMethod({
            name: "piece.join",
            params: z.object({ clipId, format, atSec: sec }).strict(),
            result: changed,
            doc: "Closes the cut at a second: what was taken out there plays again.",
            effect: "reversible",
        }),
        defineMethod({
            name: "piece.back",
            params: z.object({ clipId, format, fromSec: sec, toSec: sec }).strict(),
            result: changed,
            doc: "Undoes one of trim.ownCuts, also at an end of the clip. What an effect took out beside it stays out.",
            effect: "reversible",
        }),
    ] as const;
};
