#!/usr/bin/env bun
/**
 * Writes src/utils/recording-editor/text-fonts/fonts.json from the font files beside it: which families and weights
 * there are, and the measures that text-layout.ts sets a text with (each letter's width, its top and its bottom). The
 * renderer reads the same numbers from the font files themselves. A font that lacks a Czech or Slovak letter is
 * refused.
 *
 * Run: bun scripts/recorder/text-fonts.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { watchToolRun } from "@genesiscz/utils/cli/failures/watch";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";

watchToolRun({ tool: "recorder-text-fonts" });

const FOLDER = join(import.meta.dir, "..", "..", "src", "utils", "recording-editor", "text-fonts");

/** Every file is unchanged from Google Fonts, under the SIL Open Font License 1.1 (OFL.txt beside it). */
const FILES: ReadonlyArray<{ family: string; title: string; weight: number; italic?: true; file: string }> = [
    { family: "inter", title: "Inter", weight: 800, file: "inter/Inter-800.ttf" },
    { family: "poppins", title: "Poppins", weight: 600, file: "poppins/Poppins-SemiBold.ttf" },
    { family: "rubik", title: "Rubik", weight: 800, file: "rubik/Rubik-800.ttf" },
    { family: "nunito", title: "Nunito", weight: 900, file: "nunito/Nunito-900.ttf" },
    { family: "montserrat", title: "Montserrat", weight: 900, file: "montserrat/Montserrat-900.ttf" },
    {
        family: "montserrat",
        title: "Montserrat",
        weight: 900,
        italic: true,
        file: "montserrat/Montserrat-900-italic.ttf",
    },
    { family: "anton", title: "Anton", weight: 400, file: "anton/Anton-Regular.ttf" },
    { family: "bebas-neue", title: "Bebas Neue", weight: 400, file: "bebas-neue/BebasNeue-Regular.ttf" },
    { family: "oswald", title: "Oswald", weight: 600, file: "oswald/Oswald-600.ttf" },
    {
        family: "barlow-condensed",
        title: "Barlow Condensed",
        weight: 700,
        file: "barlow-condensed/BarlowCondensed-Bold.ttf",
    },
    {
        family: "barlow-condensed",
        title: "Barlow Condensed",
        weight: 800,
        italic: true,
        file: "barlow-condensed/BarlowCondensed-ExtraBoldItalic.ttf",
    },
    { family: "kanit", title: "Kanit", weight: 900, italic: true, file: "kanit/Kanit-BlackItalic.ttf" },
    { family: "exo-2", title: "Exo 2", weight: 900, italic: true, file: "exo-2/Exo2-900-italic.ttf" },
    { family: "bangers", title: "Bangers", weight: 400, file: "bangers/Bangers-Regular.ttf" },
    { family: "paytone-one", title: "Paytone One", weight: 400, file: "paytone-one/PaytoneOne-Regular.ttf" },
    { family: "shrikhand", title: "Shrikhand", weight: 400, file: "shrikhand/Shrikhand-Regular.ttf" },
    { family: "bungee", title: "Bungee", weight: 400, file: "bungee/Bungee-Regular.ttf" },
    { family: "russo-one", title: "Russo One", weight: 400, file: "russo-one/RussoOne-Regular.ttf" },
    { family: "press-start-2p", title: "Press Start 2P", weight: 400, file: "press-start-2p/PressStart2P-Regular.ttf" },
    { family: "vt323", title: "VT323", weight: 400, file: "vt323/VT323-Regular.ttf" },
    { family: "caveat-brush", title: "Caveat Brush", weight: 400, file: "caveat-brush/CaveatBrush-Regular.ttf" },
    {
        family: "dm-serif-display",
        title: "DM Serif Display",
        weight: 400,
        file: "dm-serif-display/DMSerifDisplay-Regular.ttf",
    },
    {
        family: "playfair-display",
        title: "Playfair Display",
        weight: 700,
        italic: true,
        file: "playfair-display/PlayfairDisplay-700-italic.ttf",
    },
    { family: "courier-prime", title: "Courier Prime", weight: 700, file: "courier-prime/CourierPrime-Bold.ttf" },
];

const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));
const NEEDED = "ěščřžýáíéúůňďťľĺŕôäóĚŠČŘŽÝÁÍÉÚŮŇĎŤĽĹŔÔÄÓ";
/** Latin with every accent, and the marks that captions use. */
const CHARS = [...range(0x20, 0x7e), ...range(0xa0, 0x17f), ..."–—‘’‚“”„…•€"].join("");

