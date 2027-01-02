import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import old from "./__fixtures__/old-captions-style.json";
import cases from "./__fixtures__/text-layout.json";
import fields from "./__fixtures__/text-look-fields.json";
import { ALL_LOOKS, LOOK_GROUPS, LOOKS, libraryLook, looksFor } from "./looks";
import {
    applyOp,
    type EditProject,
    editOpSchema,
    parseProject,
    projectFileText,
    wholeProject,
    writeProject,
} from "./project";
import { TEXT_FONTS, textFont } from "./text-fonts";
import { cardBox, layoutCard } from "./text-layout";
import { textLayoutCases } from "./text-layout-cases";
import { rowOf, type TextLook, textLookSchema } from "./text-look";
import { textLookFields } from "./text-look-fields";
import { withoutUnusedLooks } from "./text-look-ops";

const whole = () =>
    wholeProject({ video: "/x/clip.mp4", durationUs: 30_000_000, width: 1920, height: 1080 } as EditProject["source"]);
const noteOf = (project: EditProject) => {
    const note = project.texts?.at(-1);

    if (!note) {
        throw new Error("the edit has no text");
    }

    return note;
};

describe("a look that somebody defined", () => {
    const saved = (project: EditProject) => {
        const path = join(mkdtempSync(join(tmpdir(), "looks-")), "clip.edit.json");
        writeProject(path, project);
        return parseProject(readFileSync(path, "utf8"), path);
    };

    for (const id of ["my-own", "outline"]) {
        test(`stays in the edit though no text names it yet (${id})`, () => {
            const own = { fill: { color: "#FF00FF" } };
            const defined = saved(applyOp(whole(), { op: "look", id, look: textLookSchema.parse(own) }));
            const named = applyOp(defined, { op: "text", from: 1, to: 2, text: "Ahoj", look: id });
            expect(named.looks?.[id]).toMatchObject(own);
        });
    }

    test('cannot be called "none", which is what takes a look away', () => {
        const look = textLookSchema.parse({});
        expect(() => editOpSchema.parse({ op: "look", id: "none", look })).toThrow(/none/);
    });

    test("is never a member that every object has", () => {
        const project = applyOp(whole(), { op: "captionsStyle", look: "outline" });
        expect(() => applyOp(project, { op: "text", from: 1, to: 2, text: "Ahoj", look: "constructor" })).toThrow(
            /no look constructor/
        );
    });
});

describe("an edit from before looks were data", () => {
    for (const { old: captionsStyle, look, color } of old.cases) {
        test(`${captionsStyle.kind} in ${captionsStyle.color}`, () => {
            const saved = SafeJSON.stringify({ ...whole(), captionsStyle });
            const loaded = parseProject(saved, "/x/clip.edit.json");
            expect(loaded.captionsLook ?? null).toBe(look);
            expect("captionsStyle" in loaded).toBe(false);
            expect(loaded.looks?.[look ?? ""]?.said?.fill?.color ?? null).toBe(color);
            // Reading what it wrote changes nothing more.
            expect(parseProject(projectFileText(loaded), "/x/clip.edit.json")).toEqual(loaded);
        });
    }

    test('a "karaoke" that the file already has keeps its own look', () => {
        const own = textLookSchema.parse({ ...libraryLook("karaoke"), fill: { color: "#00FF00" } });
        const saved = SafeJSON.stringify({
            ...whole(),
            looks: { karaoke: own },
            captionsStyle: { kind: "karaoke", color: "#FF9F0A" },
        });
        const loaded = parseProject(saved, "/x/clip.edit.json");
        expect(loaded.captionsLook).toBe("karaoke");
        expect(loaded.looks?.karaoke).toEqual(own);
    });

    test("the look that is there wins over the old words", () => {
        const project = applyOp(whole(), { op: "captionsStyle", look: "outline" });
        const saved = SafeJSON.stringify({ ...project, captionsStyle: { kind: "karaoke", color: "#FF9F0A" } });
        expect(parseProject(saved, "/x/clip.edit.json")).toEqual(project);
    });
});

