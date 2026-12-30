import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { table } from "./clips-bench";
import { failedNow, picksOf } from "./clips-screens.data";
import { CHAPTERS, type Run, STEPS } from "./clips-screens.steps";

const FACE = join(import.meta.dir, "../../src/macos/GenesisTools/Sources/Parts/Clips/Window/ClipsWindowFace.swift");

/** The flags that the window reads, taken from its parser. */
function known(): Set<string> {
    return new Set([...readFileSync(FACE, "utf8").matchAll(/case "(--[a-z-]+)"/g)].map((match) => match[1]));
}

const runs: Run[] = STEPS.flatMap((step) => ("runs" in step ? step.runs : []));

describe("the table of the bench", () => {
    test("shows the other side of a scenario that this side skipped or does not have", () => {
        const row = {
            steps: 1,
            p50: 1,
            p95: 5,
            max: 8,
            over33: 0,
            passP50: 7.5,
            passMax: 9,
            passCpuP50: 6,
            bodiesPerStep: 1,
        };
        const here = new Map([["open", "skipped: no clip"]]);
        const there = new Map([
            ["open", row],
            ["scroll", row],
        ]);
        const text = table(here, there);
        expect(text.match(/7\.5/g)).toHaveLength(2);
        expect(text).toContain("scroll");
    });
});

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

describe("a run of some clips screens", () => {
    test("answers only for the steps that it took", () => {
        const entries = [
            { id: "old", ok: false },
            { id: "now", ok: false },
            { id: "left", ok: false, skipped: true },
        ];
        expect(failedNow(entries, new Set(["now", "left"])).map((entry) => entry.id)).toEqual(["now"]);
        expect(failedNow(entries, new Set(["left"]))).toEqual([]);
    });

    test("passes over a video that has no list yet", () => {
        const home = mkdtempSync(join(tmpdir(), "screens-home-"));
        const videos = join(home, ".genesis-tools", "clips", "compilations");
        mkdirSync(join(videos, "a-unmade"), { recursive: true });
        mkdirSync(join(videos, "b-made"));
        writeFileSync(join(videos, "b-made", "compilation.json"), '{"entries":[]}');
        expect(picksOf({ home }).get("videoBoard")).toBe("open:b-made");
    });
});
