import { describe, expect, test } from "bun:test";
import { applyOps } from "./edit-one-file";
import { editsFromJson } from "./report-json";
import type { Op } from "./types";

// A find that is right except for its white space, and what a refusal shows of the file when it is not.

const FILE = "/repo/src/a.ts";
const edit = (content: string, op: Op, file = FILE) => {
    const { content: after, results } = applyOps(content, [op], file);
    return { after, ...results[0] };
};

describe("a find that differs in white space only", () => {
    const BROKEN = "function go() {\n    return {\n        version: 1,\n        frames,\n    };\n}\n";

    test("it takes the one place, puts the text at its indentation, and warns with the line", () => {
        const { after, status, warning } = edit(BROKEN, {
            find: "return { version: 1, frames,",
            replace: "return { version: 2, frames,",
        });
        expect(status).toBe("OK");
        expect(after).toBe("function go() {\n    return { version: 2, frames,\n    };\n}\n");
        expect(warning).toContain("line 2-4: your find differs from the file in white space only");

        const deeper = edit("class A {\n    go() {\n        if (a) {\n            b();\n        }\n    }\n}\n", {
            find: "if (a) {\n    b();\n}\n",
            replace: "if (a) {\n    b();\n    c();\n}\n",
        });
        expect(deeper.after).toContain("        if (a) {\n            b();\n            c();\n        }\n    }\n");
    });

    test("spaces in front of a find that starts in the middle of a line do not go into the text", () => {
        const { after } = edit("call(a, b);\n", { find: "  a,b", replace: "  a, c" });
        expect(after).toBe("call(a, c);\n");
        expect(edit("call(a, b);\n", { find: "  a,b", replace: "x" }).status).toBe("MISS");
    });

    test("an exact find has no warning, and a line end is white space", () => {
        expect(edit(BROKEN, { find: "frames,", replace: "f," }).warning).toBeUndefined();
        expect(edit("a();\r\nb();\r\n", { find: "a();\nb();\n", replace: "a();\nc();\n" }).after).toBe(
            "a();\r\nc();\r\n"
        );
    });

    test("two places, a value in quotes, joined words and a file where white space has a meaning stay a miss", () => {
        expect(edit("f(a, b);\nf(a,b);\n", { find: "f( a, b );", replace: "x" }).status).toBe("MISS");
        expect(edit('log("a  b");\n', { find: 'log("a b");', replace: "x" }).status).toBe("MISS");
        expect(edit("constx = 1;\n", { find: "const x = 1;", replace: "x" }).status).toBe("MISS");
        for (const file of ["/repo/a.py", "/repo/a.yaml", "/repo/Makefile"]) {
            expect(edit("a:\n  b: 1\n", { find: "a:\n    b: 1", replace: "a:\n    b: 2" }, file).status).toBe("MISS");
        }
    });

    test("operators, strings around the find and the end of a line comment keep their white space", () => {
        expect(edit("const n = a++ + b;\n", { find: "const n = a + ++b;", replace: "x" }).status).toBe("MISS");
        expect(edit('const v = "hello  world";\n', { find: "hello world", replace: "x" }).status).toBe("MISS");
        expect(edit("run(`a\n   b`);\n", { find: "a\n b", replace: "x" }).status).toBe("MISS");
        expect(edit("go(); // see\nstop();\n", { find: "// see stop();", replace: "x" }).status).toBe("MISS");
        expect(edit('Use "a  b" here.\n', { find: 'Use "a b" here.', replace: "x" }, "/repo/a.md").status).toBe("MISS");
        expect(edit('Say "a\nb" now.\n', { find: 'Say "a b" now.', replace: "x" }, "/repo/a.md").status).toBe("OK");
        expect(edit("/**\n     * a\n     */\n", { find: "/**\n * a\n */", replace: "x" }).status).toBe("OK");
        expect(edit('let s = "a  b"\n', { find: "a b", replace: "x" }, "/repo/a.swift").status).toBe("MISS");
    });

    test("a re-run in a file with CR LF is said, not written as a change", () => {
        const result = edit("f(a,\r\n  b);\r\n", { find: "f( a,b );", replace: "f(a,\n  b);" });
        expect(result.status).toBe("MISS");
    });

    test("only a plain edit of one place is loose: a count, an optional op and a re-run are not", () => {
        expect(edit("f(a,\n  b);\n", { find: "f(a, b);", replace: "x", count: "all" }).status).toBe("MISS");
        expect(edit("f(a,\n  b);\n", { find: "f(a, b);", replace: "x", optional: true }).status).toBe("SKIP");
        expect(edit("f(a, b);\n", { find: "f(a,b);", replace: "f(a, b);" }).reason).toContain("already in the file");
    });
});

