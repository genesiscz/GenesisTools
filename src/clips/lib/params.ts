import { type TextLook, textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { z } from "zod";
import { type Box, boxSchema } from "./facts";

/**
 * What a person can change about an effect, as data: the window draws a control from it, the engine checks a value
 * against it, and the effect reads the value. A new kind of control is one entry in each table of this file.
 */

const HEX = /^#[0-9a-fA-F]{6}$/;
const share = z.number().min(0).max(1);

export const placeSchema = z.object({ x: share, y: share });
export const spanSchema = z
    .object({ fromSec: z.number().nonnegative(), toSec: z.number().positive() })
    .refine((span) => span.toSec > span.fromSec, "a span ends after it starts");
/** One written line of an effect that writes many. An empty text takes the line away. */
export const lineSchema = z.object({
    fromSec: z.number().nonnegative(),
    toSec: z.number().positive(),
    text: z.string(),
});
export const optionSchema = z.object({ id: z.string(), title: z.string() });

export type PlaceValue = z.infer<typeof placeSchema>;
export type SpanValue = z.infer<typeof spanSchema>;
export type LineValue = z.infer<typeof lineSchema>;
export type ParamOption = z.infer<typeof optionSchema>;

const base = {
    id: z.string().regex(/^[a-z0-9-]+$/),
    /** Plain words, as a person says it. */
    label: z.string(),
    help: z.string().optional(),
    /** One of the two or three that show first. */
    main: z.literal(true).optional(),
    /**
     * What a hand on the picture changes with it. "size": a corner of the text or the card. "seam": the line between
     * the face and the game, as the height of the face. "face" and "game": the part of the source that stands there.
     */
    part: z.enum(["size", "seam", "face", "game"]).optional(),
    /** The id of another control. This one does something only after that one was changed, so it can wait till then. */
    after: z.string().optional(),
    /** The versions of the idea that use it ("arrow"). Absent: all of them. */
    versions: z.array(z.string()).optional(),
};

/**
 * `default: null` means that the effect decides from the clip (a louder moment gets a closer zoom). The proposal's
 * `values` say what it decided.
 */
export const effectParamSchema = z.discriminatedUnion("kind", [
    z.object({
        ...base,
        kind: z.literal("number"),
        min: z.number(),
        max: z.number(),
        step: z.number().positive(),
        /** How it is shown: "percent" is a share from 0 to 1, "times" is 1.4×. */
        unit: z.enum(["percent", "seconds", "times", "count"]),
        default: z.number().nullable(),
    }),
    z.object({
        ...base,
        kind: z.literal("choice"),
        /** Empty: the clip gives them, in the proposal's `options`. */
        options: z.array(optionSchema).readonly(),
        default: z.string().nullable(),
        /** Values that this control saved before it was a choice, by their text, and what each one means now. */
        was: z.record(z.string(), z.string()).optional(),
    }),
    z.object({ ...base, kind: z.literal("switch"), default: z.boolean() }),
    z.object({
        ...base,
        kind: z.literal("text"),
        maxChars: z.number().int().positive(),
        default: z.string().nullable(),
    }),
    /** All lines of the effect. A person's value holds only the lines that he wrote; the others stay automatic. */
    z.object({ ...base, kind: z.literal("lines"), maxChars: z.number().int().positive(), default: z.null() }),
    z.object({ ...base, kind: z.literal("color"), default: z.string().regex(HEX).nullable() }),
    /** The middle of the thing, 0..1 of the finished picture. */
    z.object({ ...base, kind: z.literal("place"), default: placeSchema.nullable() }),
    /** A part of the streamer's own picture ("source") or of the finished one ("canvas"). */
    z.object({ ...base, kind: z.literal("box"), of: z.enum(["source", "canvas"]), default: boxSchema.nullable() }),
    /** When it shows, in seconds of the clip's movie. */
    z.object({
        ...base,
        kind: z.literal("span"),
        minSec: z.number().positive(),
        maxSec: z.number().positive(),
        default: z.null(),
    }),
    /** A whole look of the letters. The window has a page of its own for it, so it is in no list of controls there. */
    z.object({ ...base, kind: z.literal("look"), default: z.null() }),
]);
export type EffectParam = z.infer<typeof effectParamSchema>;
export type ParamKind = EffectParam["kind"];

interface ValueByKind {
    number: number;
    choice: string;
    switch: boolean;
    text: string;
    lines: LineValue[];
    color: string;
    place: PlaceValue;
    box: Box;
    span: SpanValue;
    look: TextLook;
}

export const paramValueSchema = z.union([
    z.number(),
    z.string(),
    z.boolean(),
    spanSchema,
    boxSchema.strict(),
    placeSchema.strict(),
    z.array(lineSchema),
    textLookSchema,
]);
export type ParamValue = z.infer<typeof paramValueSchema>;
export const paramValuesSchema = z.record(z.string(), paramValueSchema.nullable());
/** Null: nobody chose, so the effect decides. */
export type ParamValues = z.infer<typeof paramValuesSchema>;

type ValueOf<P extends EffectParam> = P["default"] extends null
    ? ValueByKind[P["kind"]] | null
    : ValueByKind[P["kind"]];
export type ValuesOf<P extends readonly EffectParam[]> = {
    [K in P[number] as K["id"]]: ValueOf<K>;
};

/** Keeps the names of the controls as types, so that an effect that reads a control it does not have is an error. */
export const defineParams = <const P extends readonly EffectParam[]>(params: P): P => params;

const VALUE_SCHEMAS: { [K in ParamKind]: z.ZodType<ValueByKind[K]> } = {
    number: z.number(),
    choice: z.string(),
    switch: z.boolean(),
    text: z.string(),
    lines: z.array(lineSchema),
    color: z.string().regex(HEX),
    place: placeSchema,
    box: boxSchema,
    span: spanSchema,
    look: textLookSchema,
};

/** The smallest part of a picture that a person can choose; less than this is a slip of the mouse. */
const MIN_BOX = 0.05;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number, step = 0.0001) => Math.round(Math.round(value / step) * step * 10_000) / 10_000;

