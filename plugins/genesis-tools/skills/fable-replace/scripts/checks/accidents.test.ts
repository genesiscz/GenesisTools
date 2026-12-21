import { describe, expect, test } from "bun:test";
import { findAccidents } from "./accidents";
import type { CheckNote, PlannedFile } from "./types";

const notes = (before: string | null, after: string, file = "src/a.ts"): CheckNote[] => {
    const planned: PlannedFile = { file, abs: `/repo/${file}`, before, after };
    return findAccidents({ cwd: "/repo", files: [planned] });
};

const texts = (before: string | null, after: string, file?: string): string[] =>
    notes(before, after, file).map((note) => note.text);

const PARSE = ["/** Reads the config. */", "export function readConfig() {", "    return 1;", "}", ""].join("\n");
const HELPER = ["function helper() {", "    return 2;", "}", ""].join("\n");

describe("findAccidents: a doc comment that moved to another declaration", () => {
    test("reports a declaration that was inserted between the comment and its function", () => {
        const after = ["/** Reads the config. */", HELPER.trimEnd(), "export function readConfig() {", "}", ""].join(
            "\n"
        );
        const found = notes(PARSE, after);
        expect(found).toHaveLength(1);
        expect(found[0].file).toBe("src/a.ts");
        expect(found[0].line).toBe(1);
        expect(found[0].text).toContain("readConfig");
        expect(found[0].text).toContain("helper");
    });

    test("reports the same with CRLF, BOM and no final newline", () => {
        const before = `\uFEFF${PARSE.replaceAll("\n", "\r\n").trimEnd()}`;
        const after = `\uFEFF/** Reads the config. */\r\nconst x = 1;\r\nexport function readConfig() {}`;
        expect(texts(before, after)).toHaveLength(1);
    });

    test("reports a documented declaration inserted under an older comment", () => {
        const after = `/** Reads the config. */\n/**\n * Adds two.\n */\n${HELPER}\nexport function readConfig() {}\n`;
        expect(texts(PARSE, after)).toEqual(["the doc comment of readConfig now stands above helper"]);
    });

    test("reports an orphan above a declaration that was there before", () => {
        const before = `${PARSE}${HELPER}`;
        const after = `/** Reads the config. */\n${HELPER}`;
        expect(texts(before, after)).toHaveLength(1);
    });

    test("is silent for a near miss: the new declaration brings its own comment", () => {
        const after = `/** Adds one. */\n${HELPER}${PARSE}`;
        expect(texts(PARSE, after)).toEqual([]);
    });

    test("is silent for a changed comment", () => {
        const after = `/** Adds one. */\n${HELPER}export function readConfig() {}\n`;
        expect(texts(PARSE, after)).toEqual([]);
    });

    test("is silent for a rename, a changed body and a moved pair", () => {
        expect(texts(PARSE, PARSE.replaceAll("readConfig", "loadConfig"))).toEqual([]);
        expect(texts(PARSE, PARSE.replace("return 1", "return 3"))).toEqual([]);
        expect(texts(`${PARSE}${HELPER}`, `${HELPER}${PARSE}`)).toEqual([]);
    });

    test("is silent when decorators or a line comment sit between comment and declaration", () => {
        const before = "class A {\n    /** Runs. */\n    run() {}\n}\n";
        const after =
            "class A {\n    /** Runs. */\n    // biome-ignore x: y\n    @log({\n        a: 1,\n    })\n    run() {}\n}\n";
        expect(texts(before, after)).toEqual([]);
    });

    test("is silent for a comment that is not attached to a declaration", () => {
        const before = '/** File header. */\n\nimport { a } from "x";\n';
        expect(texts(before, `${before}${HELPER}`)).toEqual([]);
    });

    test("is silent for a comment written inside a string", () => {
        const before = 'const s = "/** Reads. */";\nfunction a() {}\n';
        expect(texts(before, 'const s = "/** Reads. */";\nfunction b() {}\n')).toEqual([]);
    });

    test("reads /// comments in Swift", () => {
        const before = "/// Draws.\nfunc draw() {}\n";
        const after = "/// Draws.\nfunc helper() {}\nfunc draw() {}\n";
        expect(texts(before, after, "a.swift")).toHaveLength(1);
    });
});

