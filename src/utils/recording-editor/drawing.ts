import { z } from "zod";

/**
 * A drawing over a movie: curves, gauges, outlines and texts, each with its own values over time. The window, a still and
 * the film paint the same file with the same code. Times are those of the source movie, as in every layer. A place is a
 * share of the canvas, or of the movie's picture when the layer stands on it, from the top left.
 */
const us = z.number().int().nonnegative();
const share = z.number().min(0).max(1);
/** A point that was followed may leave the picture for a moment. */
const place = z.number().min(-1).max(2);
const real = z.number().finite();
const boxSchema = z
    .tuple([share, share, z.number().positive().max(1), z.number().positive().max(1)])
    .refine(([x, y, width, height]) => x + width <= 1.001 && y + height <= 1.001, "the box leaves the canvas");
const colorSchema = z.string().regex(/^#[0-9a-f]{6}([0-9a-f]{2})?$/iu, "a color is #rrggbb or #rrggbbaa");
const pointSchema = z.tuple([place, place]);

const spanFields = { fromUs: us, toUs: us };
const inOrder = ({ fromUs, toUs }: { fromUs: number; toUs: number }) => fromUs < toUs;
const saidSchema = z
    .object({ ...spanFields, text: z.string() })
    .strict()
    .refine(inOrder, "a text ends before it starts");
const rangeSchema = z.object(spanFields).strict().refine(inOrder, "a range ends before it starts");

const look = {
    color: colorSchema,
    /** A share of the height of the canvas. */ line: z.number().positive().max(0.05).optional(),
};
/** One value for each time; null where nobody could read one, and nothing is drawn there. */
const measured = { atUs: z.array(us).min(1), values: z.array(real.nullable()).min(1), low: real, high: real };

const curveSchema = z
    .object({
        kind: z.literal("curve"),
        /** "bars" stands on the middle line, as a sound does. */
        as: z.enum(["line", "bars"]),
        ...measured,
        /** What the width of the box shows. */
        shows: rangeSchema,
        usual: real.optional(),
        box: boxSchema,
        ...look,
    })
    .strict();

const gaugeSchema = z
    .object({
        kind: z.literal("gauge"),
        as: z.enum(["arc", "bar"]),
        ...measured,
        usual: real.optional(),
        box: boxSchema,
        ...look,
    })
    .strict();

const outlineSchema = z
    .object({
        kind: z.literal("outline"),
        /** "corners" draws only the four corners of the box around the points. */
        as: z.enum(["line", "closed", "points", "corners"]),
        atUs: z.array(us).min(1),
        points: z.array(z.array(pointSchema).min(1).nullable()).min(1),
        /** Stands beside the outline with a thin line to it. */
        label: z.array(saidSchema).optional(),
        ...look,
    })
    .strict();

const eventsSchema = z
    .object({
        kind: z.literal("events"),
        spans: z.array(
            z
                .object({ ...spanFields, label: z.string() })
                .strict()
                .refine(inOrder, "an event ends before it starts")
        ),
        shows: rangeSchema,
        box: boxSchema,
        ...look,
    })
    .strict();

const textSchema = z
    .object({
        kind: z.literal("text"),
        spans: z.array(saidSchema).min(1),
        /** Height of the letters, a share of the height of the canvas. */
        size: z.number().min(0.008).max(0.3),
        weight: z.enum(["regular", "semibold", "bold"]).default("regular"),
        /** Digits of one width, for a number that changes while it is read. */
        digits: z.boolean().default(false),
        align: z.enum(["left", "center", "right"]).default("left"),
        box: boxSchema,
        ...look,
    })
    .strict();

const panelSchema = z
    .object({
        kind: z.literal("panel"),
        box: boxSchema,
        /** A share of its shorter side. */
        corner: z.number().min(0).max(0.5).default(0),
        /** The color of a thin edge at its left. */
        edge: colorSchema.optional(),
        ...look,
    })
    .strict();

/** Runs over the clip that plays, so it moves while the picture of a close-up stands still. */
const countdownSchema = z.object({ kind: z.literal("countdown"), text: z.string(), box: boxSchema, ...look }).strict();

export const markSchema = z
    .discriminatedUnion("kind", [
        curveSchema,
        gaugeSchema,
        outlineSchema,
        eventsSchema,
        textSchema,
        panelSchema,
        countdownSchema,
    ])
    .superRefine((mark, context) => {
        if (!("atUs" in mark)) {
            return;
        }

        const count = mark.kind === "outline" ? mark.points.length : mark.values.length;

        if (count !== mark.atUs.length) {
            context.addIssue({ code: "custom", message: `${mark.atUs.length} times and ${count} values` });
        }

        if (mark.atUs.some((at, i) => i > 0 && at <= mark.atUs[i - 1])) {
            context.addIssue({ code: "custom", message: "the times do not rise" });
        }

        if (mark.kind !== "outline" && mark.low >= mark.high) {
            context.addIssue({ code: "custom", message: "the low end is not under the high end" });
        }
    });

export const drawingSchema = z.object({ version: z.literal(1), marks: z.array(markSchema) }).strict();

export type Mark = z.output<typeof markSchema>;
export type Drawing = z.output<typeof drawingSchema>;
/** As somebody writes it, without the fields that have a default. */
export type DrawingDraft = z.input<typeof drawingSchema>;
