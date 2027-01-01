import { advancesOf } from "../text-metrics";
import table from "./fonts.json";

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

const INDEX = new Map(Array.from(table.chars).map((char, index) => [char, index]));
const thousandths = (list: string) => Float64Array.from(list.split(" "), (value) => Number(value) / 1000);

/** What a letter that no table knows is taken for. */
const UNKNOWN = { top: 0.75, bottom: 0.2 };

const FONTS: readonly TextFont[] = table.fonts.map((row) => {
    const [advances, tops, bottoms] = [row.advances, row.tops, row.bottoms].map(thousandths);
    const at = (list: Float64Array, char: string) => {
        const index = INDEX.get(char);
        return index === undefined || advances[index] < 0 ? undefined : list[index];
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

/** The file of a family that is nearest in weight; one that leans the wrong way counts as far away. */
export function textFont({ font, weight, italic }: { font: string; weight: number; italic: boolean }): TextFont {
    const family = TEXT_FONTS.filter((row) => row.family === font);
    const far = (row: TextFont) => Math.abs(row.weight - weight) + (row.italic === italic ? 0 : 2000);
    return (
        family.reduce<TextFont | undefined>((best, row) => (best && far(best) <= far(row) ? best : row), undefined) ??
        inter
    );
}
