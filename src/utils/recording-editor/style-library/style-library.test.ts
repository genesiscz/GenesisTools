import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import * as genesisApp from "@genesiscz/utils/macos/genesis-app";
import { listBatches } from "@genesiscz/utils/rm";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import * as locks from "@genesiscz/utils/storage/under-lock";
import { applyOp, type EditProject, editProjectSchema, wholeProject } from "../project";
import { textFont } from "../text-fonts";
import { measureFont } from "../text-fonts/measure";
import { layoutCard } from "../text-layout";
import { textLookSchema } from "../text-look";
import { addFont, listOwnFonts, removeFont } from "./fonts";
import { styleHandlers } from "./methods";
import { drawPictures, picturePathOf, type Render, stylePictures } from "./pictures";
import {
    adoptLegacy,
    copyStyle,
    exportStyle,
    forgetStyle,
    getStyle,
    importStyle,
    listStyles,
    lookForEdit,
    restoreStyle,
    saveStyle,
    styleFontWarnings,
} from "./store";

const home = () => mkdtempSync(join(tmpdir(), "styles-"));
const before = env.get("GENESIS_TOOLS_HOME");
const look = (color: string) => ({ type: { font: "poppins" as const }, fill: { color, angle: 90 } });
const own = () => listStyles().filter((style) => style.owner === "own");
const colorOf = (id: string) => {
    const style = getStyle(id);
    return style?.kind === "text" && "color" in style.look.fill ? style.look.fill.color : null;
};

beforeEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home());
});

afterAll(() => {
    if (before === undefined) {
        env.testing.unset("GENESIS_TOOLS_HOME");
        return;
    }

    env.testing.set("GENESIS_TOOLS_HOME", before);
});

