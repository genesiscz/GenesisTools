import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { applyOp, type EditProject, editProjectSchema, wholeProject } from "../project";
import { textLookSchema } from "../text-look";
import { stylePictures } from "./pictures";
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
});
