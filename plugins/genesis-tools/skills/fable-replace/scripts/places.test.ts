import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { amend } from "./amend";
import { scanComments } from "./comments";
import { applyOps } from "./edit-one-file";
import { FableReplaceError } from "./internal";
import { codeMask } from "./lexical";
import { showPlace } from "./places";
import { reindent } from "./places-text";
import { editsFromJson } from "./report-json";
import { run } from "./sweep-many-files";
import type { OpResult, PlaceOp, PlacePart } from "./types";

// Edits by name: which text each part is, the proof a replace needs, what the answer warns about, and the repair of one
// part of a refused batch. Pure text in, text out, except the last group, which runs in one temp folder.

const TS = [
    "/** Reads a row. */",
    "export function parseRow(line: string, strict = false): string[] {",
    '    if (line === "") {',
    "        return [];",
    "    }",
    "",
    '    return line.split(",");',
    "}",
    "",
    "export class Model {",
    "    /** Puts it back. */",
    "    @logged",
    "    async reset(to: { a: number }): Promise<void> {",
    "        this.to = to;",
    "    }",
    "",
    "    twice = (n: number) => n * 2;",
    "}",
    "",
    "export const api = {",
    "    parseRow(line: string): string {",
    "        return line;",
    "    },",
    "};",
    "",
].join("\n");

const put = (
    content: string,
    op: Omit<PlaceOp, "kind">,
    file = "/repo/a.ts"
): { content: string; result: OpResult } => {
    const { content: after, results } = applyOps(content, [{ kind: "place", ...op }], file);
    return { content: after, result: results[0] };
};

/** The new content of a replace that brings the whole file as its proof. */
const swapped = (content: string, op: Omit<PlaceOp, "kind" | "was">, file?: string): string => {
    const { content: after, result } = put(content, { ...op, was: content }, file);
    expect([result.status, result.reason]).toEqual(["OK", undefined]);
    return after;
};

