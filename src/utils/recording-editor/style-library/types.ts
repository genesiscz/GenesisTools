import { z } from "zod";
import { LOOK_USES, type LookUse } from "../looks/row";
import { lookIdSchema, textLookSchema } from "../text-look";
import { transitionLookSchema } from "../transitions/types";

/** What a text style is for. The axis is the place in an edit that a style is offered in. */
export const STYLE_USES = LOOK_USES;
export type StyleUse = LookUse;

export const STYLE_KINDS = ["text", "transition", "values"] as const;
export type StyleKind = (typeof STYLE_KINDS)[number];

export const styleTitleSchema = z.string().trim().min(1).max(60);

/** A revision of a style that this one was made from. */
const basedOnSchema = z.object({ id: lookIdSchema, revision: z.number().int().positive() });

const common = {
    id: lookIdSchema,
    title: styleTitleSchema,
    about: z.string().optional(),
    /** "built-in" rows are code and nobody changes them; "own" ones are the person's. */
    owner: z.enum(["built-in", "own"]),
    revision: z.number().int().positive(),
    basedOn: basedOnSchema.nullable(),
    updatedAt: z.string().nullable(),
};

export const textStyleSchema = z.object({
    ...common,
    kind: z.literal("text"),
    uses: z.array(z.enum(STYLE_USES)).min(1),
    look: textLookSchema,
});

export const transitionStyleSchema = z.object({
    ...common,
    kind: z.literal("transition"),
    transition: transitionLookSchema,
});

/**
 * A set of values that a tool of an app gives to its things at once. The library keeps it with its revisions like every
 * style, and only that tool knows what the values mean.
 */
export const valuesStyleSchema = z.object({
    ...common,
    kind: z.literal("values"),
    /** What the values are for, named by the tool. */
    of: z.string().regex(/^[a-z0-9-]+$/),
    values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

export const styleSchema = z.discriminatedUnion("kind", [textStyleSchema, transitionStyleSchema, valuesStyleSchema]);
export type Style = z.infer<typeof styleSchema>;
export type TextStyle = z.infer<typeof textStyleSchema>;
export type TransitionStyle = z.infer<typeof transitionStyleSchema>;
export type ValuesStyle = z.infer<typeof valuesStyleSchema>;

/** What a person says when he saves a style: the parts of a kind that are the style itself. */
export type StyleBody =
    | { kind: "text"; uses?: StyleUse[]; look: z.input<typeof textLookSchema> }
    | { kind: "transition"; transition: z.input<typeof transitionLookSchema> }
    | { kind: "values"; of: string; values: ValuesStyle["values"] };

export type StyleSave = { id?: string; title: string; basedOn?: string } & StyleBody;

/** `styles/library.json`. */
export const libraryFileSchema = z.object({
    version: z.literal(2),
    styles: z.array(styleSchema),
    /** Ids handed over from an older library, so one that was forgotten since does not come back. */
    adopted: z.array(z.string()).optional(),
});
export type LibraryFile = z.infer<typeof libraryFileSchema>;

/** `styles/history/<id>.json`: what a style was before, oldest first. */
export const historyFileSchema = z.object({ version: z.literal(1), revisions: z.array(styleSchema) });

/** One file of a font that the person added. */
export const ownFontSchema = z.object({
    family: z.string(),
    title: z.string(),
    weight: z.number().int(),
    italic: z.boolean(),
    /** The copy in `styles/fonts/`. */
    file: z.string(),
    licence: z.string(),
    addedAt: z.string(),
});
export type OwnFont = z.infer<typeof ownFontSchema>;

/** Letters that an id can carry, so that a title in Czech still gives a name that a person knows again. */
export const slugOf = (title: string): string =>
    title
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 36) || "style";

/** A style as a file between people. The font files are never in it, only the names of own fonts that it uses. */
export const styleFileSchema = z.object({
    kind: z.literal("genesis-tools-style"),
    version: z.literal(1),
    style: styleSchema,
    fonts: z.array(z.object({ family: z.string(), title: z.string() })).optional(),
});
