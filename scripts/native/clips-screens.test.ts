import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHAPTERS, type Run, STEPS } from "./clips-screens.steps";

const FACE = join(import.meta.dir, "../../src/macos/GenesisTools/Sources/Parts/Clips/Window/ClipsWindowFace.swift");

/** The flags that the window reads, taken from its parser. */
function known(): Set<string> {
    return new Set([...readFileSync(FACE, "utf8").matchAll(/case "(--[a-z-]+)"/g)].map((match) => match[1]));
}

const runs: Run[] = STEPS.flatMap((step) => ("runs" in step ? step.runs : []));

describe("the list of clips screens", () => {
    test("each step has its own id", () => {
        const ids = STEPS.map((step) => step.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    test("each chapter has a title, its steps stand together and no step names another one", () => {
        const order = CHAPTERS.map((chapter) => chapter.id);
        expect(CHAPTERS.every((chapter) => chapter.title.length > 0)).toBe(true);
        const used = STEPS.map((step) => order.indexOf(step.chapter));
        expect(used).not.toContain(-1);
        expect(used).toEqual([...used].sort((a, b) => a - b));
        expect(new Set(used).size).toBe(order.length);
    });

    test("the app knows each argument", () => {
        const flags = known();
        const unknown = runs.flatMap((run) => run.args.filter((arg) => arg.startsWith("--") && !flags.has(arg)));
        expect(flags.has("--snapshot")).toBe(true);
        expect(unknown).toEqual([]);
    });

    test("a run without real clips never needs a placeholder of the home", () => {
        const placeholders = runs
            .filter((run) => run.from !== "home")
            .flatMap((run) => run.args.filter((arg) => /^\{(?!movie\}|file:|drawn\})/.test(arg)));
        expect(placeholders).toEqual([]);
    });
});