describe("the parts of a declaration", () => {
    const text = (symbol: string, part: PlaceOp["part"]): string => showPlace(TS, { symbol, part }, "/repo/a.ts").text;

    test("body is between the braces, signature is the header, doc is the comment, whole is all of it", () => {
        expect(text("parseRow", "body")).toBe(
            '    if (line === "") {\n        return [];\n    }\n\n    return line.split(",");'
        );
        expect(text("parseRow", "signature")).toBe("export function parseRow(line: string, strict = false): string[]");
        expect(text("parseRow", "params")).toBe("line: string, strict = false");
        expect(text("Model.reset", "doc")).toBe("    /** Puts it back. */");
        expect(text("Model.reset", "signature")).toBe("async reset(to: { a: number }): Promise<void>");
        expect(text("Model.reset", "whole")).toStartWith("    /** Puts it back. */\n    @logged\n    async reset(");
        expect(text("twice", "body")).toBe("n * 2");
    });

    test("a top-level name wins over the same name inside of something, and a path names the inner one", () => {
        expect(showPlace(TS, { symbol: "parseRow" }, "/repo/a.ts").lines).toBe("1-8");
        expect(showPlace(TS, { symbol: "api.parseRow" }, "/repo/a.ts").lines).toBe("21-23");
        expect(put(TS, { symbol: "parse", part: "body", replace: "x" }).result.reason).toBe(
            "no declaration of parse here; there is parseRow, api.parseRow"
        );
        const twice = "class A {\n    go() {\n    }\n}\nclass B {\n    go() {\n    }\n}\n";
        expect(put(twice, { symbol: "go", part: "body", replace: "x" }).result.reason).toContain(
            "A.go (method, line 2), B.go (method, line 6)"
        );
    });

    test("a new body takes the indentation of its place and leaves the comment, the header and the braces", () => {
        const after = swapped(TS, {
            symbol: "parseRow",
            part: "body",
            replace: "const cells = line;\nif (strict) {\n    check(cells);\n}\n",
        });
        expect(after).toStartWith(
            "/** Reads a row. */\nexport function parseRow(line: string, strict = false): string[] {\n    const cells = line;\n    if (strict) {\n        check(cells);\n    }\n}\n\nexport class Model {"
        );
        // With the braces, as many write it, it is the same body.
        expect(swapped(TS, { symbol: "Model.reset", part: "body", replace: "{\n    go();\n}" })).toContain(
            "    async reset(to: { a: number }): Promise<void> {\n        go();\n    }\n"
        );
    });

    test("signature, params, doc and whole replace their part alone", () => {
        expect(swapped(TS, { symbol: "parseRow", part: "params", replace: "(line: Line)" })).toContain(
            "parseRow(line: Line): string[] {"
        );
        expect(
            swapped(TS, {
                symbol: "parseRow",
                part: "signature",
                replace: "export function parseRow(line: Line): Row {",
            })
        ).toContain('\nexport function parseRow(line: Line): Row {\n    if (line === "") {');
        expect(swapped(TS, { symbol: "Model.reset", part: "doc", replace: "/**\n * New.\n */" })).toContain(
            "{\n    /**\n     * New.\n     */\n    @logged\n    async reset("
        );
        expect(swapped(TS, { symbol: "twice", part: "whole", replace: "" })).toContain(
            "        this.to = to;\n    }\n\n}\n"
        );
        expect(put(TS, { symbol: "parseRow", part: "doc", replace: "New.", was: TS }).result.reason).toContain(
            "the whole comment"
        );
        expect(put(TS, { symbol: "parseRow", replace: "x", was: TS }).result.reason).toContain(
            "replace needs part, one of whole, doc,"
        );
    });

    test("a text beside a symbol goes above its comment or below its end", () => {
        const above = put(TS, { symbol: "Model.reset", before: "/** A. */\na(): void {\n}" }).content;
        expect(above).toContain(
            "export class Model {\n    /** A. */\n    a(): void {\n    }\n\n    /** Puts it back. */\n    @logged\n"
        );
        expect(put(TS, { symbol: "parseRow", after: "export const LIMIT = 3;" }).content).toContain(
            "}\n\nexport const LIMIT = 3;\n\nexport class"
        );
    });

    test("of an overload the comment stands above the first signature, and the body is the implementation's", () => {
        const over =
            "class Q {\n    /** Adds. */\n    push(a: string): void;\n    push(a: string[]): void;\n    push(a: unknown): void {\n        this.a = a;\n    }\n}\n";
        expect(put(over, { symbol: "Q.push", before: "size = 0;" }).content).toStartWith(
            "class Q {\n    size = 0;\n\n    /** Adds. */\n    push(a: string): void;"
        );
        expect(showPlace(over, { symbol: "push", part: "body" }, "/repo/a.ts").text).toBe("        this.a = a;");
        expect(showPlace(over, { symbol: "push", part: "whole" }, "/repo/a.ts").lines).toBe("2-7");
    });

    test("Swift and PHP have the same parts, and another language is refused", () => {
        const swift =
            'struct Model {\n    /// Puts it back.\n    @MainActor\n    mutating func reset(to value: Int = 0) -> Int {\n        count = value\n    }\n\n    var label: String { "}" }\n}\n';
        expect(swapped(swift, { symbol: "reset", part: "body", replace: "count = 0" }, "/repo/a.swift")).toContain(
            "-> Int {\n        count = 0\n    }\n"
        );
        expect(showPlace(swift, { symbol: "Model.label", part: "signature" }, "/repo/a.swift").text).toBe(
            "var label: String"
        );
        const php =
            "<?php\nclass Money\n{\n    /** Sum. */\n    #[Pure]\n    public function add(int $a): int\n    {\n        return $a;\n    }\n}\n";
        expect(
            swapped(php, { symbol: "Money::add", part: "body", replace: "return $a + 1;" }, "/repo/a.php")
        ).toContain("    {\n        return $a + 1;\n    }\n");
        expect(showPlace(php, { symbol: "add" }, "/repo/a.php").text).toStartWith("    /** Sum. */\n    #[Pure]\n");
        expect(
            put("def go():\n    pass\n", { symbol: "go", part: "body", replace: "x" }, "/repo/a.py").result.reason
        ).toContain("knows TypeScript, JavaScript, Swift and PHP");
    });

    test("lines inside of a template literal keep their spaces when the text is shifted", () => {
        const after = swapped(TS, { symbol: "Model.reset", part: "body", replace: "log(`a\n  b`);\ndone();" });
        expect(after).toContain("        log(`a\n  b`);\n        done();\n");
    });
});

