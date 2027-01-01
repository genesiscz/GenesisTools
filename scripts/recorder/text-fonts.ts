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
import { CHARS, measureFont } from "@genesiscz/utils/recording-editor/text-fonts/measure";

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

const fonts = FILES.map(({ file, italic, ...row }) => {
    const measured = measureFont(readFileSync(join(FOLDER, file)));

    if (!measured.ok) {
        throw new Error(`${file}: ${measured.detail}`);
    }

    const { missing, measures } = measured.font;

    if (missing.length > 0) {
        throw new Error(`${file} has no ${missing.join(" ")}`);
    }

    return { ...row, italic: italic ?? false, file, ...measures };
});
const path = join(FOLDER, "fonts.json");
writeFileSync(
    path,
    `${SafeJSON.stringify({ about: "Written by scripts/recorder/text-fonts.ts from the files beside it, in thousandths of the letter size. Every font is under the SIL Open Font License 1.1 (OFL.txt in its folder).", chars: CHARS, fonts }, null, 4)}\n`
);
out.println(`wrote ${path}: ${fonts.length} fonts`);