describe("the look of a text", () => {
    test("a look of the library is copied into the edit, and an unknown one names the known ones", () => {
        const project = applyOp(whole(), { op: "text", from: 1, to: 2, text: "To bylo o fous", look: "outline" });
        expect(noteOf(project).look).toBe("outline");
        expect(project.looks?.outline).toEqual(libraryLook("outline"));
        expect(() => applyOp(whole(), { op: "text", from: 1, to: 2, text: "Ahoj", look: "nothing" })).toThrow(
            /outline/
        );
    });

    test("a colour or a chosen word needs no look: the text keeps its style as a look", () => {
        const project = applyOp(whole(), {
            op: "text",
            from: 1,
            to: 2,
            text: "To bylo o fous",
            style: "plain",
            color: "#ff3b30",
            accent: { word: 3 },
        });
        expect(noteOf(project)).toMatchObject({ look: "plain", style: "plain", color: "#FF3B30", accent: { word: 3 } });
    });

    test("other words lose the times and the chosen word, the same count keeps them", () => {
        const project = applyOp(whole(), {
            op: "text",
            from: 1,
            to: 2,
            text: "tak pojď",
            look: "outline",
            accent: { word: 1 },
            words: [
                { from: 1, to: 1.4 },
                { from: 1.4, to: 2 },
            ],
        });
        const { id } = noteOf(project);
        const same = noteOf(applyOp(project, { op: "setText", id, text: "tak jdi" }));
        expect(same.words).toHaveLength(2);
        expect(same.accent).toEqual({ word: 1 });
        const other = noteOf(applyOp(project, { op: "setText", id, text: "tak už pojď" }));
        expect(other.words).toBeUndefined();
        expect(other.accent).toBeUndefined();
    });

    test("times inside a text move with it, and stay when only an end is pulled", () => {
        const project = applyOp(whole(), {
            op: "text",
            from: 1,
            to: 2,
            text: "hej",
            look: "outline",
            words: [{ from: 1.2, to: 1.6 }],
            track: [
                { at: 2, x: 0.4, y: 0.6 },
                { at: 1, x: 0.5, y: 0.7 },
            ],
        });
        const { id } = noteOf(project);
        expect(noteOf(project).track?.map((key) => key.atUs)).toEqual([1_000_000, 2_000_000]);
        const moved = noteOf(applyOp(project, { op: "retime", id, by: 3 }));
        expect(moved.words).toEqual([{ fromUs: 4_200_000, toUs: 4_600_000 }]);
        expect(moved.track?.[0].atUs).toBe(4_000_000);
        expect(noteOf(applyOp(project, { op: "retime", id, to: 2.5 })).words).toEqual(noteOf(project).words);
        expect(noteOf(applyOp(project, { op: "duplicate", id })).words?.[0].fromUs).toBe(2_200_000);
        expect(noteOf(applyOp(project, { op: "setText", id, x: 0.3 })).track).toBeUndefined();
    });

    test("none takes a field away, and a look that nothing uses is not saved", () => {
        const project = applyOp(whole(), {
            op: "text",
            from: 1,
            to: 2,
            text: "Ahoj",
            look: "outline",
            color: "#30D158",
        });
        const { id } = noteOf(project);
        const plain = applyOp(project, { op: "setText", id, look: "none", color: "none" });
        expect(noteOf(plain).look).toBeUndefined();
        expect(noteOf(plain).color).toBeUndefined();
        expect(withoutUnusedLooks(plain).looks).toBeUndefined();
        expect(withoutUnusedLooks(project).looks).toEqual(project.looks);
    });

    test("a note is a text with a look: its bar, its rows and its origin are saved with the edit", () => {
        const project = applyOp(whole(), {
            op: "text",
            from: 1,
            to: 4,
            text: "alice\nJust Chatting",
            look: "bar-plate",
        });
        const from = { style: "bar-plate", revision: 3 };
        const look = textLookSchema.parse({ ...project.looks?.["bar-plate"], from });
        const own = { ...project, looks: { "bar-plate": look } };
        const loaded = parseProject(SafeJSON.stringify(own), "/x/clip.edit.json");
        expect(loaded.looks?.["bar-plate"]).toEqual(look);
        expect(loaded.looks?.["bar-plate"]).toMatchObject({ from, rows: libraryLook("bar-plate")?.rows });
        expect(parseProject(projectFileText(loaded), "/x/clip.edit.json")).toEqual(loaded);
    });

    test("a look from before notes reads as it was written, without a new key", () => {
        const look = textLookSchema.parse({ box: { color: "#101010" } });
        expect(Object.keys(look)).not.toContain("rows");
        expect(Object.keys(look)).not.toContain("from");
        expect(Object.keys(look.box ?? {}).filter((key) => ["bar", "come", "leave"].includes(key))).toEqual([]);
    });

    test("the edit's own version of a look wins over the library", () => {
        const own = { type: { font: "rubik" }, fill: { color: "#00FFAA" } };
        const defined = applyOp(whole(), { op: "look", id: "outline", look: textLookSchema.parse(own) });
        const project = applyOp(defined, { op: "text", from: 1, to: 2, text: "Ahoj", look: "outline" });
        expect(project.looks?.outline).toMatchObject(own);
    });
});