describe("the proof of a replace by name", () => {
    const body = { symbol: "parseRow", part: "body" as const, replace: "return [];" };

    test("without was it is refused, and the refusal shows the text and the token that lets it pass", () => {
        const { content, result } = put(TS, body);
        expect([content, result.status]).toEqual([TS, "MISS"]);
        const token = /was: "([0-9a-f]{8})"/.exec(result.reason ?? "")?.[1] ?? "";
        expect(result.reason).toContain('3|     if (line === "") {');
        expect(put(TS, { ...body, was: token }).result.status).toBe("OK");
        expect(put(TS, { ...body, was: showPlace(TS, body, "/repo/a.ts").text }).result.status).toBe("OK");
    });

    test("a change by somebody else is refused with the lines that differ, for a file, a text and a token", () => {
        const now = TS.replace("        return [];", "        return [line];");
        for (const was of [TS, showPlace(TS, body, "/repo/a.ts").text]) {
            const { result } = put(now, { ...body, was });
            expect(result.reason).toContain(
                "changed after you read it (- as you read it, + now):\n-         return [];\n+         return [line];"
            );
        }

        const token = showPlace(TS, body, "/repo/a.ts").was;
        expect(put(now, { ...body, was: token }).result.reason).toContain("somebody changed it");
    });

    test("a change elsewhere in the file, a moved function and a line end are nobody's change", () => {
        const moved = `export const first = 1;\n\n${TS.replace("Puts it back", "Resets")}`;
        expect(put(moved, { ...body, was: TS }).result.status).toBe("OK");
        expect(put(TS.replace(/\n/g, "\r\n"), { ...body, was: TS }).content).toContain(
            "string[] {\r\n    return [];\r\n}\r\n"
        );
    });
});