describe("style library", () => {
    it("plays a saved transition on another edit and leaves both as they are when it is forgotten", () => {
        const source = { video: "/none.mp4", durationUs: 10_000_000, width: 1920, height: 1080 };
        const twoClips = () =>
            applyOp(applyOp(wholeProject(source), { op: "split", at: 4 }), { op: "cut", from: 4, to: 5 });
        const style = saveStyle({
            kind: "transition",
            title: "Slow push",
            transition: { ms: 900, out: { shiftX: [0, -1] }, in: { shiftX: [1, 0] } },
        });
        const use = (project: EditProject) => {
            if (style.kind !== "transition") {
                throw new Error("not a transition");
            }

            const look = { ...style.transition, from: { style: style.id, revision: style.revision } };
            return applyOp(project, { op: "transition", clip: project.clips[1]?.id ?? "", look });
        };
        const first = use(twoClips());
        const second = use(twoClips());
        expect(forgetStyle(style.id)).toBe(true);

        for (const project of [first, second]) {
            const saved = editProjectSchema.parse(project).transitions?.looks ?? {};
            expect(Object.values(saved).find((look) => look.from?.style === style.id)?.ms).toBe(900);
        }
    });

    it("keeps both of two titles that make the same id, and replaces only the same title", () => {
        const first = saveStyle({ kind: "text", title: "Green!", look: look("#00FF00") });
        const second = saveStyle({ kind: "text", title: "green", look: look("#FF0000") });
        expect([first.id, second.id]).toEqual(["my-green", "my-green-2"]);
        expect(colorOf(first.id)).toBe("#00FF00");

        const again = saveStyle({ kind: "text", title: "green", look: look("#0000FF") });
        expect([again.id, again.revision]).toEqual(["my-green-2", 2]);
        expect(own().map((style) => style.title)).toEqual(["Green!", "green"]);
    });

    it("raises the revision at each save and brings an old look back as a new one", () => {
        saveStyle({ kind: "text", title: "Green", look: look("#00FF00") });
        expect(saveStyle({ kind: "text", title: "Green", look: look("#FF0000") }).revision).toBe(2);

        expect(restoreStyle("my-green", 1).revision).toBe(3);
        expect(colorOf("my-green")).toBe("#00FF00");
        expect(() => restoreStyle("my-green", 9)).toThrow("Kept are 1, 2.");
    });

    it("keeps a forgotten style restorable", () => {
        saveStyle({ kind: "text", title: "Green", look: look("#00FF00") });

        expect(forgetStyle("my-green")).toBe(true);
        expect(forgetStyle("my-green")).toBe(false);
        expect(restoreStyle("my-green", 1).revision).toBe(2);
    });

    it("refuses to change a built-in row and copies it instead", () => {
        const [first] = listStyles({ kind: "transition" });

        expect(() => saveStyle({ kind: "transition", id: first.id, title: "x", transition: { ms: 100 } })).toThrow(
            "built in"
        );
        const copy = copyStyle("crossfade", "Slow fade");
        expect(copyStyle("crossfade", "Slow fade").id).toBe(`${copy.id}-2`);
        expect(copy.basedOn).toEqual({ id: "crossfade", revision: 1 });
    });

    it("names the note rows for notes and gives an edit a copy that says where it came from", () => {
        const notes = listStyles({ use: "note" }).map((style) => style.id);
        expect(notes).toEqual(expect.arrayContaining(["bar-plate", "strip", "plain-line"]));

        const saved = saveStyle({ kind: "text", title: "Green", look: look("#00FF00") });
        expect(saved.kind === "text" && lookForEdit(saved).from).toEqual({ style: "my-green", revision: 1 });
    });

    it("gives a note style only to notes", () => {
        saveStyle({ kind: "text", title: "Plate", uses: ["note"], look: look("#000000") });

        expect(listStyles({ use: "note" }).map((style) => style.id)).toContain("my-plate");
        expect(listStyles({ use: "caption" }).map((style) => style.id)).not.toContain("my-plate");
    });

    it("draws a style with a word of a person once, and a note keeps its two lines", async () => {
        const orders: string[][] = [];
        const render = async (path: string) => {
            const order: { items: Array<{ text: string; out: string }> } = SafeJSON.parse(readFileSync(path, "utf8"), {
                strict: true,
            });
            orders.push(order.items.map((item) => item.text));

            for (const { out } of order.items) {
                writeFileSync(out, "");
            }
        };
        const ask = (word?: string) =>
            stylePictures({ ids: ["candy", "bar-plate"], render, signal: new AbortController().signal, word });

        const fixed = await ask();
        const own = await ask("hurá");
        expect(await ask("hurá")).toEqual(own);
        expect(orders).toEqual([["Můžeš", "Alice\nstreamer-a"], ["hurá"]]);
        expect(own["bar-plate"]).toBe(fixed["bar-plate"]);
        await ask("zítra");
        expect([fixed.candy, own.candy].map((path) => existsSync(path))).toEqual([true, true]);
    });

    it('gives no style the name "none", which is what takes a look away', () => {
        expect(() => saveStyle({ id: "none", kind: "text", title: "Green", look: look("#00FF00") })).toThrow(/none/);
    });

    it("takes over the rows of the older library once, and not a forgotten one again", () => {
        const legacy = [
            { id: "my-old", title: "Old", look: textLookSchema.parse({ ...look("#123456"), title: "Old" }) },
        ];

        expect(adoptLegacy(legacy)).toBe(1);
        expect(adoptLegacy(legacy)).toBe(0);
        forgetStyle("my-old");
        expect(adoptLegacy(legacy)).toBe(0);
        expect(own()).toEqual([]);
    });

    it("loads a saved file and writes it again unchanged", () => {
        saveStyle({ kind: "text", title: "Green", look: look("#00FF00") });
        const path = toolDataDir("styles", "library.json");
        const before = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

        adoptLegacy([]);
        expect(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })).toEqual(before);
    });

    it("carries a style to another Mac in a file without replacing anything", () => {
        saveStyle({ kind: "text", title: "Green", look: look("#00FF00") });
        const file = join(home(), "green.json");
        exportStyle("my-green", file);

        expect(existsSync(file)).toBe(true);
        expect(importStyle(file).id).toBe("my-green-2");
        writeFileSync(file, "{}");
        expect(() => importStyle(file)).toThrow();
    });

    /** Writes each picture that an order asks for, as the app does. */
    const writes: Render = async (path) => {
        const order: { items: Array<{ out: string }> } = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

        for (const { out } of order.items) {
            writeFileSync(out, "");
        }
    };
    const never = () => new AbortController().signal;

    it("names the picture that it wrote, also when its font changes while it is drawn", async () => {
        addFont({ path: fontFile("a.ttf"), licence: "OFL", title: "Alice Hand" });
        const style = saveStyle({ kind: "text", title: "Mine", look: { type: { font: "own-alice-hand" } } });
        const render: Render = async (path, signal) => {
            await writes(path, signal);
            removeFont("own-alice-hand");
        };
        const named = await stylePictures({ ids: [style.id], render, signal: never() });

        expect(existsSync(named[style.id] ?? "")).toBe(true);
    });

    it("says at a restore that a font of that revision is gone", async () => {
        addFont({ path: fontFile("a.ttf"), licence: "OFL", title: "Alice Hand" });
        const first = saveStyle({ kind: "text", title: "Mine", look: { type: { font: "own-alice-hand" } } });
        saveStyle({ id: first.id, kind: "text", title: "Mine", look: look("#00FF00") });
        removeFont("own-alice-hand");
        const handlers = styleHandlers({ render: writes, signalOf: never });
        const answer = await handlers["styles.restore"]({ id: first.id, revision: first.revision }, undefined);

        expect(answer).toMatchObject({
            warnings: ['The font "Alice Hand" is not on this Mac. Inter takes its place.'],
        });
    });

    it("ends the drawing of pictures when the request is cancelled, and keeps no half picture", async () => {
        const started: AbortSignal[] = [];
        const handlers = styleHandlers({
            render: async (path, signal) => {
                await writes(path, signal);
                started.push(signal);
                await new Promise((_done, fail) => signal.addEventListener("abort", () => fail(signal.reason)));
            },
            signalOf: (context: { signal: AbortSignal }) => context.signal,
        });

        for (const ask of [
            (context: { signal: AbortSignal }) => handlers["styles.pictures"]({ ids: ["candy"] }, context),
            (context: { signal: AbortSignal }) => handlers["styles.preview"]({ id: "candy", text: "Alice" }, context),
        ]) {
            const request = new AbortController();
            const asked = ask({ signal: request.signal });
            await Bun.sleep(10);
            request.abort(new Error("cancelled"));
            await expect(asked).rejects.toThrow("cancelled");
        }

        expect(started.map((signal) => signal.aborted)).toEqual([true, true]);
        expect(readdirSync(toolDataDir("styles", "pictures")).filter((name) => name !== "words")).toEqual([]);
    });

    it("returns only pictures that are there, also when the request asks for more words than are kept", async () => {
        const drawings = Array.from({ length: 302 }, (_, n) => ({
            look: textLookSchema.parse({ ...look("#000000"), title: `Look ${n}` }),
            word: "zítra",
        }));
        const order: string[] = [];
        await drawPictures(
            drawings,
            async (path, signal) => {
                await writes(path, signal);
                order.push(path);
            },
            never()
        );

        expect(readdirSync(toolDataDir("styles", "pictures", "words"))).toHaveLength(302);
        expect(order).toHaveLength(1);
    });

    it("names the pictures after the app that the request began with", async () => {
        let mark = "old";
        const drawing = spyOn(genesisApp, "installedAppDrawing").mockImplementation(() => mark);

        try {
            const pictures = await stylePictures({
                ids: ["candy"],
                render: async (path, signal) => {
                    await writes(path, signal);
                    mark = "new";
                },
                signal: never(),
            });

            expect(pictures.candy).toEndWith("-old.png");
            expect(existsSync(pictures.candy ?? "")).toBe(true);
        } finally {
            drawing.mockRestore();
        }
    });

    it("moves the pictures of looks that are gone to the trash", async () => {
        const gone = { look: textLookSchema.parse({ ...look("#010101"), title: "Gone" }) };
        const drawNext = (color: string) =>
            drawPictures([{ look: textLookSchema.parse({ ...look(color), title: "Next" }) }], writes, never());
        const moved = () => listBatches().flatMap((batch) => batch.items.map((item) => item.rule));
        await drawPictures([gone], writes, never());
        await drawNext("#020202");
        // Another request may have answered with it a moment ago, so a new picture stays a while.
        expect(existsSync(picturePathOf(gone))).toBe(true);
        expect(moved()).not.toContain("style-pictures");

        const longAgo = new Date(Date.now() - 3_600_000);
        utimesSync(picturePathOf(gone), longAgo, longAgo);
        await drawNext("#030303");
        expect(existsSync(picturePathOf(gone))).toBe(false);
        expect(moved()).toContain("style-pictures");
    });

    it("gives an import its own id when another process takes one just before the write", () => {
        saveStyle({ kind: "text", title: "Green", look: look("#00FF00") });
        const path = join(home(), "green.json");
        exportStyle("my-green", path);
        forgetStyle("my-green");

        const lock = locks.underLock;
        const other = spyOn(locks, "underLock").mockImplementationOnce((file, work) => {
            saveStyle({ kind: "text", title: "Green", look: look("#FF0000") });
            return lock(file, work);
        });

        try {
            expect(importStyle(path).id).toBe("my-green-2");
            expect(colorOf("my-green")).toBe("#FF0000");
        } finally {
            other.mockRestore();
        }
    });
});