/** A box that lies inside its picture, moved in and not cut, so that a drag past the edge keeps the size. */
function insidePicture(box: Box): Box {
    const width = clamp(box.width, MIN_BOX, 1);
    const height = clamp(box.height, MIN_BOX, 1);
    return {
        x: round(clamp(box.x, 0, 1 - width)),
        y: round(clamp(box.y, 0, 1 - height)),
        width: round(width),
        height: round(height),
    };
}

/** The value as the control allows it: a number goes to the nearest one that fits. Undefined: it is no such value. */
export function fitValue(param: EffectParam, value: unknown, options?: readonly ParamOption[]): ParamValue | undefined {
    const saved = param.kind === "choice" && typeof value !== "string" ? param.was?.[String(value)] : undefined;
    const parsed = VALUE_SCHEMAS[param.kind].safeParse(saved ?? value);

    if (!parsed.success) {
        return undefined;
    }

    const given = parsed.data;

    if (param.kind === "number" && typeof given === "number") {
        return clamp(round(given, param.step), param.min, param.max);
    }

    if (param.kind === "choice") {
        const known = options ?? param.options;
        return known.length === 0 || known.some((option) => option.id === given) ? given : undefined;
    }

    if (param.kind === "text" && typeof given === "string") {
        return given.trim().slice(0, param.maxChars) || undefined;
    }

    if (param.kind === "lines" && Array.isArray(given)) {
        return given.map((line) => ({ ...line, text: line.text.trim().slice(0, param.maxChars) }));
    }

    if (param.kind === "box") {
        return insidePicture(VALUE_SCHEMAS.box.parse(given));
    }

    if (param.kind === "span") {
        const { fromSec, toSec } = VALUE_SCHEMAS.span.parse(given);
        return { fromSec, toSec: fromSec + clamp(toSec - fromSec, param.minSec, param.maxSec) };
    }

    return given;
}

/**
 * The values of an effect: its defaults, and over them each layer that somebody chose, the later one first. A saved
 * value that no longer fits its control counts as not chosen.
 */
export function resolveValues(
    params: readonly EffectParam[],
    ...layers: ReadonlyArray<ParamValues | undefined>
): ParamValues {
    return Object.fromEntries(
        params.map((param) => {
            const chosen = layers
                .map((layer) => layer?.[param.id])
                .map((value) => (value === undefined || value === null ? undefined : fitValue(param, value)))
                .findLast((value) => value !== undefined);
            return [param.id, chosen ?? param.default];
        })
    );
}

/** The saved choices after a change: a value replaces the one before, and null takes it back. */
export function mergeValues(known: ParamValues | undefined, change: ParamValues): ParamValues {
    return Object.fromEntries(Object.entries({ ...known, ...change }).filter(([, value]) => value !== null));
}

/** The change as the controls allow it. Throws, in words for a person, when a value fits no control. */
export function checkValues(
    params: readonly EffectParam[],
    change: ParamValues,
    options: Readonly<Record<string, readonly ParamOption[]>> = {}
): ParamValues {
    return Object.fromEntries(
        Object.entries(change).map(([id, value]) => {
            const param = params.find((item) => item.id === id);

            if (!param) {
                const known = params.map((item) => item.id).join(", ");
                throw new Error(`This effect has no control ${id}. ${known ? `It has: ${known}` : "It has none."}`);
            }

            if (value === null) {
                return [id, null];
            }

            const fitted = fitValue(param, value, options[id]);

            if (fitted === undefined) {
                throw new Error(`"${param.label}" cannot take this value`);
            }

            return [id, fitted];
        })
    );
}

/** How an effect reads its controls. */
export type ReadValues = <const P extends readonly EffectParam[]>(effect: string, params: P) => ValuesOf<P>;

/** A reader over the choices of each effect. */
export function valueReader(chosen: (effect: string) => ReadonlyArray<ParamValues | undefined>): ReadValues {
    return <const P extends readonly EffectParam[]>(effect: string, params: P) =>
        // resolveValues gives each control of `params` a value of its own kind, which the type cannot say.
        resolveValues(params, ...chosen(effect)) as ValuesOf<P>;
}