describe("what the answer says about a replace by name", () => {
    const long = `/** Doc. */\nexport function big(): void {\n${Array.from({ length: 30 }, (_, i) => `    step(${i});`).join("\n")}\n}\n`;

    test("the lines before and after, and a warning when most of a large part went away", () => {
        const { result } = put(long, { symbol: "big", part: "body", replace: "step(0);", was: long });
        expect(result.note).toBe("big (body): 30 lines became 1");
        expect(result.warning).toContain("big (body) went from 30 lines to 1");
        const similar = put(long, {
            symbol: "big",
            part: "body",
            replace: long.split("\n").slice(4, 32).join("\n"),
            was: long,
        });
        expect(similar.result.warning).toBeUndefined();
    });

    test("a whole that loses the comment or the name is a warning", () => {
        const whole = (replace: string) =>
            put(TS, { symbol: "parseRow", part: "whole", replace, was: TS }).result.warning;
        expect(whole("export function parseRow(): void {\n}")).toContain("the doc comment of parseRow is gone");
        expect(whole("/** Reads. */\nexport function readRow(): void {\n}")).toContain(
            "does not declare parseRow any more"
        );
    });

    const save = [
        "export class Model {",
        "    /** Keeps the row. */",
        '    @logged("save")',
        "    save(): void {",
        "        // Order matters here.",
        "        this.a();",
        '        this.b("https://example.com");',
        "    }",
        "}",
        "",
    ].join("\n");
    const warned = (part: PlacePart, replace: string, text = save, symbol = "Model.save") =>
        put(text, { symbol, part, replace, was: text }).result.warning;

    test("a whole names each thing it drops, also under a new name", () => {
        const all = warned("whole", "save(): void {\n    this.a();\n}");
        expect(all).toContain("the doc comment of Model.save is gone");
        expect(all).toContain("@logged of Model.save is gone");
        expect(all).toContain('a comment inside Model.save is gone: "// Order matters here."');
        const renamed = warned("whole", "store(): void {\n    // Order matters here.\n    this.a();\n}");
        expect(renamed).toContain("does not declare Model.save any more");
        expect(renamed).toContain("the doc comment of Model.save is gone");
        expect(renamed).not.toContain("a comment inside");
    });

    test("a comment inside a body is quoted when the new body has none, and a removal or a new comment says nothing", () => {
        expect(warned("body", 'this.b("https://example.com");')).toContain(
            'a comment inside Model.save is gone: "// Order matters here."'
        );
        expect(warned("body", "// a comes first, b reads it.\nthis.a();\nthis.b();")).toBeUndefined();
        expect(warned("body", "")).toBeUndefined();
        expect(warned("whole", "")).toBeUndefined();
        const two = save.replace("        this.b", "        /* Never twice. */\n        this.b");
        expect(warned("body", "this.a();", two)).toContain(
            '2 comments inside Model.save are gone, the first: "// Order matters here."'
        );
    });

    test("nothing is lost when the comment and the attribute come along", () => {
        const kept = '/** Keeps it. */\n@logged("save")\nsave(): void {\n    // Order matters here.\n    this.b();\n}';
        expect(warned("whole", kept)).toBeUndefined();
        const swift = "/// Draws.\n@MainActor\nfunc draw() -> Int {\n    return 1\n}\n";
        const drawn = (replace: string) =>
            put(swift, { symbol: "draw", part: "whole", replace, was: swift }, "a.swift").result.warning;
        expect(drawn("@MainActor\n/// Draws.\nfunc draw() -> Int {\n    return 2\n}")).toBeUndefined();
        expect(drawn("func draw() -> Int {\n    return 2\n}")).toContain("@MainActor of draw is gone");
    });
});

describe("a section of a Markdown file", () => {
    const MD =
        "# Plan\n\n## State\n\n- one\n- two\n\n### Later\n\ntext\n\n```md\n## State\n```\n\n## A\n\n### Options\n\na\n\n## B\n\n### Options\n\nb\n";
    const edit = (op: Omit<PlaceOp, "kind">, content = MD) => put(content, op, "/repo/a.md");

    test("append goes to the end of the section, beside a list without an empty line, and a fence holds no heading", () => {
        expect(edit({ heading: "## State", append: "more" }).content).toContain("```\n\nmore\n\n## A\n");
        const list = "## State\n\n- one\n\n## Next\n";
        expect(edit({ heading: "State", append: "- two\n" }, list).content).toBe(
            "## State\n\n- one\n- two\n\n## Next\n"
        );
        expect(edit({ heading: "State", append: "- two" }, "## State\n").content).toBe("## State\n\n- two\n");
    });

    test("a title that stands twice needs its path, and body keeps the heading", () => {
        expect(edit({ heading: "Options", append: "x" }).result.reason).toContain(
            'line 24: "# Plan > ## B > ### Options"'
        );
        expect(edit({ heading: "## B > ### Options", part: "body", replace: "c", was: MD }).content).toEndWith(
            "## B\n\n### Options\n\nc\n"
        );
        expect(edit({ heading: "## A", part: "whole", replace: "", was: MD }).content).toContain("```\n\n## B\n");
        expect(edit({ heading: "Nope", append: "x" }).result.reason).toContain(
            'no heading "Nope"; the file has # Plan, ## State'
        );
        expect(put(TS, { heading: "State", append: "x" }).result.reason).toContain("heading works in Markdown");
    });

    test("a text beside a heading goes above it or below its section", () => {
        expect(edit({ heading: "## A", before: "## New\n\nn" }).content).toContain("```\n\n## New\n\nn\n\n## A\n");
        expect(edit({ heading: "## A", after: "## New" }).content).toContain("a\n\n## New\n\n## B\n");
    });
});

