import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { installedAppDrawing } from "@genesiscz/utils/macos/genesis-app";
import { z } from "zod";
import { textLookSchema } from "../text-look";
import { transitionLookSchema } from "../transitions/types";
import { drawPictures, picturePathOf, type Render, stylePictures } from "./pictures";
import {
    copyStyle,
    exportStyle,
    forgetStyle,
    getStyle,
    importStyle,
    listStyles,
    restoreStyle,
    saveStyle,
} from "./store";
import { STYLE_KINDS, STYLE_USES, styleSchema, styleTitleSchema, valuesStyleSchema } from "./types";

/** The methods of the style library: the clips service and the recorder service mount this one table. */

const id = z.string().min(1);
const styleResult = z.object({ style: styleSchema });
const saved = { id: id.optional(), title: styleTitleSchema, basedOn: id.optional() };

export const STYLE_METHODS = [
    defineMethod({
        name: "styles.list",
        params: z.object({ kind: z.enum(STYLE_KINDS).optional(), use: z.enum(STYLE_USES).optional() }).strict(),
        result: z.object({ styles: z.array(styleSchema) }),
        doc: "The styles of the library, built-in ones first, then your own. kind: text, transition, or values (a set of values for a tool of an app). use: what a text style is for.",
        effect: "read",
    }),
    defineMethod({
        name: "styles.get",
        params: z.object({ id }).strict(),
        result: styleResult,
        doc: "One style with its look.",
        effect: "read",
    }),
    defineMethod({
        name: "styles.save",
        params: z.discriminatedUnion("kind", [
            z
                .object({
                    ...saved,
                    kind: z.literal("text"),
                    uses: z.array(z.enum(STYLE_USES)).min(1).optional(),
                    look: textLookSchema,
                })
                .strict(),
            z.object({ ...saved, kind: z.literal("transition"), transition: transitionLookSchema }).strict(),
            z
                .object({
                    ...saved,
                    kind: z.literal("values"),
                    of: valuesStyleSchema.shape.of,
                    values: valuesStyleSchema.shape.values,
                })
                .strict(),
        ]),
        result: styleResult,
        doc: "Saves an own style. The same id (by default the same title) replaces the one before and raises its revision.",
        effect: "reversible",
    }),
    defineMethod({
        name: "styles.copy",
        params: z.object({ id, title: styleTitleSchema }).strict(),
        result: styleResult,
        doc: "An own copy of a style, built-in or own, that remembers where it came from.",
        effect: "reversible",
    }),
    defineMethod({
        name: "styles.forget",
        params: z.object({ id }).strict(),
        result: z.object({ removed: z.boolean() }),
        doc: "Takes an own style out of the list. Edits that have it keep their copy, and styles.restore brings it back.",
        effect: "reversible",
    }),
    defineMethod({
        name: "styles.restore",
        params: z.object({ id, revision: z.number().int().positive() }).strict(),
        result: styleResult,
        doc: "Brings an earlier revision of an own style back, as a new revision. The last 10 are kept.",
        effect: "reversible",
    }),
    defineMethod({
        name: "styles.export",
        params: z.object({ id, path: z.string().min(1) }).strict(),
        result: z.object({ path: z.string() }),
        doc: "Writes one style to a file that another Mac can import.",
        effect: "reversible",
    }),
    defineMethod({
        name: "styles.import",
        params: z.object({ path: z.string().min(1) }).strict(),
        result: styleResult,
        doc: "Takes a style of a file in as an own one. It never replaces a style that is here.",
        effect: "reversible",
    }),
    defineMethod({
        name: "styles.pictures",
        params: z.object({ ids: z.array(id).min(1), word: z.string().trim().min(1).max(24).optional() }).strict(),
        result: z.object({ pictures: z.record(z.string(), z.string()) }),
        doc: "A png with clear ground (480x240) of each named text style, drawn by the app when it is not kept yet. word: one word of yours in place of the fixed one; notes keep their two lines. Transitions have none.",
        effect: "read",
    }),
    defineMethod({
        name: "styles.preview",
        params: z.object({ id, text: z.string().min(1).max(200).optional() }).strict(),
        result: z.object({ picture: z.string() }),
        doc: "A picture of one text style with your words.",
        effect: "read",
    }),
] as const;

type Params<N extends (typeof STYLE_METHODS)[number]["name"]> = z.output<
    Extract<(typeof STYLE_METHODS)[number], { name: N }>["params"]
>;

/** How a service turns a mistake into its own refusal. Without one the error goes out as it is. */
export type Guard = <T>(work: () => Promise<T>) => Promise<T>;

export function styleHandlers<C>({
    render,
    signalOf,
    guard = (work) => work(),
}: {
    render: Render;
    /** The request's cancel signal, from the context that the service gives its handlers. */
    signalOf: (context: C) => AbortSignal;
    guard?: Guard;
}) {
    /** A handler as an asynchronous one behind the guard. */
    const asked =
        <P, R>(work: (params: P, context: C) => R | Promise<R>) =>
        (params: P, context: C): Promise<R> =>
            guard(async () => work(params, context));

    return {
        "styles.list": asked((params: Params<"styles.list">) => ({ styles: listStyles(params) })),
        "styles.get": asked(({ id }: Params<"styles.get">) => {
            const style = getStyle(id);

            if (!style) {
                throw new Error(`No style "${id}".`);
            }

            return { style };
        }),
        "styles.save": asked((params: Params<"styles.save">) => ({ style: saveStyle(params) })),
        "styles.copy": asked(({ id, title }: Params<"styles.copy">) => ({ style: copyStyle(id, title) })),
        "styles.forget": asked(({ id }: Params<"styles.forget">) => ({ removed: forgetStyle(id) })),
        "styles.restore": asked(({ id, revision }: Params<"styles.restore">) => ({
            style: restoreStyle(id, revision),
        })),
        "styles.export": asked(({ id, path }: Params<"styles.export">) => {
            exportStyle(id, path);
            return { path };
        }),
        "styles.import": asked(({ path }: Params<"styles.import">) => ({ style: importStyle(path) })),
        "styles.pictures": asked(async ({ ids, word }: Params<"styles.pictures">, context) => ({
            pictures: await stylePictures({ ids, render, signal: signalOf(context), word }),
        })),
        "styles.preview": asked(async ({ id, text }: Params<"styles.preview">, context) => {
            const style = getStyle(id);

            if (style?.kind !== "text") {
                throw new Error(style ? `"${id}" is no text style, so it has no picture.` : `No style "${id}".`);
            }

            const drawing = { look: style.look, note: style.uses.includes("note"), text };
            const app = installedAppDrawing();
            await drawPictures([drawing], render, signalOf(context), app);
            return { picture: picturePathOf(drawing, app) };
        }),
    };
}
