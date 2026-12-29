import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { paramValuesSchema } from "../params";
import { LAYOUT_IDS, partBoxesSchema } from "../scenes/layouts";
import { shownLayoutSchema, shownSceneSchema } from "../scenes/shown";
import { knownSceneSchema } from "../scenes/spans";
import { shape } from "./shape";

/** Where the camera, the game and the overlays stand over a clip, and how each stretch is laid out. */

const id = z.string().min(1);
const sec = z.number().nonnegative();
const format = shape;

export const layoutMethods = <S extends z.ZodRawShape, J extends z.ZodType>(detail: z.ZodObject<S>, job: J) => {
    const changed = detail.extend({
        warnings: z.array(z.string()),
        /** The scan that has to come first. The change goes in after it. */
        job: job.optional(),
    });
    return [
        defineMethod({
            name: "layout.spans",
            params: z.object({ clipId: id, format }).strict(),
            result: z.object({ spans: z.array(shownSceneSchema) }),
            doc: "The stretches of a clip in which the streamer's picture is arranged in one way: where the camera, the game and the overlays stand, how sure that is, what happened at its start, and the layout it has. `clip.get` carries the same list.",
            effect: "read",
        }),
        defineMethod({
            name: "layout.list",
            params: z.object({ clipId: id, format, span: id.optional(), atSec: sec.optional() }).strict(),
            result: z.object({ span: z.string(), layouts: z.array(shownLayoutSchema) }),
            doc: "Every layout, worked out for one stretch of this clip (by its id, or the one at a second): the parts as boxes in the source and in the finished picture, from the bottom to the top, what is blocked and why, and what a careful editor would warn about. A window can draw all of them from one source frame.",
            effect: "read",
        }),
        defineMethod({
            name: "layout.set",
            params: z
                .object({
                    clipId: id,
                    format,
                    /** The id of a stretch, or "all". */
                    span: id,
                    layout: z.enum(LAYOUT_IDS).nullable().optional(),
                    /** Parts that are left out stay; null: the part is not in the picture here. */
                    boxes: partBoxesSchema.optional(),
                    /** The controls of the layout; null takes one back. */
                    values: paramValuesSchema.optional(),
                    /** Moves the border to the stretch before or after. */
                    fromSec: sec.optional(),
                    toSec: sec.optional(),
                    /** Every clip of this streamer that shows this scene starts with the same. */
                    remember: z.literal(true).optional(),
                    replace: z.literal(true).optional(),
                })
                .strict(),
            result: changed,
            doc: "Changes the boxes, the layout, its controls or the borders of one stretch or of all, as one change that one undo takes back. What stands on the layout (captions, zooms) follows. A layout that was changed in the editor is refused (changedInEditor) without replace. An undo does not forget a remembered scene.",
            effect: "reversible",
        }),
        defineMethod({
            name: "layout.border",
            params: z
                .object({ clipId: id, format, atSec: sec, there: z.boolean(), replace: z.literal(true).optional() })
                .strict(),
            result: changed,
            doc: "Adds a change of the scene that was missed at a second, or takes the one next to it away (there: false), as one change.",
            effect: "reversible",
        }),
        defineMethod({
            name: "layout.reset",
            params: z.object({ clipId: id, format, span: id }).strict(),
            result: changed,
            doc: "Forgets everything that a person chose about one stretch, or about all with the borders, also what he changed in the editor.",
            effect: "reversible",
        }),
        defineMethod({
            name: "layout.snap",
            params: z.object({ clipId: id, span: id, box: partBoxesSchema.valueType.unwrap() }).strict(),
            result: z.object({ box: partBoxesSchema.valueType.unwrap(), found: z.boolean() }),
            doc: "Moves each side of a box that a hand drew to the nearest clear edge of the picture. `found` is false when no window stands there; then the box comes back as it was. Nothing changes.",
            effect: "read",
        }),
        defineMethod({
            name: "layout.scenes",
            params: z.object({ streamer: id, forget: id.optional() }).strict(),
            result: z.object({ scenes: z.array(knownSceneSchema) }),
            doc: "The scenes that are remembered for a streamer. `forget` takes one out first.",
            effect: "reversible",
        }),
    ] as const;
};