describe("a name and its parts are read with their context", () => {
    test("a comment or a string that holds a delimiter moves nothing", () => {
        const text = "// `\nconst message = `first\n    keep\n`;";
        const after = swapped("function f() {\n    old();\n}\n", { symbol: "f", part: "body", replace: text });
        expect(after).toBe("function f() {\n    // `\n    const message = `first\n    keep\n`;\n}\n");
        const swift = swapped(
            "func parseRow(line: String) {\n}\n",
            {
                symbol: "parseRow",
                part: "params",
                replace: '(line: String = ")")',
            },
            "/repo/a.swift"
        );
        expect(swift).toContain('func parseRow(line: String = ")") {');
    });

    test("params are the parentheses of the function, not the ones around it", () => {
        const op = { symbol: "inc", part: "params" } as const;
        expect(put("const inc = (x => x + 1);\n", { ...op, replace: "y", was: "x" }).result.status).toBe("MISS");
        expect(showPlace("const inc = ((x) => x + 1);\n", op, "/repo/a.ts").text).toBe("x");
    });

    test("a protocol requirement and its default are two declarations, not one range", () => {
        const swift = "protocol P {\n    func load()\n}\n\nextension P {\n    func load() {\n    }\n}\n";
        expect(() => showPlace(swift, { symbol: "load" }, "/repo/a.swift")).toThrow("load is declared 2 times");
        expect(showPlace(swift, { symbol: "load", atLine: 6, part: "whole" }, "/repo/a.swift").lines).toBe("6-7");
        const overloads = "function g(a: string): void;\nfunction g(a: number): void;\nfunction g(a: unknown) {}\n";
        expect(showPlace(overloads, { symbol: "g" }, "/repo/a.ts").lines).toBe("1-3");
    });

    test("a Swift same-type constraint is no initializer", () => {
        const swift = "extension Box where Item == Double {\n    func sum() {\n    }\n}\n";
        expect(showPlace(swift, { symbol: "Box.sum", part: "body" }, "/repo/a.swift").name).toBe("Box.sum");
    });

    test("the proof may be a text that looks like a token, and a whole file with a line that picks one of two", () => {
        const md = "## A\n\n12345678\n";
        expect(
            put(md, { heading: "## A", part: "body", replace: "9", was: "12345678" }, "/repo/a.md").result.status
        ).toBe("OK");
        const swift =
            "struct A {\n    func go() {\n        a()\n    }\n}\nstruct B {\n    func go() {\n        b()\n    }\n}\n";
        const result = put(
            swift,
            { symbol: "go", atLine: 7, part: "body", replace: "c()", was: swift },
            "/repo/a.swift"
        );
        expect([result.result.status, result.result.reason]).toEqual(["OK", undefined]);
    });

    test("a property of an object literal gets its comma on the side that has none", () => {
        const api =
            "const api = {\n    one() {\n        return 1;\n    },\n    two() {\n        return 2;\n    }\n};\n";
        const added = "extra() {\n    return 0;\n}";
        const cases = [
            put(api, { symbol: "api.one", after: added }),
            put(api, { symbol: "api.two", after: `${added} // last` }),
            put(api, { symbol: "api.two", before: `${added} // first` }),
        ];
        for (const { content, result } of cases) {
            expect(result.status).toBe("OK");
            expect(content).not.toMatch(/\}\s*\n\s*(?:extra|two)\(\)/);
            expect(new Bun.Transpiler({ loader: "ts" }).transformSync(content)).toContain("extra()");
        }
    });

    test("four columns in front of a Markdown text are a code block and stay", () => {
        const md = "## A\n\nold\n";
        const replaced = put(md, { heading: "## A", part: "body", replace: "    example()", was: "old" }, "/repo/a.md");
        expect(replaced.content).toBe("## A\n\n    example()\n");
        expect(put(md, { heading: "## A", append: "    more()" }, "/repo/a.md").content).toContain("\n\n    more()");
    });

    test("an empty heading ends a section, and an indented comment mark starts no comment", () => {
        const empty = "# A\none\n#\ntwo\n";
        expect(showPlace(empty, { heading: "A" }, "/repo/a.md").text).toBe("# A\none");
        const indented = "# A\n\n    <!--\n\n# B\ntwo\n";
        expect(showPlace(indented, { heading: "B" }, "/repo/a.md").text).toBe("# B\ntwo");
    });
});

