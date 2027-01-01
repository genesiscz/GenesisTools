import { ALL_LOOKS, libraryLook, usesOf } from "./looks";
import { layoutCard } from "./text-layout";
import { type TextLook, type TextLookInput, textLookSchema } from "./text-look";

const TEXTS: ReadonlyArray<{ text: string; accent?: number }> = [
    { text: "Žluťoučký kůň přijde v pátek", accent: 1 },
    { text: "NEJNEOBHOSPODAŘOVÁVATELNĚJŠÍMI" },
    { text: "Co říkáš na mýho rebela, vole?" },
];

/** A note has a line for each row: one that fits, one with more lines than rows, one that is broken, one too long. */
const NOTES: typeof TEXTS = [
    { text: "Žluťoučký kůň\nmistr světa v agility", accent: 1 },
    { text: "alice\nJust Chatting\n12. prosince" },
    { text: "Příšerně žluťoučký kůň-běžec\nposlala klip z přenosu, na který se ptali úplně všichni" },
    { text: "NEJNEOBHOSPODAŘOVÁVATELNĚJŠÍMI\ngyp" },
];

const box = { color: "#101010", padX: 0.4, padY: 0.3 };
/** What the rows of the library do not have yet: a bar on each side, on a plate and on every line, and four rows. */
const MADE: Record<string, TextLookInput> = {
    "case-bar-right": { box: { ...box, around: "text", bar: { side: "right", color: "#FFFFFF", width: 0.6 } } },
    "case-bar-top": {
        rows: [{ size: 1.5 }, { size: 0.3 }],
        box: { ...box, around: "line", bar: { side: "top", color: "#FFFFFF", width: 0.2 } },
    },
    "case-rows": {
        type: { size: 0.8, spacing: 0.04, line: 0.9 },
        outline: [{ color: "#000000", width: 0.1 }],
        accent: { size: 1.3 },
        rows: [
            { font: "anton", weight: 400, case: "upper" },
            { font: "vt323", size: 1.2, opacity: 0.5 },
            { font: "playfair-display", case: "lower" },
        ],
    },
};

export interface TextLayoutCase {
    look: string;
    text: string;
    px: number;
    wrapPx: number;
    accent?: number;
    lines: string[][];
    letterPx: number;
    /** left, top, right, bottom, from the centre. */
    box: number[];
}

/** The library with the layout of a few texts, for the test that holds the Swift layout to this one. */
export function textLayoutCases(): { about: string; looks: Record<string, TextLook>; cases: TextLayoutCase[] } {
    const rounded = (value: number) => Math.round(value * 1000) / 1000;
    const looks = Object.fromEntries([
        ...ALL_LOOKS.flatMap((row) => {
            const look = libraryLook(row.id);
            return look ? [[row.id, look] as const] : [];
        }),
        ...Object.entries(MADE).map(([id, look]) => [id, textLookSchema.parse(look)] as const),
    ]);
    const notes = new Set([
        ...ALL_LOOKS.filter((row) => usesOf(row).includes("note")).map(({ id }) => id),
        ...Object.keys(MADE),
    ]);
    return {
        about: "Written by scripts/recorder/write-text-layout-cases.ts.",
        looks,
        cases: Object.entries(looks).flatMap(([id, look]) =>
            [...TEXTS, ...(notes.has(id) ? NOTES : [])].map(({ text, accent }) => {
                const [px, wrapPx] = [90, 760];
                const set = layoutCard({
                    text,
                    look,
                    px,
                    wrapPx,
                    ...(accent === undefined ? {} : { accent: { word: accent } }),
                });
                return {
                    look: id,
                    text,
                    px,
                    wrapPx,
                    ...(accent === undefined ? {} : { accent }),
                    lines: set.lines.map((_, line) =>
                        set.words.filter((word) => word.line === line).map((word) => word.text)
                    ),
                    letterPx: rounded(set.px),
                    box: [set.box.left, set.box.top, set.box.right, set.box.bottom].map(rounded),
                };
            })
        ),
    };
}
