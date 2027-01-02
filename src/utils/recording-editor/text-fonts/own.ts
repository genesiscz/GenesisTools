/**
 * The table of the person's own fonts, beside their files in `styles/fonts/`. The row shape is the one of the bundled
 * fonts.json, plus his licence and when he added it. The renderer (FontTable.swift) reads the same file.
 * style-library/fonts.ts writes it.
 */
import { readFileSync } from "node:fs";
import { FileIdentityCache, fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";

export const ownFontRowSchema = z.object({
    /** "own-<slug of the title>": it never meets a bundled family. */
    family: z.string().regex(/^own-[a-z0-9-]+$/),
    title: z.string().min(1),
    weight: z.number().int(),
    italic: z.boolean(),
    /** The copy of the file, beside this table. */
    file: z.string().min(1),
    capHeight: z.number(),
    other: z.number(),
    advances: z.string(),
    tops: z.string(),
    bottoms: z.string(),
    /** The words of the person. */
    licence: z.string().min(1),
    addedAt: z.string(),
});
export type OwnFontRow = z.infer<typeof ownFontRowSchema>;

export const ownFontTableSchema = z.object({
    version: z.literal(1),
    /** The characters that the rows are measured for, in the order of their numbers. */
    chars: z.string(),
    fonts: z.array(ownFontRowSchema),
    /** Titles of fonts that are not here (removed, or named by an imported style), so that a warning can say them. */
    names: z.record(z.string(), z.string()).optional(),
});
export type OwnFontTable = z.infer<typeof ownFontTableSchema>;

export const ownFontsFolder = () => toolDataDir("styles", "fonts");
export const ownFontsTablePath = () => toolDataDir("styles", "fonts", "fonts.json");

const cache = new FileIdentityCache<OwnFontTable>({ limit: 8 });

/** The table as it is now; null when there is none. Throws when the file does not fit its shape. */
export function readOwnFontTable(): OwnFontTable | null {
    const path = ownFontsTablePath();
    const identity = fileIdentity(path);

    if (!identity) {
        return null;
    }

    const held = cache.get(path, identity);

    if (held) {
        return held;
    }

    const table = ownFontTableSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    cache.set(path, identity, table);
    return table;
}

/** For drawing: a table that cannot be read is said in the log and counts as none. A writer reads with the throw. */
export function ownFontTableForReading(): OwnFontTable | null {
    try {
        return readOwnFontTable();
    } catch (error) {
        logger.warn({ error, path: ownFontsTablePath() }, "[text-fonts] the own fonts cannot be read");
        return null;
    }
}