interface Font {
    map: Map<number, number>;
    advance: (glyph: number) => number;
    extent: (glyph: number) => { top: number; bottom: number };
}

/** The four tables that the layout needs, in thousandths of the letter size. */
function readFont(path: string): Font {
    const bytes = readFileSync(path);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tables = new Map<string, number>();

    for (let at = 12; at < 12 + 16 * view.getUint16(4); at += 16) {
        tables.set(bytes.toString("latin1", at, at + 4), view.getUint32(at + 8));
    }

    const table = (name: string): number => {
        const at = tables.get(name);

        if (at === undefined) {
            throw new Error(`${path} has no table ${name}`);
        }

        return at;
    };
    const head = table("head");
    const unit = view.getUint16(head + 18) / 1000;
    const metrics = view.getUint16(table("hhea") + 34);
    const [hmtx, loca, glyf] = [table("hmtx"), table("loca"), table("glyf")];
    const long = view.getInt16(head + 50) === 1;
    const offset = (glyph: number) => (long ? view.getUint32(loca + 4 * glyph) : 2 * view.getUint16(loca + 2 * glyph));
    return {
        map: characterMap(view, table("cmap")),
        advance: (glyph) => Math.round(view.getUint16(hmtx + 4 * Math.min(glyph, metrics - 1)) / unit),
        extent(glyph) {
            const at = offset(glyph);

            if (at === offset(glyph + 1)) {
                return { top: 0, bottom: 0 };
            }

            return {
                top: Math.round(view.getInt16(glyf + at + 8) / unit),
                bottom: Math.round(-view.getInt16(glyf + at + 4) / unit),
            };
        },
    };
}

/** The Unicode tables of the formats 4 and 12, which every font here has. */
function characterMap(view: DataView, cmap: number): Map<number, number> {
    const map = new Map<number, number>();

    for (let sub = 0; sub < view.getUint16(cmap + 2); sub++) {
        const at = cmap + view.getUint32(cmap + 8 + 8 * sub);
        const format = view.getUint16(at);

        if (format === 12) {
            for (let group = at + 16; group < at + 16 + 12 * view.getUint32(at + 12); group += 12) {
                const [from, to, glyph] = [view.getUint32(group), view.getUint32(group + 4), view.getUint32(group + 8)];

                for (let code = from; code <= to; code++) {
                    map.set(code, glyph + code - from);
                }
            }
        }

        if (format === 4) {
            const size = view.getUint16(at + 6);

            for (let segment = 0; segment < size; segment += 2) {
                const to = view.getUint16(at + 14 + segment);
                const from = view.getUint16(at + 16 + size + segment);
                const delta = view.getInt16(at + 16 + 2 * size + segment);
                const slot = at + 16 + 3 * size + segment;
                const skip = view.getUint16(slot);

                for (let code = from; code <= to && code < 0xffff; code++) {
                    const found = skip === 0 ? code : view.getUint16(slot + skip + 2 * (code - from));

                    if (found) {
                        map.set(code, (found + delta) & 0xffff);
                    }
                }
            }
        }
    }

    return map;
}

const fonts = FILES.map(({ file, italic, ...row }) => {
    const font = readFont(join(FOLDER, file));
    const missing = [...NEEDED].filter((char) => !font.map.has(char.codePointAt(0) ?? 0));

    if (missing.length > 0) {
        throw new Error(`${file} has no ${missing.join(" ")}`);
    }

    const glyphs = [...CHARS].map((char) => font.map.get(char.codePointAt(0) ?? 0) ?? 0);
    const extents = glyphs.map((glyph) => (glyph ? font.extent(glyph) : { top: 0, bottom: 0 }));
    return {
        ...row,
        italic: italic ?? false,
        file,
        capHeight: extents[CHARS.indexOf("H")].top,
        /** Of a character that the font lacks: the renderer takes it from another font. */
        other: font.advance(font.map.get(0x4e) ?? 0),
        advances: glyphs.map((glyph) => (glyph ? font.advance(glyph) : -1)).join(" "),
        tops: extents.map(({ top }) => top).join(" "),
        bottoms: extents.map(({ bottom }) => bottom).join(" "),
    };
});
const path = join(FOLDER, "fonts.json");
writeFileSync(
    path,
    `${SafeJSON.stringify({ about: "Written by scripts/recorder/text-fonts.ts from the files beside it, in thousandths of the letter size. Every font is under the SIL Open Font License 1.1 (OFL.txt in its folder).", chars: CHARS, fonts }, null, 4)}\n`
);
out.println(`wrote ${path}: ${fonts.length} fonts`);
