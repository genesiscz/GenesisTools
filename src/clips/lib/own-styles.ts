import {
    adoptLegacy,
    forgetStyle,
    legacyNotAdopted,
    listStyles,
    saveStyle,
} from "@genesiscz/utils/recording-editor/style-library/store";
import { lookIdSchema, textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { z } from "zod";
import { readJsonFile } from "./json-file";
import { clipsDir } from "./paths";

/**
 * The caption styles that a person saved. They are offered in every clip. They live in the style library of the engine;
 * the clips' own file of before is handed over once, at the first change, and stays for an older build.
 */

const ownStyleSchema = z.object({ id: lookIdSchema, title: z.string().trim().min(1).max(60), look: textLookSchema });
export type OwnStyle = z.infer<typeof ownStyleSchema>;
const legacySchema = z.object({ version: z.literal(1), styles: z.array(ownStyleSchema) });

const legacyStyles = (): OwnStyle[] => readJsonFile(clipsDir("caption-styles.json"), legacySchema)?.styles ?? [];

export function readOwnStyles(): OwnStyle[] {
    const own = listStyles({ kind: "text", use: "caption" }).flatMap((style) =>
        style.owner === "own" && style.kind === "text" ? [{ id: style.id, title: style.title, look: style.look }] : []
    );

    // Not handed over yet: shown, and nothing is written by reading.
    return [...own, ...legacyNotAdopted(legacyStyles())];
}

/** A style with the same title is replaced. */
export function saveOwnStyle(title: string, look: OwnStyle["look"]): OwnStyle {
    adoptLegacy(legacyStyles());
    // One of the old file has another id than its title would give now.
    const id = readOwnStyles().find((style) => style.title === title.trim())?.id;
    const style = saveStyle({ kind: "text", id, title, look });

    if (style.kind !== "text") {
        throw new Error(`"${style.id}" is not a text style.`);
    }

    return { id: style.id, title: style.title, look: style.look };
}

/** Whether it was there. A clip that has it keeps its own copy. */
export function forgetOwnStyle(id: string): boolean {
    adoptLegacy(legacyStyles());

    return readOwnStyles().some((style) => style.id === id) && forgetStyle(id);
}