describe("findAccidents: leftovers in added lines", () => {
    test("a conflict marker", () => {
        const found = notes("a\n", "a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> other\n", "a.txt");
        expect(found.map((note) => note.line)).toEqual([2, 6]);
        expect(notes("x\n", "x\n=======\n", "a.ts")).toHaveLength(1);
    });

    test("near miss: a setext heading underline and a comparison line are no marker", () => {
        expect(texts("a\n", "a\nTitle\n=======\n", "README.md")).toEqual([]);
        expect(texts("", "const a = '<<<<<<< x';\n// >>>>>>> y\n")).toEqual([]);
    });

    test("a debugger statement", () => {
        expect(notes("a();\n", "a();\n    debugger;\n")[0].line).toBe(2);
        expect(texts(null, "if (x) { debugger }\n")).toHaveLength(1);
    });

    test("near miss: debugger in a string, a comment, a property or an old line", () => {
        expect(texts("", 'log("debugger;");\n// debugger;\nopts.debugger;\nconst o = { debugger: 1 };\n')).toEqual([]);
        expect(texts("debugger;\nconst a = 1;\n", "debugger;\nconst a = 2;\n")).toEqual([]);
        expect(texts("", "debugger;\n", "notes.md")).toEqual([]);
    });

    test(".only( in a test file", () => {
        expect(notes(null, 'test.only("a", () => {});\n', "src/a.test.ts")[0].line).toBe(1);
        expect(texts(null, 'describe.only("a", () => {});\nit.each([1]).only("b");\n', "src/a.spec.tsx")).toHaveLength(
            2
        );
    });

    test("near miss: .only( outside a test file, in a string, or on another object", () => {
        expect(texts(null, 'test.only("a", () => {});\n', "src/a.ts")).toEqual([]);
        expect(texts(null, 'const s = "it.only(";\nschema.only("x");\n', "src/a.test.ts")).toEqual([]);
    });

    test("an old .only that did not move is not reported", () => {
        const before = 'test.only("a", () => {});\n';
        expect(texts(before, `${before}expect(1).toBe(1);\n`, "a.test.ts")).toEqual([]);
    });
});

describe("findAccidents: ugly inputs", () => {
    test("an empty file, a new file and no change are quiet", () => {
        expect(notes("", "")).toEqual([]);
        expect(notes(null, "")).toEqual([]);
        expect(notes("debugger;\n", "debugger;\n")).toEqual([]);
    });

    test("added and moved lines agree with a longest common subsequence on random files", () => {
        let seed = 7;
        const random = (bound: number): number => {
            seed = (seed * 48271) % 2147483647;
            return seed % bound;
        };
        // Every line is a marker, so each added line is one note.
        const file = (): string[] => Array.from({ length: random(14) }, () => `>>>>>>> ${random(4)}`);
        const common = (a: string[], b: string[]): number => {
            const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
            for (let i = 1; i <= a.length; i++) {
                for (let j = 1; j <= b.length; j++) {
                    table[i][j] =
                        a[i - 1] === b[j - 1] ? table[i - 1][j - 1] + 1 : Math.max(table[i - 1][j], table[i][j - 1]);
                }
            }

            return table[a.length][b.length];
        };

        for (let round = 0; round < 400; round++) {
            const before = file();
            const after = file();
            const expected = after.join("\n") === before.join("\n") ? 0 : after.length - common(before, after);
            const got = notes(before.join("\n"), after.join("\n"), "a.txt").length;
            expect([round, got]).toEqual([round, expected]);
        }
    });

    test("a diff too large to compare is said, never passed as clean", () => {
        const before = Array.from({ length: 9000 }, (_, i) => `a${i}`).join("\n");
        const after = Array.from({ length: 9000 }, (_, i) => `b${i}`).join("\n");
        expect(texts(before, after)[0]).toContain("not checked");
    });
});