describe("a refused batch is repaired in one part", () => {
    let dir = "";
    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "places-"));
    });
    afterAll(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("the refusal names the place in the request, and amend changes only the keys it is given", async () => {
        fs.writeFileSync(path.join(dir, "a.ts"), TS);
        const request = [
            {
                file: "a.ts",
                ops: [
                    { find: "Reads a row", replace: "Reads one" },
                    { symbol: "parseRow", part: "body", replace: "return [];" },
                ],
            },
            { file: "a.ts", find: "n * 3", replace: "n * 4" },
        ];
        const failure = await run({ cwd: dir, edits: editsFromJson(request.slice(0, 1)), verbose: false }).catch(
            (error: unknown) => error
        );
        const op = failure instanceof FableReplaceError ? failure.report?.files[0]?.ops[1] : undefined;
        expect(op?.place).toBe("[0].ops[1]");
        const was = /was: "([0-9a-f]{8})"/.exec(op?.reason ?? "")?.[1];

        const fixed = amend(request, { "[0].ops[1]": { was }, "[1]": { find: "n * 2" } });
        expect(fixed).toEqual([
            { file: "a.ts", ops: [request[0].ops?.[0], { ...request[0].ops?.[1], was }] },
            { file: "a.ts", find: "n * 2", replace: "n * 4" },
        ]);
        expect(amend(request, { "0.1": null, "[1]": { replace: null } })).toEqual([
            { file: "a.ts", ops: [request[0].ops?.[0]] },
            { file: "a.ts", find: "n * 3" },
        ]);
    });

    test("a fix that drops an op that is not there is refused, and an explicit kind: place is a place", () => {
        const request = [{ file: "a", ops: [{ find: "x", replace: "y" }] }];
        expect(() => amend(request, { "[0].ops[9]": null })).toThrow("nothing at [0].ops[9]");
        expect(() => amend([{ file: "a" }], { "[0].ops[0]": null })).toThrow("nothing at [0].ops[0]");
        expect(
            editsFromJson([
                { file: "a.ts", ops: [{ kind: "place", symbol: "f", part: "body", replace: "x", was: "y" }] },
            ])
        ).toMatchObject([{ ops: [{ kind: "place", symbol: "f" }] }]);
    });

    test("a place that is not there and a fix of nothing are refused", () => {
        expect(() => amend([{ file: "a" }], { "[1]": { find: "x" } })).toThrow("has 1 item(s), so none at [1]");
        expect(() => amend([{ file: "a" }], { "[0].ops[0]": { find: "x" } })).toThrow("the item [0] has no ops");
        expect(() => amend([{ file: "a" }], { "a.ts": { find: "x" } })).toThrow("is no place of the request");
        expect(() => amend([{ file: "a" }], {})).toThrow("it takes");
    });
});

