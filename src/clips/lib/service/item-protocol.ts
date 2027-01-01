import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { keyEaseSchema } from "@genesiscz/utils/recording-editor/keys";
import { z } from "zod";
import { ADDED_KINDS } from "../item-kinds";
import { shape as format } from "./shape";

/** Every element of a clip's edit, one at a time: list it, change it, take it out, and take an effect apart. */

const clipId = z.string().min(1);
const id = z.string().min(1);

export const editItemSchema = z.object({
    id: z.string(),
    kind: z.enum([
        "text",
        "zoom",
        "layer",
        "shape",
        "redaction",
        "voiceover",
        "music",
        "mute",
        "caption",
        "piece",
        "transition",
    ]),
    title: z.string(),
    fromSec: z.number(),
    toSec: z.number(),
    box: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).nullable(),
    /** The box of this zoom counts in the finished picture. */
    space: z.literal("canvas").optional(),
    by: z.discriminatedUnion("who", [
        z.object({ who: z.literal("you"), from: z.string().optional() }),
        z.object({ who: z.literal("effect"), proposal: z.string() }),
        z.object({ who: z.literal("plan") }),
    ]),
    depth: z.number(),
    look: z.string().optional(),
    /** How a text, a layer or a zoom moves; the box is the one at the first key. `size` is its size, width or strength. */
    keys: z
        .array(
            z.object({
                at: z.number(),
                x: z.number(),
                y: z.number(),
                size: z.number(),
                opacity: z.number(),
                turn: z.number(),
                ease: keyEaseSchema,
            })
        )
        .optional(),
    /** Degrees, clockwise, of an element without keys. */
    turn: z.number().optional(),
});

/** Who gets a copied look: all of its kind in the clip, some elements, or the same kind in other clips. */
const lookTargets = z.union([
    z.literal("same-kind"),
    z.array(id).min(1),
    z.object({ clips: z.array(clipId).min(1) }).strict(),
]);
export type LookTargets = z.infer<typeof lookTargets>;

export const itemMethods = <S extends z.ZodRawShape>(detail: z.ZodObject<S>) => {
    const changed = detail.extend({
        warnings: z.array(z.string()),
        items: z.array(editItemSchema),
        /** The element that is new since the change, for a window that chooses it. */
        made: z.string().nullable(),
    });
    return [
        defineMethod({
            name: "item.list",
            params: z.object({ clipId, format }).strict(),
            result: z.object({ items: z.array(editItemSchema) }),
            doc: "Every element of the clip's edit, with when and where it stands and who made it.",
            effect: "read",
        }),
        defineMethod({
            name: "item.get",
            params: z.object({ clipId, format, id }).strict(),
            result: z.object({
                item: editItemSchema,
                values: z.record(z.string(), z.unknown()),
                look: z.record(z.string(), z.unknown()).nullable(),
            }),
            doc: "One element with the values it has now, under the names that item.set takes, and the look that a text is drawn in.",
            effect: "read",
        }),
        defineMethod({
            name: "item.add",
            params: z
                .object({
                    clipId,
                    format,
                    kind: z.enum(ADDED_KINDS),
                    atSec: z.number().nonnegative(),
                    toSec: z.number().positive().optional(),
                    values: z.record(z.string(), z.unknown()).default({}),
                })
                .strict(),
            result: changed,
            doc: "Adds an element by hand at a second of the clip: a text or a note (a text with a note look), a zoom, a blurred part, a mark, a picture or video (values.file), or a sound (values.file). A text without a height (values.y) stands where no other text is in its time. It is yours, and one undo takes it back.",
            effect: "reversible",
        }),
        defineMethod({
            name: "item.duplicate",
            params: z.object({ clipId, format, id }).strict(),
            result: changed,
            doc: "A copy of a text, a zoom, a hidden part or a mark right after it.",
            effect: "reversible",
        }),
        defineMethod({
            name: "item.takers",
            params: z.object({ clipId, format, from: id }).strict(),
            result: z.object({
                /** What the element is for a person: hook, note, text, mark and so on. */
                word: z.string(),
                /** Every other clip with how many elements of this kind it has, so 0 says it cannot take the look. */
                clips: z.array(z.object({ clipId, count: z.number().int() })),
            }),
            doc: "Which other clips could take the look of one element: for each, how many elements of its kind it has (a note goes to notes, the hook to hooks), in the shape that `format` names. Read from the files, nothing is written.",
            effect: "read",
        }),
        defineMethod({
            name: "item.copyLook",
            params: z.object({ clipId, format, from: id, to: lookTargets }).strict(),
            result: changed.extend({
                /** Of a copy to other clips: how many elements each one gave the look to, or why none. */
                copied: z.array(z.object({ clipId, count: z.number().int(), why: z.string().nullable() })).optional(),
            }),
            doc: 'Gives others the look of one element: how it is drawn, its size, and how it moves, its keys included. Never its words, its place or its time. `to` is "same-kind" (all of its kind in this clip), a list of element ids, or { clips } with clip ids: there every element of the same kind gets it (the look of a hook goes to hooks, of a note to notes), in the shape that `format` names, one undo step in each clip.',
            effect: "reversible",
        }),
        defineMethod({
            name: "item.set",
            params: z.object({ clipId, format, id, values: z.record(z.string(), z.unknown()) }).strict(),
            result: changed,
            doc: "Changes one element (values.look can be a whole look, which this text then has for itself) with the values of the editor's own operation for its kind (setText, setZoom, layer, setShape, setRedaction, voiceover, trim and clipSpeed for a piece, fixLine for a caption line, transition), from, to, at or by to move it in time, and key { at, … }, unkey { at? } or moveKey { at, to } for the keys of a text, a layer or a zoom, as one change that one undo takes back. An effect that made it counts as changed by you.",
            effect: "reversible",
        }),
        defineMethod({
            name: "item.remove",
            params: z.object({ clipId, format, id }).strict(),
            result: changed,
            doc: "Takes one element out of the edit, as one change that one undo takes back. An effect whose elements are all out is dropped.",
            effect: "reversible",
        }),
        defineMethod({
            name: "item.order",
            params: z
                .object({
                    clipId,
                    format,
                    id,
                    to: z.union([z.enum(["top", "bottom", "up", "down"]), z.number().int()]),
                })
                .strict(),
            result: changed,
            doc: "Puts a layer over or under the others. Only layers have an order of their own.",
            effect: "reversible",
        }),
        defineMethod({
            name: "proposal.apart",
            params: z.object({ clipId, format, id }).strict(),
            result: detail.extend({ warnings: z.array(z.string()) }),
            doc: "Takes an effect apart: its elements stay and are yours. The director never moves, tunes or removes them again. One undo puts it back together.",
            effect: "reversible",
        }),
    ] as const;
};
