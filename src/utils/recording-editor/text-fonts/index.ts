import { join } from "node:path";
import type { TextLook } from "../text-look";
import { advancesOf } from "../text-metrics";
import table from "./fonts.json";
import { type OwnFontTable, ownFontsFolder, ownFontTableForReading } from "./own";

/** One font file with the measures of its letters, in shares of the letter size. */
export interface TextFont {
    family: string;
    title: string;
    weight: number;
    italic: boolean;
    /** Under text-fonts/. Null: the Mac's own font, which no file holds. */
    file: string | null;
    capHeight: number;
    width(char: string, px: number): number;
    /** How far a letter reaches above and below the line it stands on. */
    top(char: string): number;
    bottom(char: string): number;
}

const thousandths = (list: string) => Float64Array.from(list.split(" "), (value) => Number(value) / 1000);

/** What a letter that no table knows is taken for. */
const UNKNOWN = { top: 0.75, bottom: 0.2 };

interface Row {
    family: string;
    title: string;
    weight: number;
    italic: boolean;
    file: string;
    capHeight: number;
    other: number;
    advances: string;
    tops: string;
    bottoms: string;
}

/** The rows of one table, whose numbers stand in the order of its characters. */
function fontsOf(chars: string, rows: readonly Row[]): TextFont[] {
    const index = new Map(Array.from(chars).map((char, at) => [char, at]));

    return rows.map((row) => {
        const [advances, tops, bottoms] = [row.advances, row.tops, row.bottoms].map(thousandths);
        const at = (list: Float64Array, char: string) => {
            const found = index.get(char);
            return found === undefined || advances[found] < 0 ? undefined : list[found];
        };
        return {
            family: row.family,
            title: row.title,
            weight: row.weight,
            italic: row.italic,
            file: row.file,
            capHeight: row.capHeight / 1000,
            width: (char, px) => (at(advances, char) ?? row.other / 1000) * px,
            top: (char) => at(tops, char) ?? UNKNOWN.top,
            bottom: (char) => at(bottoms, char) ?? UNKNOWN.bottom,
        };
    });
}

const FONTS: readonly TextFont[] = fontsOf(table.chars, table.fonts);

/** The Mac's own semibold. Its letters are as high as Inter's to a hundredth, and Inter's heights are in the table. */
const inter = FONTS[0];
const SYSTEM: TextFont = {
    ...inter,
    family: "system",
    title: "System",
    weight: 600,
    file: null,
    width: (char, px) => advancesOf(char, px),
};

export const TEXT_FONTS: readonly TextFont[] = [SYSTEM, ...FONTS];

/** The measured rows of an own table, kept while the table is the same object. */
const measured = new WeakMap<OwnFontTable, readonly TextFont[]>();

/** The bundled fonts and the person's own, as they are now. */
export function allFonts(): readonly TextFont[] {
    const own = ownFontTableForReading();

    if (!own) {
        return TEXT_FONTS;
    }

    let fonts = measured.get(own);

    if (!fonts) {
        const folder = ownFontsFolder();
        fonts = [
            ...TEXT_FONTS,
            ...fontsOf(
                own.chars,
                own.fonts.map((row) => ({ ...row, file: join(folder, row.file) }))
            ),
        ];
        measured.set(own, fonts);
    }

    return fonts;
}

/** Each family once, in the order of the table. */
export function fontFamilies(): Array<{ id: string; title: string }> {
    return [...new Map(allFonts().map((font) => [font.family, font.title]))].map(([id, title]) => ({ id, title }));
}

/** What a person calls a family, also one that is not here any more. */
export function fontTitle(family: string): string {
    return (
        allFonts().find((font) => font.family === family)?.title ?? ownFontTableForReading()?.names?.[family] ?? family
    );
}

/** The families that a look names, its own letters and the ones of its rows. */
export const fontsOfLook = (look: Pick<TextLook, "type" | "rows">): string[] => [
    look.type.font,
    ...(look.rows ?? []).flatMap((row) => (row.font ? [row.font] : [])),
];

/** One sentence for each font that these looks name and this Mac does not have. */
export function missingFontWarnings(looks: Iterable<Pick<TextLook, "type" | "rows">>): string[] {
    const here = new Set(allFonts().map((font) => font.family));
    const missing = new Set([...looks].flatMap(fontsOfLook).filter((family) => !here.has(family)));
    return [...missing].map((family) => `The font "${fontTitle(family)}" is not on this Mac. Inter takes its place.`);
}

/** The file of a family that is nearest in weight; one that leans the wrong way counts as far away. */
export function textFont({ font, weight, italic }: { font: string; weight: number; italic: boolean }): TextFont {
    const family = allFonts().filter((row) => row.family === font);
    const far = (row: TextFont) => Math.abs(row.weight - weight) + (row.italic === italic ? 0 : 2000);
    return (
        family.reduce<TextFont | undefined>((best, row) => (best && far(best) <= far(row) ? best : row), undefined) ??
        inter
    );
}