/** A bundled font under another name stands for one that a person bought. */
const fontFile = (name: string) => {
    const path = join(home(), name);
    copyFileSync(join(import.meta.dir, "../text-fonts/paytone-one/PaytoneOne-Regular.ttf"), path);
    return path;
};
const widthIn = (font: string) =>
    layoutCard({
        text: "Hello there",
        look: textLookSchema.parse({ type: { font } }),
        px: 100,
        wrapPx: 4000,
    }).lines[0].width;

describe("own fonts", () => {
    it("sets a text with the letters of an added font, and says its name once it is gone", () => {
        const added = addFont({ path: fontFile("Bought.ttf"), licence: "I bought it", title: "Alice Hand" });

        expect(added.font.family).toBe("own-alice-hand");
        expect(added.warnings).toEqual([]);
        expect(widthIn("own-alice-hand")).toBe(widthIn("paytone-one"));
        expect(widthIn("own-alice-hand")).not.toBe(widthIn("inter"));

        const style = saveStyle({ kind: "text", title: "Mine", look: { type: { font: "own-alice-hand" } } });
        expect(styleFontWarnings([style])).toEqual([]);
        const path = join(home(), "mine.json");
        exportStyle(style.id, path);
        expect(readFileSync(path, "utf8")).not.toContain(added.font.file);

        // Another Mac: no font, and the file names it.
        env.testing.set("GENESIS_TOOLS_HOME", home());
        const imported = importStyle(path);
        expect(styleFontWarnings([imported])).toEqual([
            'The font "Alice Hand" is not on this Mac. Inter takes its place.',
        ]);
        expect(widthIn("own-alice-hand")).toBe(widthIn("inter"));
        expect(textFont({ font: "own-alice-hand", weight: 800, italic: false }).family).toBe("inter");
    });

    it("takes a removed family out of the list, through the trash", () => {
        const { font } = addFont({ path: fontFile("a.ttf"), licence: "OFL", title: "Alice Hand" });

        expect(removeFont(font.family)).toBe(true);
        expect(removeFont(font.family)).toBe(false);
        expect(listOwnFonts()).toEqual([]);
        expect(existsSync(font.file)).toBe(false);
        expect(listBatches().flatMap((batch) => batch.items.map((item) => item.rule))).toContain("own-fonts");
        const style = saveStyle({ kind: "text", title: "Later", look: { type: { font: font.family } } });
        expect(styleFontWarnings([style])).toEqual([
            'The font "Alice Hand" is not on this Mac. Inter takes its place.',
        ]);
    });

    it("refuses what it cannot measure and an empty licence, and leaves nothing behind", () => {
        const text = join(home(), "note.ttf");
        writeFileSync(text, "this is no font at all, only some words");

        expect(() => addFont({ path: text, licence: "mine" })).toThrow("no TrueType or OpenType font file");
        expect(() => addFont({ path: fontFile("b.ttf"), licence: "  " })).toThrow("which licence");
        expect(listOwnFonts()).toEqual([]);
        expect(existsSync(toolDataDir("styles", "fonts"))).toBe(false);
    });
});