/** Relative luminance and contrast of WCAG 2.2. */
function light(color: string): number {
    const part = (at: number) => {
        const value = Number.parseInt(color.slice(at, at + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
}

const contrast = (a: string, b: string) => {
    const [high, low] = [light(a), light(b)].sort((one, other) => other - one);
    return (high + 0.05) / (low + 0.05);
};

/** What the letters stand on by the look itself: its inner outline, else its dense box. */
function groundOf(look: TextLook): string | undefined {
    return look.outline[0]?.color ?? (look.box && look.box.opacity >= 0.6 ? look.box.color : undefined);
}

describe("the library", () => {
    const looks = ALL_LOOKS.map((row) => ({ ...row, look: libraryLook(row.id) ?? textLookSchema.parse({}) }));

    test("it has at least 24 looks in every group, and each has a name of its own", () => {
        expect(looks.length).toBeGreaterThanOrEqual(24);
        expect(new Set(looks.map((row) => row.id)).size).toBe(looks.length);
        expect(new Set(looks.map((row) => row.title)).size).toBe(looks.length);
        expect(new Set(looks.map((row) => row.group))).toEqual(new Set(LOOK_GROUPS));
    });

    test("notes are looks of their own: no caption and no text takes one by itself", () => {
        const notes = looksFor("note").map((row) => row.id);
        expect(notes).toEqual([
            "bar-plate",
            "strip",
            "plain-line",
            "pill-tag",
            "duo-plates",
            "frame-box",
            "ticket",
            "handwritten",
        ]);
        expect(LOOKS.filter((row) => notes.includes(row.id))).toEqual([]);
        expect(looksFor("caption")).toEqual([...LOOKS]);
    });

    test("every row of a note can be read on the paint behind it", () => {
        const weak = looks.flatMap(({ id, look }) =>
            (look.rows ?? []).flatMap((row) => {
                const ground = row.box?.color ?? groundOf(look);
                const fill = row.fill?.color ?? look.fill.color;
                return ground && contrast(fill, ground) < 4.5 ? [`${id}: ${fill} on ${ground}`] : [];
            })
        );
        expect(weak).toEqual([]);
    });

    test("every colour of the letters can be read on the edge or the box that the look itself has", () => {
        const weak = looks.flatMap(({ id, look }) => {
            const ground = groundOf(look);
            const own = [look.fill, ...look.speakers.map((color) => ({ color, to: undefined }))];
            const lit = [
                look.said?.box ? undefined : look.said?.fill,
                look.accent?.box ? undefined : look.accent?.fill,
            ];
            return ground
                ? [...own, ...lit]
                      .flatMap((paint) => (paint ? [paint.color, ...(paint.to ? [paint.to] : [])] : []))
                      // A gradient may end darker, as long as its larger part is clear.
                      .filter((color) => contrast(color, ground) < 2)
                      .map((color) => `${id}: ${color} on ${ground}`)
                : [];
        });
        expect(weak).toEqual([]);
    });

    test("each look names a font that is there, in a weight that is near", () => {
        for (const { id, look } of looks) {
            for (const row of look.rows ?? [{}]) {
                const type = { ...look.type, ...row };
                const font = textFont(type);
                expect({ id, family: font.family }).toEqual({ id, family: type.font });
                expect({ id, far: Math.abs(font.weight - type.weight) <= 100 }).toEqual({ id, far: true });
            }
        }
    });
});

describe("the layout of a card", () => {
    const outline = libraryLook("outline") ?? textLookSchema.parse({});
    const set = (text: string, look = outline, wrapPx = 600) => layoutCard({ text, look, px: 90, wrapPx });
    const lines = (layout: ReturnType<typeof set>) =>
        layout.lines.map((_, line) =>
            layout.words
                .filter((word) => word.line === line)
                .map((word) => word.text)
                .join(" ")
        );

    test("the file that the Swift test reads is what this module works out", () => {
        // JSON keeps no undefined, so both sides go through it.
        expect(SafeJSON.parse(SafeJSON.stringify(textLayoutCases()))).toEqual(cases);
    });

    test("every font has room for the accents above its capitals", () => {
        for (const font of TEXT_FONTS) {
            const look = textLookSchema.parse({
                type: { font: font.family, weight: font.weight, italic: font.italic },
            });
            const plain = set("H", look).lines[0].up;
            const accented = set("Ř", look).lines[0].up;
            // The pixel font draws the accent inside the height of its capitals.
            expect({ font: font.family, room: accented >= plain }).toEqual({ font: font.family, room: true });
            expect(accented).toBeGreaterThanOrEqual(font.top("Ř") * 90 - 0.01);
        }
    });

    test("two lines never touch, also with an accent under a letter that hangs down", () => {
        const [first, second] = set("gygygy ŘŽÚŮŘŽ").lines;
        expect(second.baseline - first.baseline).toBeGreaterThanOrEqual(first.down + second.up);
    });

    test("a letter alone goes to the next line with its word, and lines are even", () => {
        expect(lines(set("šli jsme s kamarádem domů", outline, 760))).toEqual(["šli jsme", "s kamarádem", "domů"]);
        expect(lines(set("jeden dva tři čtyři", outline, 700))).toEqual(["jeden dva", "tři čtyři"]);
        // As few lines as fit, none of them much shorter than the others, and "na" goes with the word after it.
        expect(lines(set("co říkáš na mýho rebela, vole?", outline, 640))).toEqual([
            "co říkáš",
            "na mýho",
            "rebela, vole?",
        ]);
    });

    test("a word longer than the line becomes smaller and stays whole", () => {
        const long = set("nejneobhospodařovávatelnějšími");
        expect(long.lines).toHaveLength(1);
        expect(long.box.right - long.box.left).toBeLessThanOrEqual(600 + 1);
        expect(long.px).toBeLessThan(90);
    });

    test("the outline and the edge of a box have their room inside the width, too", () => {
        const word = "nejneobhospodařovávatelnějšími";
        const rimmed = textLookSchema.parse({ outline: [{ color: "#000000", width: 0.4 }] });
        const edged = textLookSchema.parse({
            box: { color: "#000000", padX: 0.1, edge: { color: "#FFFFFF", width: 0.2 } },
        });

        for (const look of [rimmed, edged]) {
            const { box } = set(word, look);
            expect(box.right - box.left).toBeLessThanOrEqual(600 + 0.01);
        }
    });

    test("an outline alone never breaks a line that fits, and has its room all the same", () => {
        const text = "Bereš auto";
        const rimmed = textLookSchema.parse({ outline: [{ color: "#000000", width: 0.1 }] });
        // The block is as wide as the letters, so there is no room left for an outline.
        const blockOf = (look: typeof rimmed) => set(text, look, 2000).lines[0].width + 1;
        const wrapPx = blockOf(rimmed);
        const card = set(text, rimmed, wrapPx);
        expect(lines(card)).toEqual([text]);
        expect(card.px).toBeLessThan(90);
        expect(card.px).toBeGreaterThan(90 * 0.95);
        expect(card.box.right - card.box.left).toBeLessThanOrEqual(wrapPx + 0.01);

        const heavy = textLookSchema.parse({ outline: [{ color: "#000000", width: 0.4 }] });
        expect(lines(set(text, heavy, blockOf(heavy)))).toEqual(["Bereš", "auto"]);
    });

    test("no look breaks a word or lets a line leave its block, however large the letters are", () => {
        for (const { id } of LOOKS) {
            for (const text of ["se na to podivejte", "nejneobhospodařovávatelnějšími", "Trojúhelníkem nastupuješ"]) {
                for (const px of [54, 105, 162]) {
                    const card = layoutCard({ text, look: libraryLook(id) ?? outline, px, wrapPx: 670 });
                    const words = card.words.map((word) => word.text.toLocaleLowerCase("cs"));
                    const widest = Math.max(...card.lines.map((line) => line.width));
                    expect({ id, words, fits: widest <= 671 }).toEqual({
                        id,
                        words: text.toLocaleLowerCase("cs").split(" "),
                        fits: true,
                    });
                }
            }
        }
    });

    test("a line keeps room for its widest word at its largest, and a box of a word touches no other word", () => {
        const punch = libraryLook("yellow-punch") ?? outline;
        const card = layoutCard({ text: "Jen klidná projížďka", look: punch, px: 67, wrapPx: 972 });
        const [line] = card.lines;
        const [first, last] = [card.words[0], card.words[card.words.length - 1]];
        const grows = Math.max(...card.words.map((word) => word.width)) * ((punch.said?.size ?? 1) - 1);
        expect(first.x - line.left).toBeCloseTo(grows / 2, 3);
        expect(line.left + line.width - last.x - last.width).toBeCloseTo(grows / 2, 3);
        expect(line.width).toBeLessThanOrEqual(972);

        for (const id of ["jumping-box", "race"]) {
            const look = libraryLook(id) ?? outline;
            const [a, b] = layoutCard({ text: "tak tohle", look, px: 67, wrapPx: 972 }).words;
            expect(b.x - a.x - a.width).toBeGreaterThan(67 * look.type.size * (look.said?.box?.padX ?? 1));
        }
    });

    test("a row changes its own line, also when that line is broken, and the last row goes on", () => {
        const look = textLookSchema.parse({
            type: { font: "inter", case: "upper" },
            rows: [{}, { size: 0.5, font: "poppins", case: "typed" }],
        });
        const card = set("alice\nhraje dnes\n\nod osmi", look);
        expect(lines(card)).toEqual(["ALICE", "hraje dnes", "od osmi"]);
        expect(card.lines.map((line) => line.row)).toEqual([0, 1, 2]);
        expect(card.words.map((word) => word.scale)).toEqual([1, 0.5, 0.5, 0.5, 0.5]);
        expect(card.lines[1].up).toBeCloseTo(textFont({ ...look.type, font: "poppins" }).top("j") * 45, 3);
        expect(rowOf(look, 7)).toEqual(look.rows?.[1]);
        const broken = set("alice\nhraje dnes od osmi hodin večer", look, 260);
        expect(new Set(broken.words.slice(1).map((word) => word.scale))).toEqual(new Set([0.5]));
        expect(broken.lines.length).toBeGreaterThan(2);
    });

    test("a bar takes its room on its own side only, and a line has so much less of it", () => {
        const plate = { around: "text", color: "#101010", padX: 0.4, padY: 0.3 } as const;
        const without = set("alice", textLookSchema.parse({ box: plate })).box;

        for (const side of ["left", "right", "top", "bottom"] as const) {
            const look = textLookSchema.parse({ box: { ...plate, bar: { side, color: "#FFFFFF", width: 0.5 } } });
            const { box } = set("alice", look);
            const grown = {
                left: without.left - box.left,
                right: box.right - without.right,
                top: without.top - box.top,
                bottom: box.bottom - without.bottom,
            };
            const room = { left: 0, right: 0, top: 0, bottom: 0, [side]: 45 };

            for (const at of ["left", "right", "top", "bottom"] as const) {
                expect(grown[at]).toBeCloseTo(room[at], 6);
            }

            // A note at the left edge of its block starts there with its bar.
            const note = {
                text: "alice",
                look,
                size: 0.1,
                x: 0.5,
                y: 0.5,
                block: { width: 0.8, align: "left" as const },
            };
            expect(cardBox(note, { width: 1000, height: 1000 }).left).toBeCloseTo(100, 6);
        }

        const wide = textLookSchema.parse({ box: { ...plate, bar: { side: "right", color: "#FFFFFF", width: 0.6 } } });
        const long = set("nejneobhospodařovávatelnějšími", wide).box;
        expect(long.right - long.left).toBeLessThanOrEqual(600.01);
    });

    test("rows with a box each stand on each other without a gap", () => {
        const strip = libraryLook("strip") ?? outline;
        const [first, second] = set("alice\nhraje dnes", strip).lines;
        const pad = 2 * (strip.box?.padY ?? 0) * 90;
        expect(second.baseline - second.up - first.baseline - first.down).toBeCloseTo(pad, 6);
    });

    test("a tower has a line for each word and joins the ones that are too short", () => {
        const tower = libraryLook("tower") ?? outline;
        expect(lines(set("to je hustý", tower))).toEqual(["TO JE", "HUSTÝ"]);
        expect(lines(set("fakt nemožný", tower))).toEqual(["FAKT", "NEMOŽNÝ"]);
    });
});

test("the app is held to every value of a look (bun scripts/recorder/write-look-fields.ts writes the list)", () => {
    expect(textLookFields()).toEqual(fields as ReturnType<typeof textLookFields>);
});