describe("text that is no code", () => {
    const page = [
        "export const Note = () => <p>It's here</p>;",
        "",
        "/** The link of a draft. */",
        "export function link(draft: string) {",
        "    return draft;",
        "}",
        "",
        "const quote = ')';",
        "// It's a comment.",
        "",
    ].join("\n");

    test("an apostrophe in the text of a page opens no string, so the place behind it is the right one", () => {
        expect(showPlace(page, { symbol: "link", part: "params" }, "/repo/a.tsx").text).toBe("draft: string");
        expect(codeMask(page, "/repo/a.tsx")).toContain("export function link(draft: string) {");
        expect(codeMask(page, "/repo/a.tsx")).not.toContain("a comment");
        // A string of PHP may span lines, so a caller that does not name TypeScript reads it as before.
        expect(scanComments("$a = 'one\n// two';\n")).toEqual([]);
    });

    test("a text that starts inside a doc comment is moved as a whole", () => {
        const text =
            "   * keeps in /tmp against the cleaner of macOS and\n   * ends here.\n   */\n  if (a) {\n      b();\n  }";
        expect(reindent(text, "  ", "", "/repo/a.ts")).toBe(
            " * keeps in /tmp against the cleaner of macOS and\n * ends here.\n */\nif (a) {\n    b();\n}"
        );
    });

    test("a backslash before a line end continues a string, also before CR LF", () => {
        const text = "const a = 'one \\\r\ntwo words';\r\n// note\r\n";
        expect(codeMask(text, "/repo/a.ts")).not.toContain("two");
        expect(scanComments(text, undefined, { apostrophes: true }).map((one) => one.line)).toEqual([3]);
        expect(scanComments(text.replaceAll("\r", "")).map((one) => one.line)).toEqual([3]);
    });

    test("a generator in front of a template is code, and code behind the end of a comment is read", () => {
        const generator = "* lines() {\n  yield `a\n      b`;\n}";
        expect(reindent(generator, "", "    ", "/repo/a.ts")).toBe("    * lines() {\n      yield `a\n      b`;\n    }");
        const tail = "  * ends here. */ const t = `a\n  b`;";
        expect(reindent(tail, "  ", "", "/repo/a.ts")).toBe("* ends here. */ const t = `a\n  b`;");
        const bare = "   * keeps `x\n   and ends. */\n  run();";
        expect(reindent(bare, "  ", "", "/repo/a.ts")).toBe(" * keeps `x\n and ends. */\nrun();");
    });
});

describe("a language without a scanner", () => {
    test("a delimiter in a comment or in a short string opens no long string", () => {
        const kotlin = '// """\nval t = """first\n  keep\n"""';
        expect(reindent(kotlin, "", "    ", "/repo/a.kt")).toBe('    // """\n    val t = """first\n  keep\n"""');
        const go = 's := "`" // `\n/* ` */\nr := `a\nb`\nrun()';
        expect(reindent(go, "", "  ", "/repo/a.go")).toBe('  s := "`" // `\n  /* ` */\n  r := `a\nb`\n  run()');
        expect(reindent("# a `\nx=1", "", "  ", "/repo/a.sh")).toBe("  # a `\n  x=1");
    });
});

describe("a Setext heading", () => {
    const edit = (op: Omit<PlaceOp, "kind">, content: string) => put(content, op, "/repo/a.md");

    test("it ends the section above it, and it is a section itself", () => {
        const text = "# A\none\n\nB\nmore of B\n===\ntwo\n\nC\n---\nthree\n";
        expect(swapped(text, { heading: "A", part: "body", replace: "new" }, "/repo/a.md")).toBe(
            text.replace("one", "new")
        );
        expect(swapped(text, { heading: "# B more of B", part: "body", replace: "new" }, "/repo/a.md")).toBe(
            "# A\none\n\nB\nmore of B\n===\nnew\n"
        );
        expect(edit({ heading: "## C", append: "four" }, text).content).toContain("C\n---\nthree\n\nfour\n");
    });

    test("a rule, a list, a quote, a table and front matter are no heading", () => {
        const text = [
            "---",
            "title: x",
            "---",
            "# A",
            "",
            "---",
            "- item",
            "lazy",
            "---",
            "- item",
            "",
            "  more",
            "  ---",
            "> quote",
            "---",
            "| a |",
            "| - |",
            "---",
            "a | b",
            "--- | ---",
            "1 | 2",
            "---",
            "",
            "    code",
            "---",
            "",
        ].join("\n");
        const { result } = edit({ heading: "nothing", append: "x" }, text);
        expect(result.reason).toContain("the file has # A");
        expect(result.reason).not.toContain("##");
    });
});