/** A bundled font whose character map is replaced by one table of format 12 with these groups: from, to, first glyph. */
const withCharacters = (groups: ReadonlyArray<readonly [number, number, number]>): Uint8Array => {
    const font = readFileSync(join(import.meta.dir, "../text-fonts/paytone-one/PaytoneOne-Regular.ttf"));
    const at = Math.ceil(font.byteLength / 4) * 4;
    const bytes = new Uint8Array(at + 12 + 16 + 12 * groups.length);
    bytes.set(font);
    const view = new DataView(bytes.buffer);
    view.setUint16(at + 2, 1);
    view.setUint16(at + 4, 3);
    view.setUint16(at + 6, 10);
    view.setUint32(at + 8, 12);
    view.setUint16(at + 12, 12);
    view.setUint32(at + 24, groups.length);

    for (const [index, group] of groups.entries()) {
        for (const [field, value] of group.entries()) {
            view.setUint32(at + 28 + 12 * index + 4 * field, value);
        }
    }

    for (let entry = 12; entry < 12 + 16 * view.getUint16(4); entry += 16) {
        if (String.fromCharCode(...bytes.subarray(entry, entry + 4)) === "cmap") {
            view.setUint32(entry + 8, at);
        }
    }

    return bytes;
};

describe("the character map of a font", () => {
    it("counts a letter that it maps to no drawing as missing", () => {
        const result = measureFont(
            withCharacters([
                [0x0159, 0x0159, 0],
                [0x0161, 0x0161, 3],
            ])
        );

        expect(result.ok && [result.font.missing.includes("ř"), result.font.missing.includes("š")]).toEqual([
            true,
            false,
        ]);
    });

    it("refuses a table that names every code point again and again", () => {
        const everything = [0, 0x10ffff, 1] as const;
        const result = measureFont(withCharacters([everything, everything, everything, everything, everything]));

        expect(result).toMatchObject({ ok: false, refusal: "broken" });
    });
});
