import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    defaultRuleContext,
    kickDrainer,
    loadRmConfig,
    moveToTrash,
    resolveTarget,
    rmCallerFromRuntime,
} from "@genesiscz/utils/rm";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { underLock } from "@genesiscz/utils/storage/under-lock";
import { CHARS, type FontRefusal, type MeasuredFont, measureFont } from "../text-fonts/measure";
import {
    type OwnFontRow,
    type OwnFontTable,
    ownFontsFolder,
    ownFontsTablePath,
    readOwnFontTable,
} from "../text-fonts/own";
import { type OwnFont, slugOf } from "./types";

/** The person's own fonts. The files stay in `styles/fonts/` of this Mac: no style, export or repository holds one. */

const MAX_BYTES = 20 * 1024 * 1024;
const TITLE_MAX = 40;

const REFUSALS: Record<FontRefusal, string> = {
    "not-a-font": "This is no TrueType or OpenType font file. Take the .ttf of the font.",
    collection: "This is a collection of several fonts (.ttc). Take the .ttf of one font.",
    cff: "This file keeps its letters in a form that cannot be measured here. Take the .ttf of this font.",
    broken: "This font file is damaged and cannot be read. Take the .ttf of the font again.",
};

const emptyTable = (): OwnFontTable => ({ version: 1, chars: CHARS, fonts: [] });

const shown = ({ family, title, weight, italic, file, licence, addedAt }: OwnFontRow): OwnFont => ({
    family,
    title,
    weight,
    italic,
    file: join(ownFontsFolder(), file),
    licence,
    addedAt,
});

function measured(path: string): { bytes: Buffer; font: MeasuredFont } {
    const status = statSync(path, { throwIfNoEntry: false });

    if (!status?.isFile()) {
        throw new Error(`There is no file at ${path}.`);
    }

    if (status.size > MAX_BYTES) {
        throw new Error("This file is over 20 MB, which is too large for a font here.");
    }

    const bytes = readFileSync(path);
    const result = measureFont(bytes);

    if (!result.ok) {
        logger.debug({ path, detail: result.detail }, "[styles] a font file was refused");
        throw new Error(REFUSALS[result.refusal]);
    }

    return { bytes, font: result.font };
}

/** Read, change and write as one step. A table that cannot be read stays as it is and the change is refused. */
function changeTable<T>(change: (table: OwnFontTable) => T, written?: (result: T) => void): T {
    const path = ownFontsTablePath();
    mkdirSync(ownFontsFolder(), { recursive: true });

    return underLock(path, () => {
        const table = structuredClone(readOwnFontTable() ?? emptyTable());

        // The characters that are measured changed with an update: the kept files are measured again.
        if (table.chars !== CHARS) {
            table.fonts = table.fonts.map((row) => ({
                ...row,
                ...measured(join(ownFontsFolder(), row.file)).font.measures,
            }));
            table.chars = CHARS;
        }

        const result = change(table);
        atomicWriteFileSync(path, `${SafeJSON.stringify(table, null, 2)}\n`);
        // Still under the lock: another program could give a new file the name of one that is taken away here.
        written?.(result);
        return result;
    });
}

/** Moves files that no row names any more into the trash. A failure leaves them: they cost only their size. */
function trash(files: readonly string[]): void {
    const paths = files.map((file) => join(ownFontsFolder(), file)).filter((path) => existsSync(path));

    if (paths.length === 0) {
        return;
    }

    try {
        const config = loadRmConfig();
        const caller = rmCallerFromRuntime();
        const { cwd } = defaultRuleContext(config, caller, process.cwd());
        const targets = paths.map((path) => ({ target: resolveTarget(path, cwd), rule: "own-fonts" }));
        moveToTrash(targets, { config, caller, graceMinutes: config.grace.otherMinutes });
        kickDrainer(config);
    } catch (error) {
        logger.warn({ error, count: paths.length }, "[styles] an old font file could not be taken away; it stays");
    }
}

/** Adds one file. The same title is the same family, so another weight of it joins it. */
export function addFont({ path, licence, title }: { path: string; licence: string; title?: string }): {
    font: OwnFont;
    warnings: string[];
} {
    if (!licence.trim()) {
        throw new Error("Say which licence you have for this font, in your words.");
    }

    const source = resolve(path);
    const { bytes, font } = measured(source);
    const name = (title?.trim() || font.family || basename(source, extname(source))).slice(0, TITLE_MAX).trim();
    const family = `own-${slugOf(name)}`;
    const ext = extname(source).toLowerCase() === ".otf" ? "otf" : "ttf";
    const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 8);
    const file = `${family}-${font.weight}${font.italic ? "-italic" : ""}-${hash}.${ext}`;
    const row: OwnFontRow = {
        family,
        title: name,
        weight: font.weight,
        italic: font.italic,
        file,
        ...font.measures,
        licence: licence.trim(),
        addedAt: new Date().toISOString(),
    };

    changeTable((table) => {
        atomicWriteFileSync(join(ownFontsFolder(), file), bytes);
        const sameFace = (other: OwnFontRow) =>
            other.family === family && other.weight === row.weight && other.italic === row.italic;
        const gone = table.fonts.filter(sameFace).map((other) => other.file);
        table.fonts = [...table.fonts.filter((other) => !sameFace(other)), row];
        delete table.names?.[family];
        return gone.filter((old) => !table.fonts.some((other) => other.file === old));
    }, trash);

    const warnings = font.missing.length
        ? [`"${name}" has no ${font.missing.join(" ")}. Those letters are drawn from another font.`]
        : [];
    return { font: shown(row), warnings };
}

export function listOwnFonts(): OwnFont[] {
    return (readOwnFontTable()?.fonts ?? []).map(shown);
}

/** Whether it was there. Looks that name it keep the name, and are drawn in Inter. */
export function removeFont(family: string): boolean {
    if (!readOwnFontTable()?.fonts.some((row) => row.family === family)) {
        return false;
    }

    const files = changeTable((table) => {
        const gone = table.fonts.filter((row) => row.family === family);
        table.fonts = table.fonts.filter((row) => row.family !== family);

        if (gone.length) {
            table.names = { ...table.names, [family]: gone[0].title };
        }

        return gone.map((row) => row.file);
    }, trash);
    return files.length > 0;
}

/** Keeps the titles of fonts that an imported style names and this Mac does not have. */
export function rememberFontNames(fonts: ReadonlyArray<{ family: string; title: string }>): void {
    const here = new Set(listOwnFonts().map((font) => font.family));
    const unknown = fonts.filter((font) => font.family.startsWith("own-") && !here.has(font.family));

    if (unknown.length === 0) {
        return;
    }

    changeTable((table) => {
        table.names = { ...table.names, ...Object.fromEntries(unknown.map(({ family, title }) => [family, title])) };
    });
}
