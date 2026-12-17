import { describe, expect, test } from "bun:test";
import { parseItemRef, parseVariableNames, renameVariables, rewriteFreeImports } from "./arc-add";

const FOUNDATION =
    ":root { --accent: red; --accent-strong: blue; --arc-gradient: none; --font-display: var(--font-geist, x); }";
const NAMES = parseVariableNames(FOUNDATION);

describe("arc-add", () => {
    test("reads every declared and read name, longest first, and skips names already in the arc- namespace", () => {
        expect(NAMES).toEqual(["accent-strong", "font-display", "font-geist", "accent"]);
    });

    test("renames each Arc variable once, whole names only", () => {
        const css =
            ".a { color: var(--accent-strong); border-color: var(--accent); background: var(--arc-gradient); } .b--accent {}";
        const once = renameVariables(css, NAMES, false).content;
        expect(once).toBe(
            ".a { color: var(--arc-accent-strong); border-color: var(--arc-accent); background: var(--arc-gradient); } .b--accent {}"
        );
        expect(renameVariables(once, NAMES, false).content).toBe(once);
    });

    test("in a script file a one-word name is renamed only where a CSS variable can stand", () => {
        const source = 'const style = { "--accent": 1, color: "var(--accent)" };\nlet accent = 2;\n--accent;\n';
        const result = renameVariables(source, NAMES, true);
        expect(result.content).toBe(
            'const style = { "--arc-accent": 1, color: "var(--arc-accent)" };\nlet accent = 2;\n--accent;\n'
        );
        expect(result.skipped).toEqual(["--accent"]);
    });

    test("a Pro file imports a free file through @ui/arc and keeps its own files relative", () => {
        const free = new Set(["lib/motion-tokens.ts"]);
        const source = [
            'import { motionTokens } from "../../lib/motion-tokens";',
            'import { person } from "../../lib/media";',
            'import styles from "./gantt.module.css";',
        ].join("\n");
        expect(rewriteFreeImports(source, "blocks/gantt/gantt.tsx", (place) => free.has(place))).toBe(
            [
                'import { motionTokens } from "@ui/arc/lib/motion-tokens";',
                'import { person } from "../../lib/media";',
                'import styles from "./gantt.module.css";',
            ].join("\n")
        );
    });

    test("only uiarc.dev items are accepted as registry references", () => {
        expect(parseItemRef("https://uiarc.dev/r/pro/undo-toast.json")).toEqual({ name: "undo-toast", pro: true });
        expect(parseItemRef("@uiarc/button")).toEqual({ name: "button", pro: false });
        expect(() => parseItemRef("button")).toThrow();
        expect(() => parseItemRef("https://example.com/r/button.json")).toThrow();
    });
});