describe("a comment keeps its line end", () => {
    const miss = (content: string, find: string, file: string) =>
        edit(content, { find, replace: "x" }, `/repo/${file}`).status;

    test("comments that touch are each their own, in Swift and PHP", () => {
        const text = "/* note */\n// see\nstop();\n";
        for (const file of ["a.swift", "a.php", "a.ts"]) {
            expect(miss(text, "// see stop();", file)).toBe("MISS");
        }
        expect(miss("$a = <<<EOT\n# two  words\nEOT;\n", "# two words", "a.php")).toBe("MISS");
    });

    test("without a scanner a sign of a comment keeps the line ends beside it", () => {
        for (const file of ["a.go", "a.rs", "a.java", "a.c", "a.unknown"]) {
            expect(miss("// note stop();\n", "// note\nstop();", file)).toBe("MISS");
            expect(miss("// note\nstop();\n", "// note stop();", file)).toBe("MISS");
        }

        expect(miss("go # see\nstop\n", "# see stop", "a.sh")).toBe("MISS");
        expect(miss("go -- see\nstop\n", "-- see stop", "a.sql")).toBe("MISS");
        expect(miss("#define A 1\nint b;\n", "#define A 1 int b;", "a.c")).toBe("MISS");
    });

    test("a sign in a string, or one the language does not have, refuses nothing", () => {
        expect(miss('call("http://x", a,\n    b)\n', 'call("http://x", a, b)', "a.go")).toBe("OK");
        expect(miss("a {\n    width: var(--w);\n}\n", "width: var(--w); }", "a.css")).toBe("OK");
        expect(miss("#[derive(Debug)]\nstruct A;\n", "#[derive(Debug)] struct A;", "a.rs")).toBe("OK");
        expect(miss("RUN apt-get --yes \\\n  install\n", "--yes \\ install", "Dockerfile")).toBe("OK");
    });

    test("a string that goes on behind a backslash and CR LF keeps its white space", () => {
        expect(miss("const a = 'one \\\r\ntwo  words';\r\n", "two words", "a.ts")).toBe("MISS");
    });
});

describe("a refusal shows what stands there", () => {
    test("lines in the wrong order are marked, and a line repeated in a big file costs no quadratic copy", () => {
        const { reason } = edit("const a = 1;\nconst b = 2;\n", { find: "const b = 2;\nconst a = 1;", replace: "x" });
        expect(reason).toContain("> 1| const a = 1;\n> 2| const b = 2;");
        const started = performance.now();
        edit("same line here\n".repeat(29_000), { find: "not in the file\nsame line here", replace: "x" });
        expect(performance.now() - started).toBeLessThan(1500);
    });

    const CODE = [
        "function parseRow(line) {",
        "    const end = rest.search(/[;}]/);",
        "    if (end === -1) {",
        "        return null;",
        "    }",
        "",
        "    return line.slice(0, end);",
        "}",
        "",
        "const parseCell = (cell) => {",
        "    if (!cell) {",
        "        return null;",
        "    }",
        "};",
        "",
    ].join("\n");

    test("the lines of the place, with a mark on the ones that differ", () => {
        const { reason } = edit(CODE, {
            find: "    const end = rest.search(/[;]/);\n    if (end === -1) {\n        return null;",
            replace: "x",
        });
        expect(reason).toContain(
            "> 2|     const end = rest.search(/[;}]/);\n  3|     if (end === -1) {\n  4|         return null;"
        );
        // No whole line is left: the line with the most words in common.
        expect(edit(CODE, { find: "return line.slice(1, end - 1);", replace: "x" }).reason).toContain(
            "> 7|     return line.slice(0, end);"
        );
        expect(edit(CODE, { find: "zebra.crossing()", replace: "x" }).reason).toContain("Re-read the file");
    });

    test("the lines after a short find are no difference, and a chance copy of the new text is not taken for a re-run", () => {
        const sums = "    a += row.total * 22;\n}\n\n    b += row.total * 23;\n}\n";
        const { reason } = edit(sums, { find: "a = a + row.total * 22;", replace: "row.total * 23;" });
        expect(reason).toContain("The nearest text (> differs from your find):\n> 1|     a += row.total * 22;\n  2| }");
        expect(reason).toContain("The new text stands at line 4 already");
        expect(reason).not.toContain("Re-read");
    });

    test("a text that stands twice names each place with its function", () => {
        const { reason } = edit(CODE, { find: "return null;", replace: "x" });
        expect(reason).toContain(
            "line 4 (in parseRow), line 12 (in parseCell). Take one with at: <line>, or all with count: 2"
        );
    });

    test("a regex that takes far more lines than it writes is a warning, and one that takes few is none", () => {
        const long = `start\n${"x\n".repeat(60)}end\n`;
        expect(edit(long, { kind: "regex", find: /start[\s\S]*?end/, replace: "end" }).warning).toContain(
            "one match of the regex took 62 lines, from line 1"
        );
        expect(
            edit("start\nx\nend\n", { kind: "regex", find: /start[\s\S]*?end/, replace: "end" }).warning
        ).toBeUndefined();
    });
});

describe("the words of other edit tools", () => {
    test("path, old, new and edits are taken for file, find, replace and ops, and two values for one are refused", () => {
        expect(
            editsFromJson([
                {
                    path: "a.ts",
                    edits: [
                        { old_string: "a", new_string: "b" },
                        { old: "c", new: "d", soft: true },
                    ],
                },
            ])
        ).toEqual([
            {
                file: "a.ts",
                ops: [
                    { find: "a", replace: "b" },
                    { find: "c", replace: "d", optional: true },
                ],
            },
        ]);
        expect(() => editsFromJson([{ file: "a.ts", find: "a", old: "b", replace: "c" }])).toThrow(
            'has both find ("a") and old ("b")'
        );
    });
});
