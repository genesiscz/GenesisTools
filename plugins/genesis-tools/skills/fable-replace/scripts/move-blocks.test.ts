import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FableReplaceError } from "./internal";
import { blockEndLine, docCommentStart, expandMoves, locateBlock } from "./move-blocks";
import { parseImports, runsAtLoadText, selectTsReader } from "./move-imports-ts";
import { parseSpec } from "./spec";
import { externalParseError, run } from "./sweep-many-files";

const TRICKY = `import { a } from "b";

/**
 * Doc above the thing, with a brace { in the prose.
 */
export function tricky(input: string): string {
    // a comment with an unbalanced } brace
    const literal = "a { b";
    const other = 'c } d';
    const tpl = \`e { f\`;
    /* block comment with { and } */
    if (input.length > 0) {
        return literal + other + tpl;
    }

    return "";
}

export const after = 1;
`;

describe("locating a block to move", () => {
    test("braces inside strings, templates and comments never end the block early", () => {
        const lines = TRICKY.split("\n");
        const declared = lines.findIndex((line) => line.includes("export function tricky"));
        const end = blockEndLine(lines, declared);
        expect(lines[end].trim()).toBe("}");
        expect(lines[end + 1].trim()).toBe("");
        expect(lines[end + 2]).toContain("export const after");
    });

    test("a brace inside a regular-expression literal never ends the block early", () => {
        // Without regex-literal tracking the `}` in `/}/` decrements the depth and the block
        // closes on that line, so the move cuts a span that stops mid-declaration.
        const source = [
            "export function withRegex(input: string): string {",
            "    const pattern = /}/;",
            "    const klass = /[/}]/g;",
            "    return input.replace(pattern, klass.source);",
            "}",
            "",
            "export const after = 1;",
        ];

        expect(blockEndLine(source, 0)).toBe(4);
    });

    test("a JSX closing or self-closing slash is not read as a regular expression", () => {
        const source = [
            "export function Row(x: string, y: boolean) {",
            "    return <b>{x}</b>{y ? <i/> : null};",
            "}",
            "",
            "export function Cell(x: string) {",
            "    return <Input value={x} />;",
            "}",
        ];

        expect(blockEndLine(source, 0)).toBe(2);
        expect(blockEndLine(source, 4)).toBe(6);
    });

    test("a regular expression that starts with > is still skipped", () => {
        const source = ["export function escape(s: string): string {", '    return s.replace(/>}/g, "&gt;");', "}"];

        expect(blockEndLine(source, 0)).toBe(2);
    });

    test("a slash that divides is not read as a regular expression", () => {
        const source = ["export function ratio(a: number, b: number): number {", "    return a / b;", "}"];

        expect(blockEndLine(source, 0)).toBe(2);
    });

    test("a regex right after a keyword is still a regex, so its brace does not end the block", () => {
        const source = ["export function closer(): RegExp {", "    return /}/;", "}", "export const after = 1;"];

        expect(blockEndLine(source, 0)).toBe(2);
    });

    test("a blank line directly above a declaration means no doc comment is attached", () => {
        const source = ["/** not this one */", "", "export const x = 1;"];

        expect(docCommentStart(source, 2)).toBe(2);
    });

    test("a symbol move takes the doc comment above it and nothing after it", () => {
        const block = locateBlock(TRICKY, { from: "a.ts", to: "b.ts", symbol: "tricky" });
        expect(block.text.startsWith("/**")).toBe(true);
        expect(block.text).toContain("Doc above the thing");
        expect(block.text.trimEnd().endsWith("}")).toBe(true);
        expect(block.text).not.toContain("export const after");
        expect(block.text).toContain('const literal = "a { b";');
    });

    test("a brace inside a regex literal never ends the block early, and a division is still a division", () => {
        const source = [
            "function withRegex(s: string): number {",
            "    const re = /}/;",
            "    const half = s.length / 2 / 1;",
            "    return re.test(s) ? half : 0;",
            "}",
            "const after = 1;",
        ].join("\n");
        expect(blockEndLine(source.split("\n"), 0)).toBe(4);
    });

    test("a brace inside the parameter list never ends the block on the declaration line", () => {
        for (const signature of [
            "export function Card({ title }: Props) {",
            "function withDefault(opts = {}) {",
            "function typed(x: { a: number }): void {",
        ]) {
            const source = [signature, "    return 1;", "}", "const after = 1;"].join("\n");
            expect(blockEndLine(source.split("\n"), 0)).toBe(2);
        }
    });

    test("a call wrapping a callback ends on the line that closes it", () => {
        const source = ["export const handler = wrap(() => {", "    run();", "});", "const after = 1;"].join("\n");
        expect(blockEndLine(source.split("\n"), 0)).toBe(2);
    });

    test("stacked modifiers still name a declaration", () => {
        for (const [line, symbol] of [
            ["export abstract class Base {}", "Base"],
            ["export declare const flag: boolean;", "flag"],
            ["public final class Store {}", "Store"],
        ]) {
            expect(locateBlock(line, { from: "a.ts", to: "b.ts", symbol }).text).toBe(line);
        }
    });

    test("JSX closing tags and self-closing elements are not regex literals", () => {
        const tsx = [
            "export function List() {",
            "    return <ul>{xs.map((x) => <li>{x}</li>)}</ul>;",
            "}",
            "export function Row() {",
            "    return <Cell onClick={f} /><Cell />;",
            "}",
            "const after = 1;",
        ].join("\n");

        expect(blockEndLine(tsx.split("\n"), 0)).toBe(2);
        expect(blockEndLine(tsx.split("\n"), 3)).toBe(5);
    });

    test("a one-line declaration with no braces ends on its own line", () => {
        const source = ["type Id = string;", "const next = 2;"].join("\n");
        const block = locateBlock(source, { from: "a.ts", to: "b.ts", symbol: "Id" });
        expect(block.text).toBe("type Id = string;");
    });

    test("an ambiguous or missing symbol is refused, never guessed", () => {
        expect(() => locateBlock(TRICKY, { from: "a.ts", to: "b.ts", symbol: "nope" })).toThrow(/no declaration/);

        const twice = ["function dup() {}", "function dup() {}"].join("\n");
        expect(() => locateBlock(twice, { from: "a.ts", to: "b.ts", symbol: "dup" })).toThrow(/more than once/);
    });

    test("lines and between address a block that is not one declaration", () => {
        const byLines = locateBlock(TRICKY, { from: "a.ts", to: "b.ts", lines: [1, 1] });
        expect(byLines.text).toBe('import { a } from "b";');

        const byMarkers = locateBlock(TRICKY, {
            from: "a.ts",
            to: "b.ts",
            between: { start: "export function tricky", end: 'return "";' },
        });
        expect(byMarkers.text.startsWith("export function tricky")).toBe(true);
        expect(byMarkers.text.trimEnd().endsWith('return "";')).toBe(true);
    });

    test("out-of-range lines are refused rather than clamped", () => {
        expect(() => locateBlock(TRICKY, { from: "a.ts", to: "b.ts", lines: [1, 9999] })).toThrow(/outside/);
    });

    test("a block with no comment above it starts at its own declaration", () => {
        const source = ["const x = 1;", "", "function plain() {", "    return 1;", "}"].join("\n");
        const lines = source.split("\n");
        expect(docCommentStart(lines, 2)).toBe(2);
    });

    test("a } inside a Swift multiline string never ends the block early", () => {
        const swift = [
            "func banner() -> String {",
            '    let text = """',
            "    closing brace } in the text",
            "    and another }",
            '    """',
            "    return text",
            "}",
            "",
            "let after = 1",
        ].join("\n");
        const block = locateBlock(swift, { from: "a.swift", to: "b.swift", symbol: "banner" });

        expect(block.text.trimEnd().endsWith("}")).toBe(true);
        expect(block.text).toContain("return text");
        expect(block.text).not.toContain("let after");
    });

    test("Swift declarations locate the same way", () => {
        const swift = [
            "import Foundation",
            "",
            "/// Doc above",
            "func cmdActivate() {",
            '    let name = "a { b"',
            "    if name.isEmpty { return }",
            "}",
            "",
            "let after = 1",
        ].join("\n");
        const block = locateBlock(swift, { from: "a.swift", to: "b.swift", symbol: "cmdActivate" });
        expect(block.text).toContain("/// Doc above");
        expect(block.text.trimEnd().endsWith("}")).toBe(true);
        expect(block.text).not.toContain("let after");
    });
});

describe("the spec language's move marker", () => {
    /** Only some ops carry `text`; a move's paste is one of them. Narrow rather than cast. */
    const pastedText = (op: unknown): string =>
        typeof op === "object" && op !== null && "text" in op && typeof op.text === "string" ? op.text : "";

    const fixture = (): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-move-"));
        writeFileSync(
            join(dir, "from.ts"),
            [
                "export const keep = 1;",
                "",
                "/** Doc. */",
                "export function moved(): string {",
                '    return "a { b";',
                "}",
                "",
            ].join("\n")
        );
        writeFileSync(join(dir, "to.ts"), "export const existing = 0;\n");
        return dir;
    };

    test("one marker produces the cut and the paste, and the body is never written", () => {
        const dir = fixture();
        const edits = parseSpec({ text: "@@ from.ts\n<<< move to=to.ts symbol=moved\n>>>\n", cwd: dir });

        expect(edits.map((edit) => edit.file).sort()).toEqual(["from.ts", "to.ts"]);
        const cut = edits.find((edit) => edit.file === "from.ts");
        const paste = edits.find((edit) => edit.file === "to.ts");
        expect(cut?.ops?.[0]).toMatchObject({ replace: "" });
        expect(pastedText(paste?.ops?.[0])).toContain("export function moved()");
        expect(pastedText(paste?.ops?.[0])).toContain("/** Doc. */");
    });

    test("a move and an ordinary edit on the same target arrive as ONE file edit", () => {
        const dir = fixture();
        const edits = parseSpec({
            text: [
                "@@ from.ts",
                "<<< move to=to.ts symbol=moved",
                ">>>",
                "@@ to.ts",
                "<<<",
                "export const existing = 0;",
                "===",
                "export const existing = 1;",
                ">>>",
                "",
            ].join("\n"),
            cwd: dir,
        });

        const target = edits.filter((edit) => edit.file === "to.ts");
        expect(target).toHaveLength(1);
        expect(target[0].ops).toHaveLength(2);
    });

    test("the marker refuses rather than guesses, naming the spec line", () => {
        const dir = fixture();
        const bad =
            (spec: string): (() => unknown) =>
            () =>
                parseSpec({ text: spec, cwd: dir });

        expect(bad("@@ from.ts\n<<< move symbol=moved\n>>>\n")).toThrow(/needs to=/);
        expect(bad("@@ from.ts\n<<< move to=to.ts\n>>>\n")).toThrow(/exactly one of symbol=/);
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=moved lines=1-2\n>>>\n")).toThrow(/exactly one of symbol=/);
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=nope\n>>>\n")).toThrow(/no declaration of nope/);
        expect(bad("@@ from.ts\n<<< move to=to.ts lines=oops\n>>>\n")).toThrow(/lines= must be/);
        expect(bad("@@ from.ts\n<<< symbol=moved\n===\nx\n>>>\n")).toThrow(/only applies to move/);
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=moved at=start\nx\n>>>\n")).toThrow(
            /at= must be before, after or replace/
        );
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=moved at=after\n>>>\n")).toThrow(/needs the anchor text/);
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=moved\nexport const existing\n>>>\n")).toThrow(
            /only read as the anchor/
        );
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=moved before=x\n>>>\n")).toThrow(/before= is not a modifier/);
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=moved at=typo\nanchor\n>>>\n")).toThrow(/got "typo"/);
    });

    test("at=after with the anchor as the body pastes against that anchor", () => {
        const dir = fixture();
        const edits = parseSpec({
            text: "@@ from.ts\n<<< move to=to.ts symbol=moved at=after\nexport const existing = 0;\n>>>\n",
            cwd: dir,
        });
        const paste = edits.find((edit) => edit.file === "to.ts");
        expect(paste?.ops?.[0]).toMatchObject({ kind: "insertAfter", anchor: "export const existing = 0;" });
    });

    test("at= belongs to move alone, and before=/after= point at at=", () => {
        const dir = fixture();
        const bad =
            (spec: string): (() => unknown) =>
            () =>
                parseSpec({ text: spec, cwd: dir });

        // `at=` on another kind was accepted and its placement silently dropped.
        expect(bad("@@ from.ts\n<<< append at=before\nx\n>>>\n")).toThrow(/at= only applies to move/);
        expect(bad("@@ from.ts\n<<< regex at=after\na\n===\nb\n>>>\n")).toThrow(/at= only applies to move/);
        // `before=anchor` used to die as a bare unknown modifier, which never named at=.
        expect(bad("@@ from.ts\n<<< move to=to.ts symbol=moved before=anchor\n>>>\n")).toThrow(
            /write at=before and put the anchor text in the body/
        );
    });

    test("lines= addresses a block that is not one declaration", () => {
        const dir = fixture();
        const edits = parseSpec({ text: "@@ from.ts\n<<< move to=to.ts lines=1-1\n>>>\n", cwd: dir });
        const paste = edits.find((edit) => edit.file === "to.ts");
        expect(pastedText(paste?.ops?.[0])).toContain("export const keep = 1;");
        void readFileSync;
    });
});

describe("the cut left behind in the source", () => {
    /** Apply the cut op the way the runner does: a unique literal find replaced with nothing. */
    const afterCut = (source: string, lines: [number, number]): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-cut-"));
        writeFileSync(join(dir, "from.ts"), source);
        const [cut] = expandMoves([{ from: "from.ts", to: "to.ts", lines }], { cwd: dir });
        const op = cut.ops?.[0];
        const find =
            typeof op === "object" && op !== null && "find" in op && typeof op.find === "string" ? op.find : "";
        expect(source.split(find)).toHaveLength(2);
        return source.replace(find, "");
    };

    test("a block between blank lines leaves exactly one blank line, not two", () => {
        expect(afterCut("A\n\nBLOCK\n\nNEXT\n", [3, 3])).toBe("A\n\nNEXT\n");
    });

    test("a block with code right after it leaves no empty line behind", () => {
        expect(afterCut("A\nBLOCK\nNEXT\n", [2, 2])).toBe("A\nNEXT\n");
    });

    test("the last block of a file keeps the file's final newline", () => {
        expect(afterCut("A\nBLOCK\n", [2, 2])).toBe("A\n");
        expect(afterCut("A\nBLOCK", [2, 2])).toBe("A\n");
    });

    test("the last block of a file takes the blank line above it, so the file does not end on one", () => {
        expect(afterCut("A\n\nBLOCK\n", [3, 3])).toBe("A\n");
        expect(afterCut("A\n  \nBLOCK", [3, 3])).toBe("A\n");
    });
});

describe("a move that cannot be expanded", () => {
    test("fails pre-flight with code 2, not as a bare Error", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-move-bad-"));
        writeFileSync(join(dir, "from.ts"), "export const keep = 1;\n");
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "from.ts", to: "to.ts", symbol: "nope" }],
        }).catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(FableReplaceError);
        expect(failure).toMatchObject({ code: 2 });
        expect(String(failure)).toContain("no declaration of nope");
    });
});
describe("a move with imports=fix", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const project = (): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-move-imports-"));
        write(dir, {
            "tsconfig.json":
                '{\n  // aliases\n  "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"] }, },\n}\n',
            "src/lib/types.ts": "export interface Options {\n    name: string;\n}\n",
            "src/lib/utils.ts": [
                'import { readFileSync } from "node:fs";',
                'import { join } from "node:path";',
                'import type { Options } from "./types";',
                "",
                'export const root = "/";',
                "",
                "export function load(options: Options): string {",
                '    return readFileSync(join(root, options.name), "utf8");',
                "}",
                "",
                'export const keep = join(root, "x");',
                "",
            ].join("\n"),
            "src/feature/a.ts": 'import { keep, load } from "@app/lib/utils";\n\nexport const a = [keep, load];\n',
            "src/feature/b.ts": 'import { load } from "../lib/utils.js";\n\nexport const b = load;\n',
            "src/feature/c.ts":
                'import type { Options } from "@app/lib/types";\nimport { load } from "@app/lib/utils";\n\nexport const c: [Options?, typeof load?] = [];\n',
        });
        return dir;
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const MOVE_LOAD = "@@ src/lib/utils.ts\n<<< move to=src/lib/load.ts symbol=load imports=fix\n>>>\n";

    test("one spec splits a file: the target gets its imports, the source drops dead ones, importers follow", async () => {
        const dir = project();
        await run({ cwd: dir, verbose: false, edits: parseSpec({ text: MOVE_LOAD, cwd: dir }) });

        expect(read(dir, "src/lib/load.ts")).toBe(
            [
                'import { readFileSync } from "node:fs";',
                'import { join } from "node:path";',
                'import type { Options } from "./types";',
                'import { root } from "./utils";',
                "",
                "export function load(options: Options): string {",
                '    return readFileSync(join(root, options.name), "utf8");',
                "}",
                "",
            ].join("\n")
        );
        expect(read(dir, "src/lib/utils.ts")).toBe(
            'import { join } from "node:path";\n\nexport const root = "/";\n\nexport const keep = join(root, "x");\n'
        );
        // A mixed import splits, and the new line lands in alphabetical order by module path.
        expect(read(dir, "src/feature/a.ts")).toBe(
            'import { load } from "@app/lib/load";\nimport { keep } from "@app/lib/utils";\n\nexport const a = [keep, load];\n'
        );
        // A relative importer stays relative and keeps its .js spelling.
        expect(read(dir, "src/feature/b.ts")).toBe(
            'import { load } from "../lib/load.js";\n\nexport const b = load;\n'
        );
        // A statement whose every name moves keeps its line; only the module path changes.
        expect(read(dir, "src/feature/c.ts")).toStartWith(
            'import type { Options } from "@app/lib/types";\nimport { load } from "@app/lib/load";\n'
        );
    });

    test("a configured formatter width wraps a long new import; a disabled formatter keeps one line", async () => {
        const wide =
            "export function load(): string {\n    return [alphaAlphaAlpha, betaBetaBeta, gammaGammaGamma].join();\n}\n";
        const source = `import { alphaAlphaAlpha, betaBetaBeta, gammaGammaGamma } from "./words";\n\n${wide}`;
        const words =
            "export const alphaAlphaAlpha = 'a';\nexport const betaBetaBeta = 'b';\nexport const gammaGammaGamma = 'c';\n";
        const spec = "@@ src/a.ts\n<<< move to=src/b.ts symbol=load imports=fix\n>>>\n";

        const formatted = mkdtempSync(join(tmpdir(), "fr-move-width-"));
        write(formatted, {
            "biome.json": '{ "formatter": { "lineWidth": 60, "indentStyle": "space", "indentWidth": 4 } }\n',
            "src/a.ts": source,
            "src/words.ts": words,
        });
        await run({ cwd: formatted, verbose: false, edits: parseSpec({ text: spec, cwd: formatted }) });
        expect(read(formatted, "src/b.ts")).toStartWith(
            'import {\n    alphaAlphaAlpha,\n    betaBetaBeta,\n    gammaGammaGamma,\n} from "./words";\n'
        );

        const disabled = mkdtempSync(join(tmpdir(), "fr-move-width-off-"));
        write(disabled, {
            "biome.json": '{ "formatter": { "lineWidth": 60 }, "javascript": { "formatter": { "enabled": false } } }\n',
            "src/a.ts": source,
            "src/words.ts": words,
        });
        await run({ cwd: disabled, verbose: false, edits: parseSpec({ text: spec, cwd: disabled }) });
        expect(read(disabled, "src/b.ts")).toStartWith(
            'import { alphaAlphaAlpha, betaBetaBeta, gammaGammaGamma } from "./words";\n'
        );
    });

    test("a create and a move into the same file are one edit, however the path is spelled", async () => {
        const dir = project();
        const edits = parseSpec({ text: `@@ ./src/lib/load.ts\n<<< create\n// header\n>>>\n${MOVE_LOAD}`, cwd: dir });
        const target = resolve(dir, "src/lib/load.ts");

        expect(edits.filter((edit) => resolve(dir, edit.file) === target)).toHaveLength(1);
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "src/lib/load.ts")).toStartWith('import { readFileSync } from "node:fs";');
        expect(read(dir, "src/lib/load.ts")).toContain("// header\n\nexport function load(");
    });

    test("a cross-file dependency that cannot be imported is refused, naming the spec line", () => {
        const dir = project();
        write(dir, {
            "src/lib/hidden.ts": "const secret = 1;\n\nexport const uses = () => secret;\n",
            "src/lib/helper.ts": "const helper = () => 1;\n\nexport const user = () => helper();\n",
            "src/lib/two.ts": "export const one = 1;\n\nexport const two = 2;\n",
            "src/lib/def.ts": "export default function main() {\n    return 1;\n}\n",
        });
        const bad =
            (spec: string): (() => unknown) =>
            () =>
                parseSpec({ text: spec, cwd: dir });

        expect(bad("@@ src/lib/hidden.ts\n<<< move to=src/lib/x.ts symbol=uses imports=fix\n>>>\n")).toThrow(
            /spec line 2: move: the moved code uses secret, which stays in src\/lib\/hidden.ts and is not exported/
        );
        expect(bad("@@ src/lib/helper.ts\n<<< move to=src/lib/x.ts symbol=helper imports=fix\n>>>\n")).toThrow(
            /still uses helper after the move, and helper is not exported/
        );
        expect(
            bad(
                "@@ src/lib/two.ts\n<<< move to=src/lib/x.ts symbol=one imports=fix\n>>>\n<<< move to=src/lib/x.ts symbol=two\n>>>\n"
            )
        ).toThrow(/spec line 4: .*imports=fix must be on every move out of src\/lib\/two.ts/);
        expect(bad("@@ src/lib/def.ts\n<<< move to=src/lib/x.ts symbol=main imports=fix\n>>>\n")).toThrow(
            /export default/
        );
        expect(bad("@@ src/lib/two.ts\n<<< move to=src/lib/x.ts symbol=one imports=keep\n>>>\n")).toThrow(
            /imports= takes fix/
        );
    });
});
describe("imports=fix proposes the spec change that makes it pass", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const parse = (dir: string, text: string): { edits: ReturnType<typeof parseSpec>; warnings: string[] } => {
        const warnings: string[] = [];
        const edits = parseSpec({ text, cwd: dir, onWarning: (message) => warnings.push(message) });
        return { edits, warnings };
    };

    test("a private name used across the cut: the refusal names visibility=widen, and with it the move exports", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-widen-"));
        write(dir, {
            "a.ts": "const helper = () => 1;\n\nexport const user = () => helper();\n",
        });
        const marker = "<<< move to=b.ts symbol=helper imports=fix";
        expect(() => parse(dir, `@@ a.ts\n${marker}\n>>>\n`)).toThrow(
            `Fix: let the move export it, or move its users along:\n    ${marker} visibility=widen`
        );

        const { edits } = parse(dir, `@@ a.ts\n${marker} visibility=widen\n>>>\n`);
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "b.ts")).toBe("export const helper = () => 1;\n");
        expect(read(dir, "a.ts")).toBe('import { helper } from "./b";\n\nexport const user = () => helper();\n');
    });

    test("a namespace or mock warning carries its op, and the warning is gone once that op is in the spec", () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-warn-fix-"));
        write(dir, {
            "lib/utils.ts": "export const keep = 1;\n\nexport const moved = 2;\n",
            "ns.ts": 'import * as U from "./lib/utils";\n\nexport const x = [U.keep, U.moved];\n',
            "ns.test.ts": 'mock("./lib/utils", () => ({}));\n',
        });
        const move = "@@ lib/utils.ts\n<<< move to=lib/moved.ts symbol=moved imports=fix\n>>>\n";

        const first = parse(dir, move);
        expect(first.warnings).toHaveLength(2);
        const namespaceWarning = first.warnings.find((w) => w.includes("through the namespace U")) ?? "";
        const mockWarning = first.warnings.find((w) => w.includes("in a call")) ?? "";
        expect(namespaceWarning).toContain('import * as UMoved from "./lib/moved";');
        expect(mockWarning).toContain('mock("./lib/moved"');

        // Paste each proposed spec block (everything after the "Fix:" line) and parse again.
        const proposed = (warning: string): string =>
            warning
                .split("\n")
                .slice(2)
                .map((line) => line.slice(4))
                .join("\n");
        const second = parse(dir, `${move}${proposed(namespaceWarning)}\n${proposed(mockWarning)}\n`);
        expect(second.warnings).toEqual([]);
    });

    test("a comment inside an import list neither ends the statement nor survives as a name", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-comment-braces-"));
        write(dir, {
            "lib/utils.ts": "export const keep = 1;\n\nexport const moved = 2;\n",
            "user.ts":
                'import {\n    keep, // the one that } stays\n    moved,\n} from "./lib/utils";\n\nexport const y = [keep, moved];\n',
        });
        const { edits } = parse(dir, "@@ lib/utils.ts\n<<< move to=lib/moved.ts symbol=moved imports=fix\n>>>\n");
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        // Without a formatter the split keeps the statement's own layout, and the comment stays on keep.
        expect(read(dir, "user.ts")).toStartWith(
            'import {\n    moved,\n} from "./lib/moved";\nimport {\n    keep, // the one that } stays\n} from "./lib/utils";\n'
        );
    });
});
describe("imports=fix in Swift", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const packageSwift = (appDependencies: string): string =>
        [
            "// swift-tools-version: 5.9",
            "import PackageDescription",
            "",
            "let package = Package(",
            '    name: "Demo",',
            "    targets: [",
            '        .target(name: "Kit", path: "Kit"),',
            `        .executableTarget(name: "App", dependencies: [${appDependencies}], path: "App"),`,
            "    ]",
            ")",
            "",
        ].join("\n");
    const project = (appDependencies = '"Kit"'): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-swift-"));
        write(dir, {
            "Package.swift": packageSwift(appDependencies),
            "Kit/Kit.swift": "public let kitVersion = 1\n",
            "App/Helpers.swift": [
                "import Foundation",
                "",
                "private func secret() -> Int { 1 }",
                "",
                "func helper() -> Int {",
                "    secret()",
                "}",
                "",
                "struct Point {",
                "    let x: Int",
                "    var y: Int = 0",
                "",
                "    func sum() -> Int {",
                "        x + y",
                "    }",
                "}",
                "",
            ].join("\n"),
            "App/main.swift": "import Foundation\n\nlet p = Point(x: 1)\nprint(helper(), p.sum())\n",
        });
        return dir;
    };
    const parse = (dir: string, text: string): { edits: ReturnType<typeof parseSpec>; warnings: string[] } => {
        const warnings: string[] = [];
        return { edits: parseSpec({ text, cwd: dir, onWarning: (message) => warnings.push(message) }), warnings };
    };

    test("inside one module: the target gets the module imports, and a private helper across the cut is refused or made internal", async () => {
        const dir = project();
        const marker = "<<< move to=App/Other.swift symbol=helper imports=fix";
        expect(() => parse(dir, `@@ App/Helpers.swift\n${marker}\n>>>\n`)).toThrow(
            `<<< move to=App/Other.swift symbol=secret imports=fix\n    ${marker} visibility=widen`
        );

        const { edits } = parse(dir, `@@ App/Helpers.swift\n${marker} visibility=widen\n>>>\n`);
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "App/Other.swift")).toBe("import Foundation\n\nfunc helper() -> Int {\n    secret()\n}\n");
        expect(read(dir, "App/Helpers.swift")).toStartWith(
            "import Foundation\n\nfunc secret() -> Int { 1 }\n\nstruct Point {"
        );
        // Same module: no file gains an import of a module.
        expect(read(dir, "App/main.swift")).toStartWith("import Foundation\n\nlet p");
    });

    test("across modules: users import the target module, the moved type and its members turn public", async () => {
        const dir = project();
        const marker = "<<< move to=Kit/Point.swift symbol=Point imports=fix";
        expect(() => parse(dir, `@@ App/Helpers.swift\n${marker}\n>>>\n`)).toThrow(
            `Point moves into module Kit but is internal, and App still uses it`
        );

        const { edits, warnings } = parse(dir, `@@ App/Helpers.swift\n${marker} visibility=widen\n>>>\n`);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("public init(x: Int, y: Int = 0) {");
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "Kit/Point.swift")).toBe(
            [
                "import Foundation",
                "",
                "public struct Point {",
                "    public let x: Int",
                "    public var y: Int = 0",
                "",
                "    public func sum() -> Int {",
                "        x + y",
                "    }",
                "}",
                "",
            ].join("\n")
        );
        expect(read(dir, "App/main.swift")).toStartWith("import Foundation\nimport Kit\n\nlet p");
    });

    test("an init of another type in the moved block does not count as the struct's own (found by a real build)", () => {
        const dir = project();
        write(dir, {
            "App/Helpers.swift": [
                "import Foundation",
                "",
                "struct Point {",
                "    let x: Int",
                "}",
                "",
                "private final class Reader {",
                "    init(_ value: Int) {}",
                "}",
                "",
            ].join("\n"),
        });
        const { warnings } = parse(
            dir,
            "@@ App/Helpers.swift\n<<< move to=Kit/Point.swift lines=3-9 imports=fix visibility=widen\n>>>\n"
        );
        expect(warnings.some((w) => w.includes("public init(x: Int) {"))).toBe(true);
    });

    test("across modules without a dependency: the warning carries the Package.swift op, and the op clears it", () => {
        const dir = project("");
        const move =
            "@@ App/Helpers.swift\n<<< move to=Kit/Point.swift symbol=Point imports=fix visibility=widen\n>>>\n";
        const { warnings } = parse(dir, move);
        const dependency = warnings.find((w) => w.includes("does not list Kit")) ?? "";
        expect(dependency).toContain('name: "App", dependencies: ["Kit", ');

        const op = dependency
            .split("\n")
            .slice(2)
            .map((line) => line.slice(4))
            .join("\n");
        expect(parse(dir, `${move}${op}\n`).warnings.filter((w) => w.includes("does not list Kit"))).toEqual([]);
    });
});
describe("imports=fix in PHP", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const parse = (dir: string, text: string): { edits: ReturnType<typeof parseSpec>; warnings: string[] } => {
        const warnings: string[] = [];
        return { edits: parseSpec({ text, cwd: dir, onWarning: (message) => warnings.push(message) }), warnings };
    };
    const project = (): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-php-"));
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Http/OrderController.php": [
                "<?php",
                "",
                "namespace App\\Http;",
                "",
                "use App\\Models\\Invoice;",
                "use Illuminate\\Support\\Collection;",
                "",
                "class OrderController",
                "{",
                "    public function show(Invoice $invoice): Invoice",
                "    {",
                "        return $invoice;",
                "    }",
                "",
                "    public function total(Collection $items): int",
                "    {",
                "        return $items->count();",
                "    }",
                "}",
                "",
            ].join("\n"),
            "app/Services/OrderService.php":
                "<?php\n\nnamespace App\\Services;\n\nclass OrderService\n{\n    // methods\n}\n",
            "app/Support/Legacy.php": [
                "<?php",
                "",
                "declare(strict_types=1);",
                "",
                "namespace App\\Support;",
                "",
                "final class Money",
                "{",
                "    public function __construct(public int $cents) {}",
                "}",
                "",
                "class Legacy",
                "{",
                "    public function price(): Money",
                "    {",
                "        return new Money(1);",
                "    }",
                "}",
                "",
            ].join("\n"),
            "app/Http/Checkout.php":
                "<?php\n\nnamespace App\\Http;\n\nuse App\\Support\\Money;\n\nclass Checkout\n{\n    public function pay(Money $m): void {}\n}\n",
            "app/Http/Grouped.php":
                "<?php\n\nnamespace App\\Http;\n\nuse App\\Support\\{Legacy, Money};\n\nclass Grouped\n{\n    public function x(Legacy $l, Money $m): void {}\n}\n",
            "app/Support/Sibling.php":
                "<?php\n\nnamespace App\\Support;\n\nclass Sibling\n{\n    public function m(): Money\n    {\n        return \\App\\Support\\Money::class === 'x' ? new Money(2) : new Money(3);\n    }\n}\n",
            "config/money.php": "<?php\n\nreturn ['class' => 'App\\Support\\Money'];\n",
        });
        return dir;
    };

    test("a method moved between classes takes the use lines it needs and the source drops the ones it no longer needs", async () => {
        const dir = project();
        const { edits } = parse(
            dir,
            "@@ app/Http/OrderController.php\n<<< move to=app/Services/OrderService.php lines=14-18 at=after imports=fix\n    // methods\n>>>\n"
        );
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "app/Services/OrderService.php")).toBe(
            [
                "<?php",
                "",
                "namespace App\\Services;",
                "",
                "use Illuminate\\Support\\Collection;",
                "",
                "class OrderService",
                "{",
                "    // methods",
                "",
                "    public function total(Collection $items): int",
                "    {",
                "        return $items->count();",
                "    }",
                "",
                "}",
                "",
            ].join("\n")
        );
        expect(read(dir, "app/Http/OrderController.php")).toStartWith(
            "<?php\n\nnamespace App\\Http;\n\nuse App\\Models\\Invoice;\n\nclass OrderController"
        );
    });

    test("a class moved to another namespace: a new file with its preamble, and every reference follows", async () => {
        const dir = project();
        const move = "@@ app/Support/Legacy.php\n<<< move to=app/Values/Money.php symbol=Money imports=fix\n>>>\n";
        const { edits, warnings } = parse(dir, move);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("config/money.php names App\\Support\\Money in a string");
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });

        expect(read(dir, "app/Values/Money.php")).toBe(
            "<?php\n\ndeclare(strict_types=1);\n\nnamespace App\\Values;\n\nfinal class Money\n{\n    public function __construct(public int $cents) {}\n}\n"
        );
        expect(read(dir, "app/Support/Legacy.php")).toStartWith(
            "<?php\n\ndeclare(strict_types=1);\n\nnamespace App\\Support;\n\nuse App\\Values\\Money;\n\nclass Legacy"
        );
        expect(read(dir, "app/Http/Checkout.php")).toContain("use App\\Values\\Money;\n");
        expect(read(dir, "app/Http/Grouped.php")).toContain("use App\\Support\\Legacy;\nuse App\\Values\\Money;\n");
        const sibling = read(dir, "app/Support/Sibling.php");
        expect(sibling).toContain("namespace App\\Support;\n\nuse App\\Values\\Money;\n");
        expect(sibling).toContain("\\App\\Values\\Money::class");
    });

    test("a class's trait, attribute and docblock types follow it into a new file (found by a real Laravel replay)", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-php-real-"));
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Services/Factory.php": [
                "<?php",
                "",
                "declare(strict_types=1);",
                "",
                "namespace App\\Services;",
                "",
                "use App\\Container\\Lifecycle;",
                "use App\\Container\\Scoped;",
                "use App\\Models\\Tenant;",
                "use App\\Traits\\Backtraces;",
                "use Brick\\Money\\MoneyBag;",
                "",
                "#[Scoped(Lifecycle::Request)]",
                "class Factory",
                "{",
                "    use Backtraces;",
                "",
                "    /** @var array<int, Tenant> */",
                "    private array $cached = [];",
                "",
                "    /* $bag = new MoneyBag(); */",
                "}",
                "",
            ].join("\n"),
        });
        const { edits } = parse(
            dir,
            "@@ app/Services/Factory.php\n<<< move to=app/Support/Factory.php symbol=Factory imports=fix\n>>>\n"
        );
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "app/Support/Factory.php")).toStartWith(
            [
                "<?php",
                "",
                "declare(strict_types=1);",
                "",
                "namespace App\\Support;",
                "",
                "use App\\Container\\Lifecycle;",
                "use App\\Container\\Scoped;",
                "use App\\Models\\Tenant;",
                "use App\\Traits\\Backtraces;",
                "",
                "#[Scoped(Lifecycle::Request)]",
                "class Factory",
            ].join("\n")
        );
        // MoneyBag was unused before the move (only in a comment), so it stays where it was.
        expect(read(dir, "app/Services/Factory.php")).toBe(
            "<?php\n\ndeclare(strict_types=1);\n\nnamespace App\\Services;\n\nuse Brick\\Money\\MoneyBag;\n"
        );
    });

    test("a baseline or config that names the moved class is warned per escape level, and the ops clear it", () => {
        const dir = project();
        write(dir, {
            "phpstan-baseline.neon": [
                "parameters:",
                "\tignoreErrors:",
                "\t\t-",
                "\t\t\trawMessage: 'Call to App\\Support\\Money::x()'",
                "\t\t\tmessage: '#^Call to App\\\\Support\\\\Money\\:\\:x\\(\\)$#'",
                "",
            ].join("\n"),
        });
        const move = "@@ app/Support/Legacy.php\n<<< move to=app/Values/Money.php symbol=Money imports=fix\n>>>\n";
        const baseline = parse(dir, move).warnings.filter((w) => w.includes("phpstan-baseline.neon"));
        expect(baseline).toHaveLength(2);
        const ops = baseline
            .map((w) =>
                w
                    .split("\n")
                    .slice(2)
                    .map((line) => line.slice(4))
                    .join("\n")
            )
            .join("\n");
        expect(ops).toContain("App\\\\Values\\\\Money");
        expect(parse(dir, `${move}${ops}\n`).warnings.filter((w) => w.includes("phpstan-baseline.neon"))).toEqual([]);
    });

    test("the string warning's op clears it", () => {
        const dir = project();
        const move = "@@ app/Support/Legacy.php\n<<< move to=app/Values/Money.php symbol=Money imports=fix\n>>>\n";
        const [warning] = parse(dir, move).warnings;
        const op = warning
            .split("\n")
            .slice(2)
            .map((line) => line.slice(4))
            .join("\n");
        expect(parse(dir, `${move}${op}\n`).warnings).toEqual([]);
    });
});
describe("doc comments as units", () => {
    const fixture = (files: Record<string, string>): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-doc-"));
        for (const [file, content] of Object.entries(files)) {
            writeFileSync(join(dir, file), content);
        }
        return dir;
    };

    test("at=before lands above the anchor's doc comment, not between the comment and its line", async () => {
        const dir = fixture({
            "from.ts": "export function a(): number {\n    return 1;\n}\n",
            "to.ts": "/** Doc of b. */\nexport function b(): number {\n    return 2;\n}\n",
        });
        const edits = parseSpec({
            text: "@@ from.ts\n<<< move to=to.ts symbol=a at=before\nexport function b\n>>>\n",
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(readFileSync(join(dir, "to.ts"), "utf8")).toBe(
            "export function a(): number {\n    return 1;\n}\n\n/** Doc of b. */\nexport function b(): number {\n    return 2;\n}\n"
        );
    });

    test("delete symbol= removes the declaration with its doc comment; delete doc= removes only the comment", async () => {
        const source =
            "/** One. */\nexport const one = 1;\n\n/**\n * Two.\n */\nexport function two(): number {\n    return 2;\n}\n";
        const dir = fixture({ "a.ts": source });
        await run({
            cwd: dir,
            verbose: false,
            edits: parseSpec({ text: "@@ a.ts\n<<< delete symbol=one\n>>>\n<<< delete doc=two\n>>>\n", cwd: dir }),
        });
        expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("export function two(): number {\n    return 2;\n}\n");
        expect(() => parseSpec({ text: "@@ a.ts\n<<< delete doc=two\n>>>\n", cwd: dir })).toThrow(
            "delete: two has no doc comment directly above it"
        );
        expect(() => parseSpec({ text: "@@ a.ts\n<<< delete symbol=two\nbody\n>>>\n", cwd: dir })).toThrow(
            "takes an empty body"
        );
    });
});
describe("the post-edit syntax check covers PHP and Swift", () => {
    // PHP only: Swift goes through the same parser table and code path, and `swiftc -parse`'s cold start
    // alone ran past the 20 s test timeout on the CI runner.
    test("an op that breaks a PHP file fails the batch with the parser's error", async () => {
        if (Bun.which("php") === null) {
            return;
        }

        const dir = mkdtempSync(join(tmpdir(), "fr-syntax-"));
        writeFileSync(join(dir, "a.php"), "<?php\n\nfunction a(): int\n{\n    return 1;\n}\n");
        const failure = await run({
            cwd: dir,
            verbose: false,
            edits: [{ file: "a.php", ops: [{ find: "return 1;", replace: "return 1; {" }] }],
        }).catch((error: unknown) => error);

        expect(
            String(
                (failure as { report?: { files?: Array<{ postConditionFailures?: string[] }> } }).report?.files?.[0]
                    ?.postConditionFailures
            )
        ).toContain("php: ");
    });
});
describe("attributes and decorators belong to their declaration", () => {
    test("a PHP attribute, a Swift attribute and a TS decorator move with the declaration", () => {
        const php = [
            "<?php",
            "",
            "/** Doc. */",
            "#[ContainerLifecycle(",
            "    Lifecycle::Scoped,",
            ")]",
            "#[Other]",
            "class Money",
            "{",
            "}",
            "",
        ];
        expect(docCommentStart(php, 7)).toBe(2);
        const swift = ["import Foundation", "", "@MainActor", "final class Model {", "}", ""];
        expect(docCommentStart(swift, 3)).toBe(2);
        const ts = ["const x = f()", "", '@Component({ selector: "a" })', "export class A {}", ""];
        expect(docCommentStart(ts, 3)).toBe(2);
        // A call statement ending in `)` above a declaration is not an attribute.
        expect(docCommentStart(["foo()", "export const a = 1;"], 1)).toBe(1);
    });
});
describe("imports=fix reads TypeScript with the compiler when GenesisTools is found", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");

    test("inside this repository the compiler reader is selected", () => {
        if (process.env.FABLE_REPLACE_PARSER === "text") {
            return;
        }

        expect(selectTsReader().reader.kind).toBe("compiler");
    });

    test("an import written without spaces is found and re-pointed", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-compact-import-"));
        write(dir, {
            "lib/utils.ts": "export const keep = 1;\n\nexport const moved = 2;\n",
            "user.ts": 'import{moved}from"./lib/utils";\n\nexport const y = moved;\n',
        });
        const edits = parseSpec({
            text: "@@ lib/utils.ts\n<<< move to=lib/moved.ts symbol=moved imports=fix\n>>>\n",
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        const user = read(dir, "user.ts");
        if (selectTsReader().reader.kind === "compiler") {
            expect(user).toBe('import{moved}from"./lib/moved";\n\nexport const y = moved;\n');
        } else {
            // The pattern reader needs a space after `import`; this is the gap the compiler closes.
            expect(user).toBe('import{moved}from"./lib/utils";\n\nexport const y = moved;\n');
        }
    });

    test("a parameter that shadows an import does not keep the import alive", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-shadow-"));
        write(dir, {
            "a.ts": [
                'import { join } from "node:path";',
                "",
                'export const paths = (root: string): string => join(root, "x");',
                "",
                "export const length = (join: string[]): number => join.length;",
                "",
            ].join("\n"),
        });
        const edits = parseSpec({ text: "@@ a.ts\n<<< move to=b.ts symbol=paths imports=fix\n>>>\n", cwd: dir });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "b.ts")).toStartWith('import { join } from "node:path";\n');
        const source = read(dir, "a.ts");
        if (selectTsReader().reader.kind === "compiler") {
            expect(source).toBe("export const length = (join: string[]): number => join.length;\n");
        } else {
            expect(source).toStartWith('import { join } from "node:path";');
        }
    });
});
describe("PR #444 review round 1", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const lineOf = (text: string, needle: string): number => text.split("\n").findIndex((l) => l.includes(needle)) + 1;

    test("t1: a Swift attribute on its own line stays put while the declaration below it turns public", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r1-swift-"));
        write(dir, {
            "Package.swift":
                '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "Demo",\n    targets: [\n        .target(name: "Kit", path: "Kit"),\n        .executableTarget(name: "App", dependencies: ["Kit"], path: "App"),\n    ]\n)\n',
            "Kit/Kit.swift": "public let kitVersion = 1\n",
            "App/Helpers.swift": "import Foundation\n\n@MainActor\nstruct Point {\n    let x: Int\n}\n",
            "App/main.swift": "import Foundation\n\nlet p = Point(x: 1)\n",
        });
        const edits = parseSpec({
            text: "@@ App/Helpers.swift\n<<< move to=Kit/Point.swift symbol=Point imports=fix visibility=widen\n>>>\n",
            cwd: dir,
            onWarning: () => {},
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "Kit/Point.swift")).toContain("@MainActor\npublic struct Point {\n    public let x: Int\n}");
    });

    test("t2: an importer through an exact paths alias that never spells the file name is re-pointed", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r1-alias-"));
        write(dir, {
            "tsconfig.json":
                '{ "compilerOptions": { "baseUrl": ".", "paths": { "@helpers": ["src/lib/utils.ts"] } } }\n',
            "src/lib/utils.ts": "export const keep = 1;\n\nexport const moved = 2;\n",
            "src/a.ts": 'import { moved } from "@helpers";\n\nexport const a = moved;\n',
        });
        const edits = parseSpec({
            text: "@@ src/lib/utils.ts\n<<< move to=src/lib/moved.ts symbol=moved imports=fix\n>>>\n",
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "src/a.ts")).toStartWith('import { moved } from "./lib/moved";\n');
    });

    test("t3: an all-uppercase PHP class (PDO) carries its use line with a moved method", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r1-pdo-"));
        const controller = [
            "<?php",
            "",
            "namespace App\\Http;",
            "",
            "use PDO;",
            "",
            "class Db",
            "{",
            "    public function connect(): PDO",
            "    {",
            '        return new PDO("sqlite::memory:");',
            "    }",
            "}",
            "",
        ].join("\n");
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Http/Db.php": controller,
            "app/Services/Store.php": "<?php\n\nnamespace App\\Services;\n\nclass Store\n{\n    // methods\n}\n",
        });
        const first = lineOf(controller, "public function connect");
        const edits = parseSpec({
            text: `@@ app/Http/Db.php\n<<< move to=app/Services/Store.php lines=${first}-${first + 3} at=after imports=fix\n    // methods\n>>>\n`,
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "app/Services/Store.php")).toContain("namespace App\\Services;\n\nuse PDO;\n");
        expect(read(dir, "app/Http/Db.php")).not.toContain("use PDO;");
    });

    test("t4: a fully qualified self-reference is rewritten in the moved class and in the code that stays", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r1-fqn-"));
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Support/Legacy.php": [
                "<?php",
                "",
                "namespace App\\Support;",
                "",
                "final class Money",
                "{",
                "    public static function make(): \\App\\Support\\Money",
                "    {",
                "        return new \\App\\Support\\Money();",
                "    }",
                "}",
                "",
                "class Legacy",
                "{",
                "    public function price(): \\App\\Support\\Money",
                "    {",
                "        return Money::make();",
                "    }",
                "}",
                "",
            ].join("\n"),
        });
        const edits = parseSpec({
            text: "@@ app/Support/Legacy.php\n<<< move to=app/Values/Money.php symbol=Money imports=fix\n>>>\n",
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        const moved = read(dir, "app/Values/Money.php");
        expect(moved).toContain("public static function make(): \\App\\Values\\Money");
        expect(moved).toContain("return new \\App\\Values\\Money();");
        expect(moved).not.toContain("App\\Support\\Money");
        const legacy = read(dir, "app/Support/Legacy.php");
        expect(legacy).toContain("use App\\Values\\Money;");
        expect(legacy).toContain("public function price(): \\App\\Values\\Money");
    });

    test("t5: a parameter default reads the imported name even when the body declares its own", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r1-param-"));
        write(dir, {
            "dep.ts": "export const helper = (): number => 2;\n",
            "a.ts": [
                'import { helper } from "./dep";',
                "",
                "export function f(x = helper()): number {",
                "    const helper = (): number => 1;",
                "    return x + helper();",
                "}",
                "",
                "export const keep = 1;",
                "",
            ].join("\n"),
        });
        const edits = parseSpec({ text: "@@ a.ts\n<<< move to=b.ts symbol=f imports=fix\n>>>\n", cwd: dir });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "b.ts")).toStartWith('import { helper } from "./dep";\n');
    });
});
describe("PR #444 review round 2", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const lineOf = (text: string, needle: string): number => text.split("\n").findIndex((l) => l.includes(needle)) + 1;

    test("t7: a qualified name inside a block moved to ANOTHER target of the same batch follows the class", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r2-two-targets-"));
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Support/Legacy.php": [
                "<?php",
                "",
                "namespace App\\Support;",
                "",
                "final class Money",
                "{",
                "}",
                "",
                "class Legacy",
                "{",
                "    public function price(): \\App\\Support\\Money",
                "    {",
                "        return new \\App\\Support\\Money();",
                "    }",
                "}",
                "",
                "class Keep",
                "{",
                "}",
                "",
            ].join("\n"),
        });
        const edits = parseSpec({
            text: [
                "@@ app/Support/Legacy.php",
                "<<< move to=app/Values/Money.php symbol=Money imports=fix",
                ">>>",
                "<<< move to=app/Services/Legacy.php symbol=Legacy imports=fix",
                ">>>",
                "",
            ].join("\n"),
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        const legacy = read(dir, "app/Services/Legacy.php");
        expect(legacy).toContain("public function price(): \\App\\Values\\Money");
        expect(legacy).toContain("return new \\App\\Values\\Money();");
        expect(legacy).not.toContain("App\\Support\\Money");
    });

    test("t7: a user that moves its qualified reference away is counted after its own cut", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r2-user-cut-"));
        const controller = [
            "<?php",
            "",
            "namespace App\\Http;",
            "",
            "class Controller",
            "{",
            "    public function total(): int",
            "    {",
            "        return \\App\\Support\\Money::cents();",
            "    }",
            "}",
            "",
        ].join("\n");
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Support/Money.php":
                "<?php\n\nnamespace App\\Support;\n\nfinal class Money\n{\n}\n\nclass Keep\n{\n}\n",
            "app/Http/Controller.php": controller,
            "app/Services/Store.php": "<?php\n\nnamespace App\\Services;\n\nclass Store\n{\n    // methods\n}\n",
        });
        const first = lineOf(controller, "public function total");
        const edits = parseSpec({
            text: [
                "@@ app/Support/Money.php",
                "<<< move to=app/Values/Money.php symbol=Money imports=fix",
                ">>>",
                "@@ app/Http/Controller.php",
                `<<< move to=app/Services/Store.php lines=${first}-${first + 3} at=after imports=fix`,
                "    // methods",
                ">>>",
                "",
            ].join("\n"),
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "app/Services/Store.php")).toContain("return \\App\\Values\\Money::cents();");
        expect(read(dir, "app/Http/Controller.php")).not.toContain("Money");
    });

    test("t8: an importer whose OWN tsconfig names the source through an exact alias is re-pointed", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r2-consumer-alias-"));
        write(dir, {
            "packages/shared/tsconfig.json": '{ "compilerOptions": { "strict": true } }\n',
            "packages/shared/utils.ts": "export const keep = 1;\n\nexport const moved = 2;\n",
            "packages/app/tsconfig.json":
                '{ "compilerOptions": { "baseUrl": ".", "paths": { "@helpers": ["../shared/utils.ts"] } } }\n',
            "packages/app/a.ts": 'import { moved } from "@helpers";\n\nexport const a = moved;\n',
        });
        const edits = parseSpec({
            text: "@@ packages/shared/utils.ts\n<<< move to=packages/shared/moved.ts symbol=moved imports=fix\n>>>\n",
            cwd: dir,
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "packages/app/a.ts")).toStartWith('import { moved } from "../shared/moved";\n');
    });
});
describe("PR #444 review round 3", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const parse = (dir: string, text: string): { edits: ReturnType<typeof parseSpec>; warnings: string[] } => {
        const warnings: string[] = [];
        const edits = parseSpec({ text, cwd: dir, onWarning: (message) => warnings.push(message) });
        return { edits, warnings };
    };
    const fixOf = (warning: string): string =>
        warning
            .split("\n")
            .slice(2)
            .map((line) => line.slice(4))
            .join("\n");

    test("t1: PSR-4 finds a class through its longest namespace prefix, not its longest folder", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-psr4-"));
        const service = [
            "<?php",
            "",
            "namespace App\\Domain\\Orders;",
            "",
            "class Service",
            "{",
            "    public function check(): Rule",
            "    {",
            "        return new Rule();",
            "    }",
            "}",
            "",
        ].join("\n");
        write(dir, {
            "composer.json":
                '{ "autoload": { "psr-4": { "App\\\\": "lib/a/very/long/folder/app/", "App\\\\Domain\\\\": "dom/" } } }\n',
            "dom/Orders/Service.php": service,
            "dom/Orders/Rule.php": "<?php\n\nnamespace App\\Domain\\Orders;\n\nclass Rule\n{\n}\n",
            "lib/a/very/long/folder/app/Http/Ctl.php":
                "<?php\n\nnamespace App\\Http;\n\nclass Ctl\n{\n    // methods\n}\n",
        });
        const first = service.split("\n").findIndex((l) => l.includes("public function check")) + 1;
        const { edits } = parse(
            dir,
            `@@ dom/Orders/Service.php\n<<< move to=lib/a/very/long/folder/app/Http/Ctl.php lines=${first}-${first + 3} at=after imports=fix\n    // methods\n>>>\n`
        );
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "lib/a/very/long/folder/app/Http/Ctl.php")).toContain("use App\\Domain\\Orders\\Rule;");
    });

    const swiftPackage = (targets: string): string =>
        `// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "Demo",\n    targets: [\n${targets}\n    ]\n)\n`;

    test("t2: a .target(name:) dependency inside another target is not a target of its own", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-pkg-"));
        write(dir, {
            "Package.swift": swiftPackage(
                [
                    '        .target(name: "Kit", path: "Kit"),',
                    '        .target(name: "Core", path: "Core"),',
                    '        .executableTarget(name: "App", dependencies: [.target(name: "Core"), "Kit"], path: "App/Sources", plugins: [.plugin(name: "Lint", package: "Lint")]),',
                ].join("\n")
            ),
            "Kit/Kit.swift": "public let kitVersion = 1\n",
            "Core/Core.swift": "public let coreVersion = 1\n",
            "App/Sources/Helpers.swift":
                "import Foundation\n\npublic struct Point {\n    public let x: Int\n\n    public init(x: Int) {\n        self.x = x\n    }\n}\n",
            "App/Sources/main.swift": "import Foundation\n\nlet p = Point(x: 1)\n",
        });
        const { edits, warnings } = parse(
            dir,
            "@@ App/Sources/Helpers.swift\n<<< move to=Kit/Point.swift symbol=Point imports=fix visibility=widen\n>>>\n"
        );
        expect(warnings.filter((w) => w.includes("does not list"))).toEqual([]);
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "App/Sources/main.swift")).toContain("import Kit");
    });

    test("t3: copied Swift imports keep their attributes, and an import under #if is a warning with the block", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-attr-"));
        write(dir, {
            "App/Helpers.swift": [
                "import Foundation",
                "@testable import Kit",
                "#if canImport(UIKit)",
                "import UIKit",
                "#endif",
                "",
                "struct Point {",
                "    let x: Int",
                "}",
                "",
                "let keep = 1",
                "",
            ].join("\n"),
        });
        const move = "@@ App/Helpers.swift\n<<< move to=App/Point.swift symbol=Point imports=fix\n>>>\n";
        const { edits, warnings } = parse(dir, move);
        const conditional = warnings.filter((w) => w.includes("#if"));
        expect(conditional).toHaveLength(1);
        expect(fixOf(conditional[0])).toContain("#if canImport(UIKit)\nimport UIKit\n#endif");
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        const target = read(dir, "App/Point.swift");
        expect(target).toContain("@testable import Kit\n");
        expect(target).not.toContain("import UIKit");
    });

    test("t3: the #if warning's op clears it", () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-if-"));
        write(dir, {
            "App/Helpers.swift":
                "import Foundation\n#if canImport(UIKit)\nimport UIKit\n#endif\n\nstruct Point {\n    let x: Int\n}\n\nlet keep = 1\n",
            "App/Point.swift": "import Foundation\n\nstruct Other {\n}\n",
        });
        const move = "@@ App/Helpers.swift\n<<< move to=App/Point.swift symbol=Point imports=fix\n>>>\n";
        const [warning] = parse(dir, move).warnings.filter((w) => w.includes("#if"));
        expect(parse(dir, `${move}${fixOf(warning)}\n`).warnings.filter((w) => w.includes("#if"))).toEqual([]);
    });

    test("t4: one private helper used by moves to two targets is made internal once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-widen-"));
        write(dir, {
            "App/Funcs.swift": [
                "import Foundation",
                "",
                "private func helper() -> Int {",
                "    1",
                "}",
                "",
                "func a() -> Int {",
                "    helper()",
                "}",
                "",
                "func b() -> Int {",
                "    helper()",
                "}",
                "",
            ].join("\n"),
        });
        const { edits } = parse(
            dir,
            [
                "@@ App/Funcs.swift",
                "<<< move to=App/A.swift symbol=a imports=fix visibility=widen",
                ">>>",
                "<<< move to=App/B.swift symbol=b imports=fix visibility=widen",
                ">>>",
                "",
            ].join("\n")
        );
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "App/Funcs.swift")).toContain("\nfunc helper() -> Int {");
    });

    test("t6: a module that only calls a moved extension member is warned about its missing dependency", () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-dep-"));
        const ext = "import Foundation\n\nextension Int {\n    func doubled() -> Int {\n        self * 2\n    }\n}\n";
        write(dir, {
            "Package.swift": swiftPackage(
                [
                    '        .target(name: "Kit", path: "Kit"),',
                    '        .executableTarget(name: "App", dependencies: [], path: "App"),',
                ].join("\n")
            ),
            "Kit/Kit.swift": "public let kitVersion = 1\n",
            "App/Ext.swift": ext,
            "App/main.swift": "import Foundation\n\nlet y = 2.doubled()\n",
        });
        const { warnings } = parse(
            dir,
            "@@ App/Ext.swift\n<<< move to=Kit/Ext.swift lines=3-7 imports=fix visibility=widen\n>>>\n"
        );
        expect(warnings.filter((w) => w.includes("does not list Kit"))).toHaveLength(1);
    });

    test("t7: importers through a wildcard alias or a bare relative path to an index file are re-pointed", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-wild-"));
        write(dir, {
            "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@acme/*": ["packages/*/src"] } } }\n',
            "packages/ui/src/index.ts": "export const keep = 1;\n\nexport const moved = 2;\n",
            "packages/ui/src/sub/near.ts": 'import { moved } from "..";\n\nexport const near = moved;\n',
            "apps/web/a.ts": 'import { moved } from "@acme/ui";\n\nexport const a = moved;\n',
        });
        const { edits } = parse(
            dir,
            "@@ packages/ui/src/index.ts\n<<< move to=packages/ui/src/moved.ts symbol=moved imports=fix\n>>>\n"
        );
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "packages/ui/src/sub/near.ts")).toStartWith('import { moved } from "../moved";\n');
        expect(read(dir, "apps/web/a.ts")).toStartWith('import { moved } from "../../packages/ui/src/moved";\n');
    });

    test("t8: delete doc= keeps the attributes, and a declaration with attributes but no doc comment is refused", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r3-doc-"));
        write(dir, {
            "a.php": "<?php\n\n/** The doc. */\n#[Attr]\nclass X\n{\n}\n",
            "b.swift": "@MainActor\nfinal class Model {\n}\n",
        });
        const { edits } = parse(dir, "@@ a.php\n<<< delete doc=X\n>>>\n");
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "a.php")).toBe("<?php\n\n#[Attr]\nclass X\n{\n}\n");
        expect(() => parse(dir, "@@ b.swift\n<<< delete doc=Model\n>>>\n")).toThrow("has no doc comment");
    });
});
describe("PR #444 review rounds 4 and 5", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const swiftPackage = (targets: string): string =>
        `// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "Demo",\n    targets: [\n${targets}\n    ]\n)\n`;

    test("r4: two adjacent cuts in one batch do not both take the blank line between them", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r4-cuts-"));
        write(dir, { "a.ts": "export const a = 1;\n\nexport const b = 2;\n" });
        const edits = parseSpec({
            text: "@@ a.ts\n<<< move to=out.ts symbol=a\n>>>\n<<< move to=out.ts symbol=b\n>>>\n",
            cwd: dir,
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "a.ts")).toBe("");
        expect(read(dir, "out.ts")).toContain("export const a = 1;");
        expect(read(dir, "out.ts")).toContain("export const b = 2;");
    });

    test("r4: a name used inside Swift string interpolation is a use", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r4-interp-"));
        write(dir, {
            "Package.swift": swiftPackage(
                [
                    '        .target(name: "Kit", path: "Kit"),',
                    '        .executableTarget(name: "App", dependencies: ["Kit"], path: "App"),',
                ].join("\n")
            ),
            "Kit/Kit.swift": "public let kitVersion = 1\n",
            "App/Helpers.swift":
                "import Foundation\n\npublic struct Point {\n    public let x: Int\n\n    public init(x: Int) {\n        self.x = x\n    }\n}\n",
            "App/main.swift": 'import Foundation\n\nprint("point: \\(Point(x: 1))")\n',
        });
        const edits = parseSpec({
            text: "@@ App/Helpers.swift\n<<< move to=Kit/Point.swift symbol=Point imports=fix visibility=widen\n>>>\n",
            cwd: dir,
            onWarning: () => {},
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "App/main.swift")).toContain("import Kit\n");
    });

    test("r4: a target that already binds the alias to another class refuses the move", () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r4-alias-"));
        const ctl = [
            "<?php",
            "",
            "namespace App\\Http;",
            "",
            "use App\\Models\\Invoice;",
            "",
            "class Ctl",
            "{",
            "    public function make(): Invoice",
            "    {",
            "        return new Invoice();",
            "    }",
            "}",
            "",
        ].join("\n");
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Http/Ctl.php": ctl,
            "app/Services/Store.php":
                "<?php\n\nnamespace App\\Services;\n\nuse Vendor\\Invoice;\n\nclass Store\n{\n    // methods\n}\n",
        });
        const first = ctl.split("\n").findIndex((l) => l.includes("public function make")) + 1;
        expect(() =>
            parseSpec({
                text: `@@ app/Http/Ctl.php\n<<< move to=app/Services/Store.php lines=${first}-${first + 3} at=after imports=fix\n    // methods\n>>>\n`,
                cwd: dir,
            })
        ).toThrow("Vendor\\Invoice");
    });

    test("r4: a private Swift declaration moved inside one module and widened passes the paste check", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r4-paste-"));
        write(dir, {
            "App/Funcs.swift": [
                "import Foundation",
                "",
                "private func helper() -> Int {",
                "    1",
                "}",
                "",
                "func keep() -> Int {",
                "    helper()",
                "}",
                "",
            ].join("\n"),
        });
        const edits = parseSpec({
            text: "@@ App/Funcs.swift\n<<< move to=App/Helper.swift symbol=helper imports=fix visibility=widen\n>>>\n",
            cwd: dir,
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "App/Helper.swift")).toContain("\nfunc helper() -> Int {");
        expect(read(dir, "App/Helper.swift")).not.toContain("private");
    });

    test("r4: a parser that does not finish is a failed check; a missing parser is no check", () => {
        expect(externalParseError(["sleep", "5"], "", 50)).toMatchObject({ ran: false });
        expect(externalParseError(["fable-replace-no-such-parser"], "")).toBeNull();
    });

    test("r4: a mixed PHP group keeps its function and const entries when a class leaves it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r4-group-"));
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Support/Legacy.php":
                "<?php\n\nnamespace App\\Support;\n\nfinal class Money\n{\n}\n\nclass Keep\n{\n}\n",
            "app/Http/Ctl.php":
                "<?php\n\nnamespace App\\Http;\n\nuse App\\Support\\{Money, Keep, function helper, const FLAG};\n\nclass Ctl\n{\n    public function a(): Money\n    {\n        helper();\n        return FLAG ? new Money() : new Money();\n    }\n\n    public function k(): Keep\n    {\n        return new Keep();\n    }\n}\n",
            "app/Http/Two.php":
                "<?php\n\nnamespace App\\Http;\n\nuse App\\Support\\{Money, function helper};\n\nclass Two\n{\n    public function a(): Money\n    {\n        helper();\n        return new Money();\n    }\n}\n",
        });
        const edits = parseSpec({
            text: "@@ app/Support/Legacy.php\n<<< move to=app/Values/Money.php symbol=Money imports=fix\n>>>\n",
            cwd: dir,
            onWarning: () => {},
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "app/Http/Ctl.php")).toContain("use App\\Support\\{Keep, function helper, const FLAG};");
        expect(read(dir, "app/Http/Two.php")).toContain("use function App\\Support\\helper;");
    });

    test("r5: PHP constant aliases differ by case, so FOO and foo do not conflict", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r5-const-"));
        const ctl = [
            "<?php",
            "",
            "namespace App\\Http;",
            "",
            "use const Other\\foo;",
            "",
            "class Ctl",
            "{",
            "    public function make(): int",
            "    {",
            "        return foo;",
            "    }",
            "}",
            "",
        ].join("\n");
        write(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Http/Ctl.php": ctl,
            "app/Services/Store.php":
                "<?php\n\nnamespace App\\Services;\n\nuse const Vendor\\FOO;\n\nclass Store\n{\n    // methods\n}\n",
        });
        const first = ctl.split("\n").findIndex((l) => l.includes("public function make")) + 1;
        const edits = parseSpec({
            text: `@@ app/Http/Ctl.php\n<<< move to=app/Services/Store.php lines=${first}-${first + 3} at=after imports=fix\n    // methods\n>>>\n`,
            cwd: dir,
            onWarning: () => {},
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "app/Services/Store.php")).toContain("use const Other\\foo;");
        expect(read(dir, "app/Services/Store.php")).toContain("use const Vendor\\FOO;");
    });

    test("r5: a `)` in a comment inside a Swift interpolation does not end it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-r5-interp-"));
        write(dir, {
            "Package.swift": swiftPackage(
                [
                    '        .target(name: "Kit", path: "Kit"),',
                    '        .executableTarget(name: "App", dependencies: ["Kit"], path: "App"),',
                ].join("\n")
            ),
            "Kit/Kit.swift": "public let kitVersion = 1\n",
            "App/Helpers.swift":
                "import Foundation\n\npublic struct Point {\n    public let x: Int\n\n    public init(x: Int) {\n        self.x = x\n    }\n}\n",
            "App/main.swift": 'import Foundation\n\nprint("point: \\( /* ) */ Point(x: 1))")\n',
        });
        const edits = parseSpec({
            text: "@@ App/Helpers.swift\n<<< move to=Kit/Point.swift symbol=Point imports=fix visibility=widen\n>>>\n",
            cwd: dir,
            onWarning: () => {},
        });
        await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(read(dir, "App/main.swift")).toContain("import Kit\n");
    });
});

describe("PR #443 review: Swift", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const swiftPackage = (targets: string): string =>
        `// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "Demo",\n    targets: [\n${targets}\n    ]\n)\n`;
    const oneModule = swiftPackage('        .executableTarget(name: "App", path: "App"),');

    test("t12: a type that is already public still gets its members widened and the memberwise-init warning", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-t12-"));
        write(dir, {
            "Package.swift": swiftPackage(
                [
                    '        .target(name: "Kit", path: "Kit"),',
                    '        .executableTarget(name: "App", dependencies: ["Kit"], path: "App"),',
                ].join("\n")
            ),
            "Kit/Kit.swift": "public let kitVersion = 1\n",
            "App/Helpers.swift": "public struct Point {\n    let x: Int\n}\n",
            "App/main.swift": "let p = Point(x: 1)\nprint(p.x)\n",
        });
        const warnings: string[] = [];
        const edits = parseSpec({
            text: "@@ App/Helpers.swift\n<<< move to=Kit/Point.swift symbol=Point imports=fix visibility=widen\n>>>\n",
            cwd: dir,
            onWarning: (warning) => warnings.push(warning),
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "App/main.swift")).toContain("import Kit\n");
        expect(read(dir, "Kit/Point.swift")).toContain("public struct Point {\n    public let x: Int\n}");
        expect(warnings.join("\n")).toContain("memberwise init");
    });

    test("t14: scoped imports of one module are each copied, not reduced to the module", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-t14-"));
        write(dir, {
            "Package.swift": oneModule,
            "App/Helpers.swift":
                'import struct Foundation.URL\nimport struct Foundation.Date\n\nfunc stamp() -> Date { return Date() }\n\nlet home = URL(fileURLWithPath: "/")\n',
        });
        const edits = parseSpec({
            text: "@@ App/Helpers.swift\n<<< move to=App/Stamp.swift symbol=stamp imports=fix\n>>>\n",
            cwd: dir,
            onWarning: () => {},
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "App/Stamp.swift")).toContain("import struct Foundation.Date\n");
    });

    test("t15: a private declaration used by code moving to another file is widened, or refused without widen", async () => {
        const helpers =
            "private func helper() -> Int {\n    1\n}\n\nfunc caller() -> Int {\n    return helper()\n}\n\nlet keep = 0\n";
        const spec = (options: string): string =>
            `@@ App/Helpers.swift\n<<< move to=App/Helper.swift symbol=helper imports=fix${options}\n>>>\n<<< move to=App/Other.swift symbol=caller imports=fix${options}\n>>>\n`;
        const refused = mkdtempSync(join(tmpdir(), "fr-443-t15-refuse-"));
        write(refused, { "Package.swift": oneModule, "App/Helpers.swift": helpers });
        expect(() => parseSpec({ text: spec(""), cwd: refused, onWarning: () => {} })).toThrow("visibility=widen");

        const dir = mkdtempSync(join(tmpdir(), "fr-443-t15-"));
        write(dir, { "Package.swift": oneModule, "App/Helpers.swift": helpers });
        const edits = parseSpec({ text: spec(" visibility=widen"), cwd: dir, onWarning: () => {} });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "App/Helper.swift")).toContain("func helper() -> Int {");
        expect(read(dir, "App/Helper.swift")).not.toContain("private");
        expect(read(dir, "App/Other.swift")).toContain("return helper()");
    });
});

describe("PR #443 review: project files, PHP qualified names, paste check", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const composer = '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n';

    test("t1: a cwd spelled through a symlink still finds the git-listed importers", async () => {
        const real = mkdtempSync(join(tmpdir(), "fr-443-t1-"));
        write(real, {
            "lib/utils.ts": "export const keep = 1;\n\nexport const moved = 2;\n",
            "user.ts": 'import { moved } from "./lib/utils";\n\nexport const twice = moved * 2;\n',
        });
        await Bun.spawn(["git", "init", "-q"], { cwd: real, env: process.env, stdout: "ignore" }).exited;
        const dir = `${real}-link`;
        symlinkSync(real, dir);
        const edits = parseSpec({
            text: "@@ lib/utils.ts\n<<< move to=lib/moved.ts symbol=moved imports=fix\n>>>\n",
            cwd: dir,
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "user.ts")).toContain('from "./lib/moved"');
    });

    test("t9: a `use \\Old\\Fqn;` line is re-pointed by its own op, not counted with the code's qualified names", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-t9-"));
        write(dir, {
            "composer.json": composer,
            "app/Support/Legacy.php":
                "<?php\n\nnamespace App\\Support;\n\nfinal class Money\n{\n}\n\nclass Legacy\n{\n    public function price(): Money\n    {\n        return new Money();\n    }\n}\n",
            "app/Http/Checkout.php":
                "<?php\n\nnamespace App\\Http;\n\nuse \\App\\Support\\Money;\n\nclass Checkout\n{\n    public function pay(Money $m): string\n    {\n        return \\App\\Support\\Money::class;\n    }\n}\n",
        });
        const edits = parseSpec({
            text: "@@ app/Support/Legacy.php\n<<< move to=app/Values/Money.php symbol=Money imports=fix\n>>>\n",
            cwd: dir,
            onWarning: () => {},
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "app/Http/Checkout.php")).toContain("return \\App\\Values\\Money::class;");
        expect(read(dir, "app/Http/Checkout.php")).not.toContain("App\\Support\\Money");
    });

    test("t10: a qualified-name rewrite inside a pasted block keeps the paste check satisfied", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-t10-"));
        write(dir, {
            "composer.json": composer,
            "app/Support/Legacy.php":
                "<?php\n\nnamespace App\\Support;\n\nfinal class Money\n{\n}\n\nclass Legacy\n{\n    public function make(): \\App\\Support\\Money\n    {\n        return new \\App\\Support\\Money();\n    }\n\n    public function keep(): int\n    {\n        return 1;\n    }\n}\n",
            "app/Services/OrderService.php":
                "<?php\n\nnamespace App\\Services;\n\nclass OrderService\n{\n    // methods\n}\n",
        });
        const edits = parseSpec({
            text: "@@ app/Support/Legacy.php\n<<< move to=app/Values/Money.php symbol=Money imports=fix\n>>>\n<<< move to=app/Services/OrderService.php lines=11-14 at=after imports=fix\n    // methods\n>>>\n",
            cwd: dir,
            onWarning: () => {},
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "app/Services/OrderService.php")).toContain(
            "    public function make(): \\App\\Values\\Money"
        );
    });
});
describe("PR #443 review: TypeScript", () => {
    const write = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");

    test("t8: import attributes stay on the source statement and travel to the target", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-attributes-"));
        write(dir, {
            "data.json": '{ "name": "demo", "version": 1 }\n',
            "a.ts": 'import data, { version } from "./data.json" with { type: "json" };\n\nexport const name = data.name;\n\nexport function ver(): number {\n    return version;\n}\n',
        });
        const edits = parseSpec({ text: "@@ a.ts\n<<< move to=b.ts symbol=ver imports=fix\n>>>\n", cwd: dir });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "a.ts")).toStartWith('import data from "./data.json" with { type: "json" };\n');
        expect(read(dir, "b.ts")).toStartWith('import { version } from "./data.json" with { type: "json" };\n');
    });

    test("t11: a destructured declaration that two moved names reach is exported once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-destructured-"));
        write(dir, {
            "a.ts": "const helpers = { a: 1, b: 2 };\nconst { a, b } = helpers;\n\nexport function sum(): number {\n    return a + b;\n}\n",
        });
        const edits = parseSpec({
            text: "@@ a.ts\n<<< move to=b.ts symbol=sum imports=fix visibility=widen\n>>>\n",
            cwd: dir,
        });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "a.ts")).toContain("\nexport const { a, b } = helpers;\n");
        expect(read(dir, "a.ts")).not.toContain("export export");
        expect(read(dir, "b.ts")).toStartWith('import { a, b } from "./a";\n');
    });

    test("t13: a target that binds the same name to another module refuses the move", () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-shadow-"));
        write(dir, {
            "helper-a.ts": 'export const helper = (): string => "a";\n',
            "helper-b.ts": 'export const helper = (): string => "b";\n',
            "a.ts": 'import { helper } from "./helper-a";\n\nexport function run(): string {\n    return helper();\n}\n\nexport const keep = 1;\n',
            "b.ts": 'import { helper } from "./helper-b";\n\nexport const other = helper();\n',
        });
        expect(() => parseSpec({ text: "@@ a.ts\n<<< move to=b.ts symbol=run imports=fix\n>>>\n", cwd: dir })).toThrow(
            /helper-b[\s\S]*as helperFromHelperA/
        );
    });

    test("t13: a target that already imports the same name from the same module needs no second import", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-same-"));
        write(dir, {
            "helper-a.ts": 'export const helper = (): string => "a";\n',
            "a.ts": 'import { helper } from "./helper-a";\n\nexport function run(): string {\n    return helper();\n}\n\nexport const keep = 1;\n',
            "b.ts": 'import { helper } from "./helper-a";\n\nexport const other = helper();\n',
        });
        const edits = parseSpec({ text: "@@ a.ts\n<<< move to=b.ts symbol=run imports=fix\n>>>\n", cwd: dir });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "b.ts").match(/import/g)?.length).toBe(1);
    });

    test("t16: a parameter named like a type does not hide the type reference", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-param-type-"));
        write(dir, {
            "types.ts": "export interface Options {\n    a: number;\n}\n",
            "a.ts": 'import type { Options } from "./types";\n\nexport function f(Options: Options): Options {\n    return Options;\n}\n\nexport const keep = 1;\n',
        });
        const edits = parseSpec({ text: "@@ a.ts\n<<< move to=b.ts symbol=f imports=fix\n>>>\n", cwd: dir });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        expect(read(dir, "b.ts")).toStartWith('import type { Options } from "./types";\n');
    });

    test("t16: a type parameter still hides a type of the same name, a local variable does not", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-443-type-param-"));
        write(dir, {
            "types.ts": "export interface Item {\n    a: number;\n}\n\nexport interface Row {\n    b: number;\n}\n",
            "a.ts": 'import type { Item, Row } from "./types";\n\nexport function g<Item>(value: Item): Item {\n    const Row = 1;\n    const row: Row = { b: Row };\n    return value ?? (row as unknown as Item);\n}\n\nexport const keep = 1;\n',
        });
        const edits = parseSpec({ text: "@@ a.ts\n<<< move to=b.ts symbol=g imports=fix\n>>>\n", cwd: dir });
        const report = await run({ cwd: dir, verbose: false, edits, syntaxCheck: false });
        expect(report.ok).toBe(true);
        // The text reader sees no scopes, so it keeps a spare `Item`: a spare import is the safe side.
        expect(read(dir, "b.ts")).toStartWith(
            selectTsReader().reader.kind === "compiler"
                ? 'import type { Row } from "./types";\n'
                : 'import type { Item, Row } from "./types";\n'
        );
        expect(read(dir, "a.ts")).not.toContain("Row");
    });
});

describe("copy mode: a block pasted byte for byte while the source stays untouched", () => {
    const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
    const SOURCE = [
        'import { join } from "node:path";',
        "",
        "/** Doubles a number. */",
        "export function double(n: number): number {",
        "    return n * 2;",
        "}",
        "",
        "export function walk(n: number): number {",
        "    return n <= 0 ? 0 : n + walk(n - 1);",
        "}",
        "",
        'export const joined = join("a", "b");',
        "",
    ].join("\n");
    const TARGET = [
        "// target",
        "",
        "/** Old doc. */",
        "export function double(n: number): number {",
        "    return n + n;",
        "}",
        "",
        "export const tail = 1;",
        "",
    ].join("\n");
    const setup = (): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-copy-"));
        writeFileSync(join(dir, "src.ts"), SOURCE);
        writeFileSync(join(dir, "dst.ts"), TARGET);
        return dir;
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");

    test("by symbol: the doc comment comes along and the source is byte-identical afterwards", async () => {
        const dir = setup();
        const report = await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy" }],
        });

        expect(read(dir, "src.ts")).toBe(SOURCE);
        expect(read(dir, "dst.ts")).toContain("export function walk(n: number): number {\n    return n <= 0");
        expect(report.files.map((file) => file.file)).toEqual(["dst.ts"]);
    });

    test("the report says where the lines were and what they hash to", async () => {
        const dir = setup();
        const block = SOURCE.split("\n").slice(2, 6).join("\n");
        const report = await run({
            cwd: dir,
            verbose: false,
            dryRun: true,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "double", mode: "copy", at: "end" }],
        });
        const desc = report.files[0].ops[0].desc;

        expect(desc).toContain("src.ts:3-6");
        expect(desc).toContain(sha(block).slice(0, 12));
    });

    test("the paste op's result carries the pin as a field: mode, from, lines and the full sha256", async () => {
        const dir = setup();
        const block = SOURCE.split("\n").slice(2, 6).join("\n");
        const copied = await run({
            cwd: dir,
            verbose: false,
            dryRun: true,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "double", mode: "copy", label: "own label" }],
        });

        expect(copied.files[0].ops[0].pasted).toEqual({
            mode: "copy",
            from: "src.ts",
            lines: [3, 6],
            sha256: sha(block),
        });

        const moved = await run({
            cwd: dir,
            verbose: false,
            dryRun: true,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", at: { replace: { symbol: "double" } } }],
        });
        const paste = moved.files.find((file) => file.file === "dst.ts")?.ops[0];
        const cut = moved.files.find((file) => file.file === "src.ts")?.ops[0];
        expect(paste?.pasted).toMatchObject({ mode: "cut", from: "src.ts", lines: [8, 10] });
        expect(cut?.pasted).toBeUndefined();
    });

    test("by lines with a sha256 guard: a matching hash lands, a prefix of 8 is enough", async () => {
        const dir = setup();
        const block = SOURCE.split("\n").slice(7, 10).join("\n");
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", lines: [8, 10], mode: "copy", sha256: sha(block).slice(0, 8) }],
        });

        expect(read(dir, "dst.ts")).toContain(block);
        expect(read(dir, "src.ts")).toBe(SOURCE);
    });

    test("a stale line range refuses the batch, names the first line, and writes nothing", async () => {
        const dir = setup();
        const stale = sha(SOURCE.split("\n").slice(7, 10).join("\n"));
        // The file gained a line above the range after the caller read it.
        writeFileSync(join(dir, "src.ts"), `// new\n${SOURCE}`);
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", lines: [8, 10], mode: "copy", sha256: stale }],
        }).catch((err: unknown) => err);

        expect(failure).toMatchObject({ code: 2 });
        expect(String(failure)).toContain("the file changed since it was read");
        expect(String(failure)).toContain("The block starts with: export function walk");
        expect(read(dir, "dst.ts")).toBe(TARGET);
    });

    test("a 64-character guard that differs late shows the digest at the guard's length", async () => {
        const dir = setup();
        const real = sha(SOURCE.split("\n").slice(7, 10).join("\n"));
        const wrong = `${real.slice(0, 63)}${real[63] === "0" ? "1" : "0"}`;
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [{ from: "src.ts", to: "dst.ts", lines: [8, 10], mode: "copy", sha256: wrong }],
            }).catch((err: unknown) => err)
        );

        expect(failure).toContain(`hash to ${real}, not ${wrong}`);
    });

    test("a refusal that proposes a shorter range drops the old sha256 from the proposal", async () => {
        const dir = setup();
        const block = SOURCE.split("\n").slice(0, 6).join("\n");
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [
                    { from: "src.ts", to: "dst.ts", lines: [1, 6], mode: "copy", imports: "fix", sha256: sha(block) },
                ],
            }).catch((err: unknown) => err)
        );

        expect(failure).toContain("<<< copy to=dst.ts lines=3-6");
        expect(failure).not.toContain(`sha256=${sha(block)}`);
    });

    test("expectStart is the cheaper guard", async () => {
        const dir = setup();
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "dst.ts", lines: [8, 10], mode: "copy", expectStart: "export function nope" },
            ],
        }).catch((err: unknown) => err);

        expect(String(failure)).toContain("do not start with the expected text");
        await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "dst.ts", lines: [8, 10], mode: "copy", expectStart: "export function walk" },
            ],
        });
        expect(read(dir, "dst.ts")).toContain("export function walk");
    });

    test("a guard also protects a cut move", async () => {
        const dir = setup();
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", sha256: "00000000" }],
        }).catch((err: unknown) => err);

        expect(failure).toMatchObject({ code: 2 });
        expect(read(dir, "src.ts")).toBe(SOURCE);
    });

    test("by between markers", async () => {
        const dir = setup();
        await run({
            cwd: dir,
            verbose: false,
            moves: [
                {
                    from: "src.ts",
                    to: "dst.ts",
                    between: { start: "/** Doubles", end: "}" },
                    mode: "copy",
                },
            ],
        });

        expect(read(dir, "dst.ts")).toContain(
            "/** Doubles a number. */\nexport function double(n: number): number {\n    return n * 2;\n}"
        );
        expect(read(dir, "src.ts")).toBe(SOURCE);
    });

    test("at replace swaps a target declaration, doc comment included, for the block", async () => {
        const dir = setup();
        await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "dst.ts", symbol: "double", mode: "copy", at: { replace: { symbol: "double" } } },
            ],
        });

        expect(read(dir, "dst.ts")).toBe(
            [
                "// target",
                "",
                "/** Doubles a number. */",
                "export function double(n: number): number {",
                "    return n * 2;",
                "}",
                "",
                "export const tail = 1;",
                "",
            ].join("\n")
        );
        expect(read(dir, "src.ts")).toBe(SOURCE);
    });

    test("at replace by between swaps exactly the span", async () => {
        const dir = setup();
        await run({
            cwd: dir,
            verbose: false,
            moves: [
                {
                    from: "src.ts",
                    to: "dst.ts",
                    symbol: "joined",
                    mode: "copy",
                    at: { replace: { between: { start: "/** Old doc", end: "}" } } },
                },
            ],
        });

        expect(read(dir, "dst.ts")).toContain('export const joined = join("a", "b");');
        expect(read(dir, "dst.ts")).not.toContain("Old doc");
        expect(read(dir, "dst.ts")).toContain("export const tail");
    });

    test("at replace refuses a target symbol that is not there, or a target that does not exist", async () => {
        const dir = setup();
        const missing = await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", at: { replace: { symbol: "nope" } } },
            ],
        }).catch((err: unknown) => err);
        const noFile = await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "new.ts", symbol: "walk", mode: "copy", at: { replace: { symbol: "walk" } } },
            ],
        }).catch((err: unknown) => err);

        expect(String(missing)).toContain("copy: no declaration of nope in dst.ts");
        expect(String(noFile)).toContain("no anchor");
        expect(read(dir, "dst.ts")).toBe(TARGET);
    });

    test("a cut move can replace a target declaration too", async () => {
        const dir = setup();
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "double", at: { replace: { symbol: "double" } } }],
        });

        expect(read(dir, "src.ts")).not.toContain("export function double");
        expect(read(dir, "dst.ts")).toContain("return n * 2;");
        expect(read(dir, "dst.ts")).not.toContain("n + n");
    });

    test("imports=fix on a copy adds the target's imports, edits nothing else, and never self-imports", async () => {
        const dir = setup();
        writeFileSync(join(dir, "dst.ts"), "export const tail = 1;\n");
        const other = join(dir, "user.ts");
        writeFileSync(other, 'import { walk, joined } from "./src";\n\nexport const u = [walk, joined];\n');
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "joined", mode: "copy", imports: "fix" }],
        });

        expect(read(dir, "src.ts")).toBe(SOURCE);
        expect(readFileSync(other, "utf8")).toContain('import { walk, joined } from "./src";');
        expect(read(dir, "dst.ts")).toContain('import { join } from "node:path";');
        expect(read(dir, "dst.ts")).toContain('export const joined = join("a", "b");');

        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", imports: "fix" }],
        });
        expect(read(dir, "dst.ts")).not.toContain('from "./src"');
        expect(read(dir, "src.ts")).toBe(SOURCE);
    });

    test("a copy with imports=fix does not need imports=fix on the cuts that leave the same source", async () => {
        const dir = setup();
        await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "dst.ts", symbol: "joined", mode: "copy", imports: "fix" },
                { from: "src.ts", to: "dst.ts", symbol: "double" },
            ],
        });

        expect(read(dir, "src.ts")).not.toContain("export function double");
        expect(read(dir, "src.ts")).toContain("export function walk");
    });

    test("a copy with imports=fix never edits the source's imports, even beside a cut without imports=fix", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-copy-mixed-"));
        const source = [
            'import { readFileSync } from "node:fs";',
            'import { join } from "node:path";',
            "",
            "export function load(p: string): string {",
            '    return readFileSync(p, "utf8");',
            "}",
            "",
            'export const joined = join("a", "b");',
            "",
        ].join("\n");
        writeFileSync(join(dir, "src.ts"), source);
        writeFileSync(join(dir, "dst.ts"), "export const t = 1;\n");
        writeFileSync(join(dir, "other.ts"), "export const u = 1;\n");
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "src.ts", to: "dst.ts", symbol: "joined", mode: "copy", imports: "fix" },
                { from: "src.ts", to: "other.ts", symbol: "load" },
            ],
        });

        // The cut asked for no import fix, so the source keeps its now spare import, as a plain move does.
        expect(read(dir, "src.ts")).toContain('import { readFileSync } from "node:fs";');
        expect(read(dir, "dst.ts")).toContain('import { join } from "node:path";');
    });

    test("a sha256 shorter than 8 hex characters is refused as too short, not as a changed file", async () => {
        const dir = setup();
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", sha256: "abc" }],
        }).catch((err: unknown) => err);

        expect(String(failure)).toContain("sha256 takes 8 to 64 hex characters");
        expect(String(failure)).not.toContain("the file changed");
    });

    test("a copied block that uses an unexported helper proposes a copy of the helper, never a widen", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-copy-helper-"));
        writeFileSync(
            join(dir, "src.ts"),
            "function helper(n: number): number {\n    return n + 1;\n}\n\nexport function main(n: number): number {\n    return helper(n);\n}\n"
        );
        writeFileSync(join(dir, "dst.ts"), "export const t = 1;\n");
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [{ from: "src.ts", to: "dst.ts", symbol: "main", mode: "copy", imports: "fix" }],
            }).catch((err: unknown) => err)
        );

        expect(failure).toContain("copy: the copied code uses helper");
        expect(failure).toContain("<<< copy to=dst.ts symbol=helper imports=fix");
        expect(failure).not.toContain("visibility=widen");

        await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "dst.ts", symbol: "main", mode: "copy", imports: "fix" },
                { from: "src.ts", to: "dst.ts", symbol: "helper", mode: "copy", imports: "fix" },
            ],
        });
        expect(read(dir, "dst.ts")).not.toContain("import");
        expect(read(dir, "dst.ts")).toContain("function helper(n: number)");
    });

    test("a copy whose imports point outside the project warns about each one", async () => {
        const root = mkdtempSync(join(tmpdir(), "fr-copy-outside-"));
        mkdirSync(join(root, "seat"));
        mkdirSync(join(root, "proj"));
        writeFileSync(join(root, "seat", "types.ts"), "export type Token = string;\n");
        writeFileSync(
            join(root, "seat", "seat.ts"),
            'import type { Token } from "./types";\n\nexport function first(tokens: Token[]): Token | undefined {\n    return tokens[0];\n}\n'
        );
        writeFileSync(join(root, "proj", "dst.ts"), "export const t = 1;\n");
        const report = await run({
            cwd: join(root, "proj"),
            verbose: false,
            moves: [
                { from: join(root, "seat", "seat.ts"), to: "dst.ts", symbol: "first", mode: "copy", imports: "fix" },
            ],
        });

        expect((report.warnings ?? []).some((warning) => warning.includes("outside the project"))).toBe(true);
        expect(readFileSync(join(root, "proj", "dst.ts"), "utf8")).toContain("../seat/types");
    });

    test("a copy source that is not valid UTF-8 is refused before it is hashed or pasted", async () => {
        const dir = setup();
        writeFileSync(
            join(dir, "latin.ts"),
            Buffer.from([
                0x65, 0x78, 0x70, 0x6f, 0x72, 0x74, 0x20, 0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0x61, 0x20, 0x3d, 0x20,
                0x22, 0xe9, 0x22, 0x3b, 0x0a,
            ])
        );
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "latin.ts", to: "dst.ts", lines: [1, 1], mode: "copy" }],
        }).catch((err: unknown) => err);

        expect(String(failure)).toContain("latin.ts is not valid UTF-8");
        expect(read(dir, "dst.ts")).toBe(TARGET);
    });

    test("a replace whose target text occurs twice is refused instead of hitting the twin", async () => {
        const dir = setup();
        writeFileSync(join(dir, "dst.ts"), "// begin\nconst a = 1;\n// end\n\n// begin\nconst a = 1;\n// end\n");
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [
                {
                    from: "src.ts",
                    to: "dst.ts",
                    symbol: "joined",
                    mode: "copy",
                    at: { replace: { between: { start: "// begin", end: "// end" } } },
                },
            ],
        }).catch((err: unknown) => err);

        expect(String(failure)).toContain("occurs 2 times in dst.ts");
    });

    test("a label of the caller's own keeps the lines and the hash", async () => {
        const dir = setup();
        const report = await run({
            cwd: dir,
            verbose: false,
            dryRun: true,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", label: "lift walk" }],
        });

        expect(report.files[0].ops[0].desc).toMatch(/^lift walk \(src\.ts:8-10, sha256 [0-9a-f]{12}\)/);
    });

    test("imports=fix on a replace does not read the replaced declaration as a clash", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-copy-replace-imports-"));
        writeFileSync(join(dir, "fmt.ts"), 'export function format(): string {\n    return "x";\n}\n');
        writeFileSync(
            join(dir, "src.ts"),
            'import { format } from "./fmt";\n\nexport function render(): string {\n    return format();\n}\n'
        );
        writeFileSync(join(dir, "dst.ts"), 'export function format(): string {\n    return "old";\n}\n');
        await run({
            cwd: dir,
            verbose: false,
            moves: [
                {
                    from: "src.ts",
                    to: "dst.ts",
                    symbol: "render",
                    mode: "copy",
                    imports: "fix",
                    at: { replace: { symbol: "format" } },
                },
            ],
        });

        expect(read(dir, "dst.ts")).toBe(
            'import { format } from "./fmt";\n\nexport function render(): string {\n    return format();\n}\n'
        );
    });

    test("evaluator round: decorators, CRLF, symlinks, the phantom last line, re-runs and twins", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-copy-eval-"));
        writeFileSync(
            join(dir, "dec.ts"),
            "@B()\n@Other({\n    a: 1,\n})\nexport class Svc {}\n\nexport const z = 1;\n"
        );
        writeFileSync(join(dir, "crlf.ts"), "export function f() {\r\n    return 1;\r\n}\r\n");
        writeFileSync(join(dir, "uni.ts"), "export function ž(): number {\n    return 1;\n}\n");
        writeFileSync(join(dir, "abcd.ts"), "a\nb\nc\nd\n");
        writeFileSync(join(dir, "t.ts"), "export const t = 1;\n");
        symlinkSync(join(dir, "dec.ts"), join(dir, "link.ts"));
        const warnings: string[] = [];
        const go = (moves: Parameters<typeof run>[0]["moves"]) =>
            run({ cwd: dir, verbose: false, moves }).catch((err: unknown) => err);

        await go([{ from: "dec.ts", to: "new-dec.ts", symbol: "Svc", mode: "copy" }]);
        expect(read(dir, "new-dec.ts")).toBe("@B()\n@Other({\n    a: 1,\n})\nexport class Svc {}\n");

        await go([{ from: "crlf.ts", to: "t.ts", symbol: "f", mode: "copy" }]);
        // The target keeps its own line endings: the CRLF block lands as LF in an LF file.
        expect(read(dir, "t.ts")).toBe("export const t = 1;\n\nexport function f() {\n    return 1;\n}\n");

        await go([{ from: "uni.ts", to: "new-uni.ts", symbol: "ž", mode: "copy" }]);
        expect(read(dir, "new-uni.ts")).toContain("export function ž()");

        expect(String(await go([{ from: "dec.ts", to: "link.ts", symbol: "Svc", mode: "copy" }]))).toContain(
            "are the same file"
        );
        expect(String(await go([{ from: "abcd.ts", to: "t.ts", lines: [5, 5], mode: "copy" }]))).toContain(
            "outside abcd.ts (4 lines)"
        );

        const rerun = expandMoves(
            [{ from: "dec.ts", to: "new-dec.ts", symbol: "Svc", mode: "copy", at: { replace: { symbol: "Svc" } } }],
            { cwd: dir, onWarning: (message) => warnings.push(message) }
        );
        expect(rerun).toEqual([]);
        expect(warnings.at(-1)).toContain("already holds this exact block");

        expandMoves(
            [
                { from: "uni.ts", to: "new-uni.ts", symbol: "ž", mode: "copy" },
                { from: "uni.ts", to: "new-uni.ts", symbol: "ž", mode: "copy" },
            ],
            { cwd: dir, onWarning: (message) => warnings.push(message) }
        );
        expect(warnings.some((message) => message.includes("already declares ž"))).toBe(true);
        expect(warnings.some((message) => message.includes("more than once"))).toBe(true);
    });

    test("a copy drops the target's import of the copied name from the source, and refuses one from elsewhere", async () => {
        const dir = setup();
        writeFileSync(join(dir, "dst.ts"), 'import { walk } from "./src";\n\nexport const w = walk(1);\n');
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", imports: "fix" }],
        });
        expect(read(dir, "dst.ts")).not.toContain("import { walk }");
        expect(read(dir, "dst.ts")).toContain("export function walk(n: number)");

        writeFileSync(join(dir, "other.ts"), "export function walk(): number {\n    return 0;\n}\n");
        writeFileSync(join(dir, "dst.ts"), 'import { walk } from "./other";\n\nexport const w = walk();\n');
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", imports: "fix" }],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain('dst.ts already imports walk ("./other")');
    });

    test("a fixed copy that uses what an unfixed sibling cut takes away is refused", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-copy-sibling-"));
        writeFileSync(
            join(dir, "src.ts"),
            "export function helper(): number {\n    return 1;\n}\n\nexport function copied(): number {\n    return helper();\n}\n"
        );
        writeFileSync(join(dir, "dst.ts"), "export const t = 1;\n");
        writeFileSync(join(dir, "other.ts"), "export const u = 1;\n");
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [
                    { from: "src.ts", to: "dst.ts", symbol: "copied", mode: "copy", imports: "fix" },
                    { from: "src.ts", to: "other.ts", symbol: "helper" },
                ],
            }).catch((err: unknown) => err)
        );

        expect(failure).toContain("which a move without imports=fix takes out of src.ts");
        expect(failure).toContain("<<< move to=other.ts symbol=helper imports=fix");
    });

    test("a replace ignores a copy of the declaration's text that does not start a line", async () => {
        const dir = setup();
        writeFileSync(join(dir, "dst.ts"), 'export const joined = 1;\nconst sample = "export const joined = 1;";\n');
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "src.ts", to: "dst.ts", symbol: "joined", mode: "copy", at: { replace: { symbol: "joined" } } },
            ],
        });

        expect(read(dir, "dst.ts")).toBe(
            'export const joined = join("a", "b");\nconst sample = "export const joined = 1;";\n'
        );
    });

    test("round 3: a shared line, a hard link, a retry marker with its body, and a copied-from file that a cut edits", async () => {
        const dir = setup();
        writeFileSync(join(dir, "dst.ts"), "export const joined = 1; export const keep = 2;\n");
        const shared = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [
                    {
                        from: "src.ts",
                        to: "dst.ts",
                        symbol: "joined",
                        mode: "copy",
                        at: { replace: { symbol: "joined" } },
                    },
                ],
            }).catch((err: unknown) => err)
        );
        expect(shared).toContain("shares its last line (1) with `export const keep = 2;`");

        linkSync(join(dir, "src.ts"), join(dir, "hard.ts"));
        const hard = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [{ from: "src.ts", to: "hard.ts", symbol: "walk", mode: "copy" }],
            }).catch((err: unknown) => err)
        );
        expect(hard).toContain("are the same file");
        expect(read(dir, "src.ts")).toBe(SOURCE);

        writeFileSync(join(dir, "A.swift"), "func hello() {}\n");
        // A refusal's proposed marker keeps the at= body: a copy into another language is refused with one.
        writeFileSync(join(dir, "B.ts"), "export function hello() {\n    return 1;\n}\n");
        const swift = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [
                    {
                        from: "A.swift",
                        to: "B.ts",
                        symbol: "hello",
                        mode: "copy",
                        imports: "fix",
                        at: { replace: { symbol: "hello" } },
                    },
                ],
            }).catch((err: unknown) => err)
        );
        expect(swift).toContain("copy: A.swift and B.ts are different languages");
        expect(swift).toContain("<<< copy to=B.swift symbol=hello at=replace imports=fix\n    hello\n    >>>");

        // src.ts is copied from AND cut from: its expect: must run against the file after the cut.
        writeFileSync(join(dir, "dst.ts"), "export const t = 1;\n");
        const cutToo = String(
            await (async () => {
                try {
                    parseSpec({
                        text: "@@ src.ts\nabsent: export function double\n<<< copy to=dst.ts symbol=walk\n>>>\n<<< move to=dst.ts symbol=double\n>>>\n",
                        cwd: dir,
                    });
                    return "parsed";
                } catch (err) {
                    return String(err);
                }
            })()
        );
        expect(cutToo).toBe("parsed");
    });

    test("round 4: an aliased import of the copied name clashes, and an import fix of the copy source keeps its checks", async () => {
        const dir = setup();
        writeFileSync(join(dir, "dst.ts"), 'import { double as walk } from "./src";\n\nexport const w = walk(1);\n');
        const aliased = String(
            await run({
                cwd: dir,
                verbose: false,
                moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", imports: "fix" }],
            }).catch((err: unknown) => err)
        );
        expect(aliased).toContain('dst.ts already imports walk ("./src")');

        // src.ts imports from lib.ts; a cut with imports=fix out of lib.ts re-points src.ts, so src.ts is edited and
        // its absent: runs on the edited file instead of being checked early and dropped.
        writeFileSync(join(dir, "lib.ts"), "export function one(): number {\n    return 1;\n}\n");
        writeFileSync(join(dir, "src.ts"), `import { one } from "./lib";\n\n${SOURCE}export const o = one();\n`);
        writeFileSync(join(dir, "dst.ts"), "export const t = 1;\n");
        const edits = parseSpec({
            text: '@@ src.ts\nabsent: from "./lib"\n<<< copy to=dst.ts symbol=walk\n>>>\n@@ lib.ts\n<<< move to=one.ts symbol=one imports=fix\n>>>\n',
            cwd: dir,
        });
        expect(edits.find((edit) => edit.file === "src.ts")?.absentAfter).toEqual(['from "./lib"']);
    });

    test("visibility=widen on a copy is refused, because a copy never edits its source", async () => {
        const dir = setup();
        const failure = await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", imports: "fix", visibility: "widen" },
            ],
        }).catch((err: unknown) => err);

        expect(String(failure)).toContain("a copy never edits its source");
        expect(read(dir, "dst.ts")).toBe(TARGET);
    });
});

describe("an import whose module runs code at load stays bare", () => {
    const REGISTER =
        'export const registry: string[] = [];\n\nexport function add(name: string): void {\n    registry.push(name);\n}\n\nadd("boot");\n';
    const PLAIN =
        "export const registry: string[] = [];\n\nexport function add(name: string): void {\n    registry.push(name);\n}\n";
    const setup = (lib: string): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-bare-"));
        writeFileSync(join(dir, "register.ts"), lib);
        writeFileSync(
            join(dir, "src.ts"),
            'import { add } from "./register";\n\nexport function boot(): void {\n    add("x");\n}\n\nexport const keep = 1;\n'
        );
        return dir;
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");

    test('a move that takes the source\'s last binding of a module with a top-level call keeps import "./register"', async () => {
        const dir = setup(REGISTER);
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "boot.ts", symbol: "boot", imports: "fix" }],
        });
        expect(read(dir, "src.ts")).toBe('import "./register";\n\nexport const keep = 1;\n');
        expect(read(dir, "boot.ts")).toContain('import { add } from "./register";');
    });

    test("the same move drops the line when the module only declares", async () => {
        const dir = setup(PLAIN);
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "boot.ts", symbol: "boot", imports: "fix" }],
        });
        expect(read(dir, "src.ts")).toBe("export const keep = 1;\n");
    });

    test("an importer re-pointed away from a module with load-time code keeps it bare", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-bare-importer-"));
        writeFileSync(
            join(dir, "lib.ts"),
            'export function hello(): string {\n    return "hi";\n}\n\nconsole.log("lib loaded");\n'
        );
        writeFileSync(join(dir, "user.ts"), 'import { hello } from "./lib";\n\nexport const u = hello();\n');
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "lib.ts", to: "hello.ts", symbol: "hello", imports: "fix" }],
        });
        const user = read(dir, "user.ts");
        expect(user).toContain('import "./lib";');
        expect(user).toContain('import { hello } from "./hello";');
    });

    test("a copy that replaces the target's import of a module with load-time code keeps it bare", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-bare-copy-"));
        writeFileSync(
            join(dir, "src.ts"),
            'export function walk(): number {\n    return 1;\n}\n\nconsole.log("src loaded");\n'
        );
        writeFileSync(join(dir, "dst.ts"), 'import { walk } from "./src";\n\nexport const w = walk();\n');
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "walk", mode: "copy", imports: "fix" }],
        });
        const dst = read(dir, "dst.ts");
        expect(dst).toContain('import "./src";');
        expect(dst).not.toContain("import { walk }");
        expect(dst).toContain("export function walk(): number {");
    });

    test("runsAtLoadText reads top-level statements only", () => {
        const declares = [
            '"use strict";',
            'import { a } from "./a";',
            "export const x = {",
            "    if: 1,",
            "};",
            "export default class Box {}",
            "export class Sealed {}",
            "declare global {",
            "    interface Window { x: number }",
            "}",
            "export { x as y };",
            'export * from "./b";',
            "// registerAll();",
            "const big = `",
            "registerAll();",
            "`;",
            "export type T = string;",
        ].join("\n");
        expect(runsAtLoadText(declares)).toBe(false);
        expect(runsAtLoadText(`${declares}\nregisterAll();\n`)).toBe(true);
        expect(runsAtLoadText("if (process.env.X) {\n    setup();\n}\n")).toBe(true);
        expect(runsAtLoadText("module.exports = { a: 1 };\n")).toBe(true);
        expect(runsAtLoadText("export function f(): void {\n    sideEffect();\n}\n")).toBe(false);
        // Second evaluation (E8): decorators, export default of a call, top-level await, an indented call.
        expect(runsAtLoadText("@sealed\nexport class K {}\n")).toBe(true);
        expect(runsAtLoadText("export default register();\n")).toBe(true);
        expect(runsAtLoadText("export default Box;\n")).toBe(false);
        expect(runsAtLoadText("export const cfg = await init();\n")).toBe(true);
        expect(runsAtLoadText("export function f(): void {}\n  register();\n")).toBe(true);
        expect(runsAtLoadText("export const o = [1, 2]\n    .length;\n")).toBe(false);
        // PR #914 round 1: an initializer that calls something runs it at load; a literal or a function does not.
        expect(runsAtLoadText("export const o = make()\n    .chain();\n")).toBe(true);
        expect(runsAtLoadText('export const installed = registry.set("ready", true);\n')).toBe(true);
        expect(runsAtLoadText("export const m = new Map<string, number>();\n")).toBe(true);
        expect(runsAtLoadText("export const late = (() => setup())();\n")).toBe(true);
        expect(runsAtLoadText("export const q = sql`select 1`;\n")).toBe(true);
        expect(runsAtLoadText('export const n = 1;\nexport const s = "a(b)";\nlet x;\n')).toBe(false);
        expect(runsAtLoadText("export const f = (a: number): number => compute(a);\n")).toBe(false);
        expect(runsAtLoadText("export const g = async (): Promise<void> => {\n    await run();\n};\n")).toBe(false);
        expect(runsAtLoadText("export const h = function named(): void {\n    run();\n};\n")).toBe(false);
        expect(
            runsAtLoadText("export const o2 = {\n    m(): void {\n        run();\n    },\n    k: [1, { a: 2 }],\n};\n")
        ).toBe(false);
        expect(runsAtLoadText("export const t: (s: string) => void = (s) => log(s);\n")).toBe(false);
    });

    test("a type import never stays bare", async () => {
        const dir = setup(REGISTER);
        writeFileSync(
            join(dir, "src.ts"),
            'import type { Name } from "./register";\n\nexport function boot(n: Name): Name {\n    return n;\n}\n\nexport const keep = 1;\n'
        );
        writeFileSync(join(dir, "register.ts"), `${REGISTER}export type Name = string;\n`);
        await run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "boot.ts", symbol: "boot", imports: "fix" }],
        });
        expect(read(dir, "src.ts")).toBe("export const keep = 1;\n");
    });
});

describe("a block ends at its closing character, and code after it on the line is refused", () => {
    const setupDir = (dst: string): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-shared-"));
        writeFileSync(join(dir, "src.ts"), "export function a(): number {\n    return 2;\n}\n");
        writeFileSync(join(dir, "dst.ts"), dst);
        return dir;
    };
    const replaceA = (dir: string): Promise<unknown> =>
        run({
            cwd: dir,
            verbose: false,
            moves: [{ from: "src.ts", to: "dst.ts", symbol: "a", mode: "copy", at: { replace: { symbol: "a" } } }],
        });

    test("a one-line function with statements inside is replaced", async () => {
        const dir = setupDir("export function a() { const b = 1; const c = 2; }\nexport const tail = 1;\n");
        await replaceA(dir);
        expect(readFileSync(join(dir, "dst.ts"), "utf8")).toBe(
            "export function a(): number {\n    return 2;\n}\nexport const tail = 1;\n"
        );
    });

    test("a closing line with only a comment after it is replaced", async () => {
        const dir = setupDir("export const a = () => {\n    return 1;\n}; // note\nexport const tail = 1;\n");
        await replaceA(dir);
        expect(readFileSync(join(dir, "dst.ts"), "utf8")).toBe(
            "export function a(): number {\n    return 2;\n}\nexport const tail = 1;\n"
        );
    });

    test("a declaration that shares its line with another is refused, naming the rest", async () => {
        const dir = setupDir("export const a = 1; export const keep = 2;\n");
        const failure = String(await replaceA(dir).catch((err: unknown) => err));
        expect(failure).toContain("shares its last line (1) with `export const keep = 2;`");
        expect(readFileSync(join(dir, "dst.ts"), "utf8")).toBe("export const a = 1; export const keep = 2;\n");
    });

    test("a move by symbol stops at the first ; even before a trailing comment", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-shared-move-"));
        writeFileSync(join(dir, "src.ts"), "export const a = 1; // note\nexport const b = 2;\n");
        await run({ cwd: dir, verbose: false, moves: [{ from: "src.ts", to: "dst.ts", symbol: "a" }] });
        expect(readFileSync(join(dir, "src.ts"), "utf8")).toBe("export const b = 2;\n");
        expect(readFileSync(join(dir, "dst.ts"), "utf8")).toBe("export const a = 1; // note\n");
    });

    test("a move and a delete by symbol refuse a shared last line", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-shared-delete-"));
        writeFileSync(join(dir, "src.ts"), "export const a = 1; export const b = 2;\n");
        const moved = String(
            await run({ cwd: dir, verbose: false, moves: [{ from: "src.ts", to: "dst.ts", symbol: "a" }] }).catch(
                (err: unknown) => err
            )
        );
        expect(moved).toContain("shares its last line (1) with `export const b = 2;`");
        expect(() => parseSpec({ text: "@@ src.ts\n<<< delete symbol=a\n>>>\n", cwd: dir })).toThrow(
            "shares its last line (1) with `export const b = 2;`"
        );
        expect(readFileSync(join(dir, "src.ts"), "utf8")).toBe("export const a = 1; export const b = 2;\n");
    });
});

describe("a replace with imports=fix drops the target imports only the old declaration used", () => {
    const setupDir = (): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-replace-cleanup-"));
        writeFileSync(join(dir, "src.ts"), 'export function build(): string {\n    return "new";\n}\n');
        writeFileSync(
            join(dir, "a.ts"),
            [
                'import { join, resolve } from "node:path";',
                'import fs from "node:fs";',
                "",
                "export function build(): string {",
                '    return join("a", "b") + String(fs.existsSync("x"));',
                "}",
                "",
                'export const root = resolve(".");',
                "",
            ].join("\n")
        );
        return dir;
    };
    const replace = (dir: string, imports?: "fix"): Promise<unknown> =>
        run({
            cwd: dir,
            verbose: false,
            moves: [
                {
                    from: "src.ts",
                    to: "a.ts",
                    symbol: "build",
                    mode: "copy",
                    at: { replace: { symbol: "build" } },
                    ...(imports === undefined ? {} : { imports }),
                },
            ],
        });

    test("join and the default fs go, resolve stays", async () => {
        const dir = setupDir();
        await replace(dir, "fix");
        expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe(
            [
                'import { resolve } from "node:path";',
                "",
                "export function build(): string {",
                '    return "new";',
                "}",
                "",
                'export const root = resolve(".");',
                "",
            ].join("\n")
        );
    });

    test("without imports=fix the imports stay", async () => {
        const dir = setupDir();
        await replace(dir);
        expect(readFileSync(join(dir, "a.ts"), "utf8")).toContain('import { join, resolve } from "node:path";');
    });
});

describe("imports=fix on a Swift or PHP copy", () => {
    // These tests read the planner's output; the post-write syntax check (`swiftc`, `php -l`) only adds spawn
    // time, which ran past the per-test timeout and the per-file ceiling on CI, so every run() here skips it.
    const put = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const CLOCK = "import Foundation\n\nfunc stamp() -> String {\n    Date().description\n}\n";

    test("a Swift copy adds the target's import Foundation and leaves the source byte-identical", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-swift-copy-"));
        put(dir, { "seat/Clock.swift": CLOCK, "App/Main.swift": "func run() {}\n" });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "seat/Clock.swift", to: "App/Main.swift", symbol: "stamp", mode: "copy", imports: "fix" }],
        });
        expect(read(dir, "seat/Clock.swift")).toBe(CLOCK);
        expect(read(dir, "App/Main.swift")).toBe(
            "import Foundation\n\nfunc run() {}\n\nfunc stamp() -> String {\n    Date().description\n}\n"
        );
    });

    test("a Swift copy that uses a private helper of its source is refused with the copy that brings it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-swift-copy-private-"));
        put(dir, {
            "seat/Clock.swift":
                'private func pad(_ s: String) -> String { s }\n\nfunc stamp() -> String {\n    pad("x")\n}\n',
            "App/Main.swift": "func run() {}\n",
        });
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                moves: [
                    { from: "seat/Clock.swift", to: "App/Main.swift", symbol: "stamp", mode: "copy", imports: "fix" },
                ],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain("the copied code uses pad, which is private to seat/Clock.swift");
        expect(failure).toContain("<<< copy to=App/Main.swift symbol=pad imports=fix");
        expect(read(dir, "App/Main.swift")).toBe("func run() {}\n");
    });

    test("a Swift replace with imports=fix does not read the replaced declaration as the target's own", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-swift-copy-replace-"));
        put(dir, {
            "seat/Clock.swift":
                'private func pad(_ s: String) -> String { s }\n\nfunc stamp() -> String {\n    pad("x")\n}\n',
            "App/Main.swift": 'func stamp() -> String {\n    pad("old")\n}\n\nfunc run() {}\n',
        });
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                moves: [
                    {
                        from: "seat/Clock.swift",
                        to: "App/Main.swift",
                        symbol: "stamp",
                        mode: "copy",
                        imports: "fix",
                        at: { replace: { symbol: "stamp" } },
                    },
                ],
            }).catch((err: unknown) => err)
        );
        // The target's old stamp() is gone after the swap, so pad stays unreachable: refused, not passed by the old code.
        expect(failure).toContain("the copied code uses pad");

        put(dir, {
            "App/Main.swift":
                'func stamp() -> String {\n    "old"\n}\n\nprivate func pad(_ s: String) -> String { s }\n',
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                {
                    from: "seat/Clock.swift",
                    to: "App/Main.swift",
                    symbol: "stamp",
                    mode: "copy",
                    imports: "fix",
                    at: { replace: { symbol: "stamp" } },
                },
            ],
        });
        expect(report.warnings ?? []).toEqual([]);
        expect(read(dir, "App/Main.swift")).toBe(
            'func stamp() -> String {\n    pad("x")\n}\n\nprivate func pad(_ s: String) -> String { s }\n'
        );
    });

    test("a Swift copy inside one module warns that the declaration is now there twice", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-swift-copy-twice-"));
        put(dir, {
            "Package.swift":
                '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "Demo",\n    targets: [\n        .executableTarget(name: "App", path: "App"),\n    ]\n)\n',
            "App/Clock.swift": CLOCK,
            "App/Main.swift": "func run() {}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "App/Clock.swift", to: "App/Main.swift", symbol: "stamp", mode: "copy", imports: "fix" }],
        });
        expect((report.warnings ?? []).join("\n")).toContain(
            "stamp (App/Clock.swift) is now declared twice in module App"
        );
    });

    const PHP_PROJECT = {
        "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
        "app/Values/Money.php": [
            "<?php",
            "",
            "namespace App\\Values;",
            "",
            "use App\\Support\\Currency;",
            "",
            "class Money",
            "{",
            "    public function currency(): Currency",
            "    {",
            "        return new Currency();",
            "    }",
            "}",
            "",
        ].join("\n"),
        "app/Billing/Invoice.php": [
            "<?php",
            "",
            "namespace App\\Billing;",
            "",
            "use App\\Values\\Money;",
            "",
            "class Invoice",
            "{",
            "    public function total(): Money",
            "    {",
            "        return new Money();",
            "    }",
            "}",
            "",
        ].join("\n"),
    };

    test("a PHP copy adds the use lines, drops the target's use of the copied class, and leaves the source", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-php-copy-"));
        put(dir, PHP_PROJECT);
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                {
                    from: "app/Values/Money.php",
                    to: "app/Billing/Invoice.php",
                    symbol: "Money",
                    mode: "copy",
                    imports: "fix",
                },
            ],
        });
        expect(read(dir, "app/Values/Money.php")).toBe(PHP_PROJECT["app/Values/Money.php"]);
        const invoice = read(dir, "app/Billing/Invoice.php");
        expect(invoice).toContain("use App\\Support\\Currency;");
        expect(invoice).not.toContain("use App\\Values\\Money;");
        expect(invoice).toContain("class Money\n{");
    });

    test("a PHP copy whose class the target imports from elsewhere is refused", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-php-copy-clash-"));
        put(dir, {
            ...PHP_PROJECT,
            "app/Billing/Invoice.php": PHP_PROJECT["app/Billing/Invoice.php"].replace(
                "use App\\Values\\Money;",
                "use Vendor\\Money;"
            ),
        });
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                moves: [
                    {
                        from: "app/Values/Money.php",
                        to: "app/Billing/Invoice.php",
                        symbol: "Money",
                        mode: "copy",
                        imports: "fix",
                    },
                ],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain("already imports Vendor\\Money as Money, and the copy declares Money there");
    });

    test("a PHP replace with imports=fix drops the use lines only the old class used", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-php-copy-replace-"));
        put(dir, {
            "seat/Total.php":
                "<?php\n\nnamespace App\\Billing;\n\nuse App\\Support\\Rate;\n\nclass Total\n{\n    public function rate(): Rate\n    {\n        return new Rate();\n    }\n}\n",
            "app/Billing/Total.php": [
                "<?php",
                "",
                "namespace App\\Billing;",
                "",
                "use App\\Support\\Currency;",
                "use App\\Support\\Rate;",
                "",
                "class Total",
                "{",
                "    public function currency(Currency $c): Rate",
                "    {",
                "        return new Rate();",
                "    }",
                "}",
                "",
            ].join("\n"),
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                {
                    from: "seat/Total.php",
                    to: "app/Billing/Total.php",
                    symbol: "Total",
                    mode: "copy",
                    imports: "fix",
                    at: { replace: { symbol: "Total" } },
                },
            ],
        });
        const total = read(dir, "app/Billing/Total.php");
        expect(total).not.toContain("use App\\Support\\Currency;");
        expect(total).toContain("use App\\Support\\Rate;");
        expect(total).toContain("public function rate(): Rate");
    });
});

describe("second evaluation: docs evaluator findings", () => {
    // These tests read the planner's output; the post-write syntax check (`swiftc`, `php -l`) only adds spawn
    // time, which ran past the per-test timeout and the per-file ceiling on CI, so every run() here skips it.
    const put = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const SWIFT_PACKAGE =
        '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "Demo",\n    targets: [\n        .executableTarget(name: "App", path: "App"),\n    ]\n)\n';

    test("F1: a PHP copy imports a bare name of the seat's namespace found by the target's PSR-4 map, and warns about one found nowhere", async () => {
        const root = mkdtempSync(join(tmpdir(), "fr-eval2-f1-"));
        const dir = join(root, "proj");
        put(root, {
            "seat/Percent.php":
                "<?php\n\nnamespace App\\Values;\n\nclass Percent\n{\n    public function of(Money $m): Helper\n    {\n        return new Helper($m);\n    }\n}\n",
            "proj/composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "proj/app/Values/Money.php": "<?php\n\nnamespace App\\Values;\n\nclass Money\n{\n}\n",
            "proj/app/Services/Report.php": "<?php\n\nnamespace App\\Services;\n\nclass Report\n{\n}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                {
                    from: join(root, "seat/Percent.php"),
                    to: "app/Services/Report.php",
                    symbol: "Percent",
                    mode: "copy",
                    imports: "fix",
                },
            ],
        });
        expect(read(dir, "app/Services/Report.php")).toContain("use App\\Values\\Money;");
        const warnings = (report.warnings ?? []).join("\n");
        expect(warnings).toContain("the code names Helper, which in");
        expect(warnings).toContain("`use App\\Values\\Helper;`");
    });

    test("F2: a PHP copy whose name clashes with a target use is refused as a copy, with a fix in the target", async () => {
        const root = mkdtempSync(join(tmpdir(), "fr-eval2-f2-"));
        put(root, {
            "seat/Mixed.php":
                "<?php\n\nnamespace Seat;\n\nuse Vendor\\Lib\\Rounder;\n\nclass Mixed\n{\n    public function r(): Rounder\n    {\n        return new Rounder();\n    }\n}\n",
            "proj/app/Services/Report.php":
                "<?php\n\nnamespace App\\Services;\n\nuse Other\\Rounder;\n\nclass Report\n{\n    public function r(): Rounder\n    {\n        return new Rounder();\n    }\n}\n",
        });
        const failure = String(
            await run({
                cwd: join(root, "proj"),
                verbose: false,
                syntaxCheck: false,
                moves: [
                    {
                        from: join(root, "seat/Mixed.php"),
                        to: "app/Services/Report.php",
                        symbol: "Mixed",
                        mode: "copy",
                        imports: "fix",
                    },
                ],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain("copy: the copied code means Vendor\\Lib\\Rounder by Rounder");
        expect(failure).toContain("`use Other\\Rounder as OtherRounder;` in app/Services/Report.php");
    });

    test("F3: a refusal names a source outside the project by its absolute path", async () => {
        const root = mkdtempSync(join(tmpdir(), "fr-eval2-f3-"));
        put(root, {
            "seat/Clock.swift":
                'private func pad(_ s: String) -> String { s }\n\nfunc stamp() -> String {\n    pad("x")\n}\n',
            "proj/App/Main.swift": "func run() {}\n",
        });
        const failure = String(
            await run({
                cwd: join(root, "proj"),
                verbose: false,
                syntaxCheck: false,
                moves: [
                    {
                        from: join(root, "seat/Clock.swift"),
                        to: "App/Main.swift",
                        symbol: "stamp",
                        mode: "copy",
                        imports: "fix",
                    },
                ],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain(`private to ${join(root, "seat/Clock.swift")}`);
        expect(failure).not.toContain("../");
    });

    test("F4: a Swift copy warns when another file of the target's module declares the name", async () => {
        const root = mkdtempSync(join(tmpdir(), "fr-eval2-f4-"));
        put(root, {
            "seat/Tick.swift": "struct Tick {\n    let n: Int\n}\n",
            "proj/Package.swift": SWIFT_PACKAGE,
            "proj/App/Models.swift": "struct Tick {\n}\n",
            "proj/App/Main.swift": "func run() {}\n",
        });
        const report = await run({
            cwd: join(root, "proj"),
            verbose: false,
            syntaxCheck: false,
            moves: [
                {
                    from: join(root, "seat/Tick.swift"),
                    to: "App/Main.swift",
                    symbol: "Tick",
                    mode: "copy",
                    imports: "fix",
                },
            ],
        });
        expect((report.warnings ?? []).join("\n")).toContain(
            "Tick (App/Models.swift) is now declared twice in module App"
        );
    });

    test("F5: the fix for a Swift #if import leaves a blank line above the code", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-eval2-f5-"));
        put(dir, {
            "seat/View.swift": "#if canImport(UIKit)\nimport UIKit\n#endif\n\nfunc paint() {}\n",
            "App/Main.swift": "func run() {}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "seat/View.swift", to: "App/Main.swift", symbol: "paint", mode: "copy", imports: "fix" }],
        });
        expect((report.warnings ?? []).join("\n")).toContain("#endif\n    \n    func run() {}");
    });
});

describe("second evaluation: engine evaluator findings", () => {
    // These tests read the planner's output; the post-write syntax check (`swiftc`, `php -l`) only adds spawn
    // time, which ran past the per-test timeout and the per-file ceiling on CI, so every run() here skips it.
    const put = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");

    test("E1: a declaration without ; ends with its line (Swift, and TypeScript without semicolons)", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e1-"));
        put(dir, {
            "a.swift": "var a: Int = 1\nvar b: Int = 2\nlet c = [\n    1,\n]\ntypealias T = Int\nfunc f() {}\n",
            "a.ts": "export const n = 1\nexport const m = 2\nexport const arrow = () =>\n    n + m\nexport const re = /x/\n",
        });
        const edits = parseSpec({ text: "@@ a.swift\n<<< delete symbol=b\n>>>\n", cwd: dir });
        await run({ cwd: dir, verbose: false, syntaxCheck: false, edits });
        expect(read(dir, "a.swift")).toBe("var a: Int = 1\nlet c = [\n    1,\n]\ntypealias T = Int\nfunc f() {}\n");
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "a.ts", to: "b.ts", symbol: "arrow" },
                { from: "a.ts", to: "b.ts", symbol: "re" },
            ],
        });
        expect(read(dir, "a.ts")).toBe("export const n = 1\nexport const m = 2\n");
        expect(read(dir, "b.ts")).toContain("export const arrow = () =>\n    n + m\n");
        expect(read(dir, "b.ts")).toContain("export const re = /x/");
    });

    test("E2 and E3: a value goes on after its } (+ on the next line, as const, .bind, .a)", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e2-"));
        put(dir, {
            "a.ts": [
                "export const sum = {",
                "    a: 1,",
                "}",
                '    + "x";',
                "export const w = { a: 1 } as const;",
                "export const z = function () {",
                "    return 1;",
                "}.bind(null);",
                "export const v = { a: 1 }.a;",
                "export const keep = 1;",
                "",
            ].join("\n"),
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: ["sum", "w", "z", "v"].map((symbol) => ({ from: "a.ts", to: "b.ts", symbol })),
        });
        expect(read(dir, "a.ts")).toBe("export const keep = 1;\n");
        expect(read(dir, "b.ts")).toContain('}\n    + "x";');
        expect(read(dir, "b.ts")).toContain("}.bind(null);");
    });

    test("E5: a default binding only the moved or replaced code used leaves a mixed import", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e5-"));
        put(dir, {
            "deps.ts": "export default function def(): number {\n    return 1;\n}\n\nexport const named = 2;\n",
            "src.ts":
                'import def, { named } from "./deps";\n\nexport function useDef(): number {\n    return def();\n}\n\nexport const n = named;\n',
            "seat.ts": "export function build(): number {\n    return 3;\n}\n",
            "dst.ts":
                'import deflt, { named } from "./deps";\n\nexport function build(): number {\n    return deflt() + named;\n}\n\nexport const m = named;\n',
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "src.ts", to: "moved.ts", symbol: "useDef", imports: "fix" },
                {
                    from: "seat.ts",
                    to: "dst.ts",
                    symbol: "build",
                    mode: "copy",
                    imports: "fix",
                    at: { replace: { symbol: "build" } },
                },
            ],
        });
        expect(read(dir, "src.ts")).toStartWith('import { named } from "./deps";');
        expect(read(dir, "dst.ts")).toStartWith('import { named } from "./deps";');
    });

    test("E6: PHP constants: a moved const is followed, and a use const only the moved code used goes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e6-"));
        put(dir, {
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/Fn/consts.php": "<?php\n\nnamespace App\\Fn;\n\nconst LIMIT = 10;\n\nconst OTHER = 1;\n",
            "app/Http/User.php":
                "<?php\n\nnamespace App\\Http;\n\nuse const App\\Fn\\LIMIT;\n\nfunction cap(): int\n{\n    return LIMIT;\n}\n",
            "app/Fn/Sib.php": "<?php\n\nnamespace App\\Fn;\n\nfunction sib(): int\n{\n    return LIMIT;\n}\n",
            "app/Http/Ctl.php":
                "<?php\n\nnamespace App\\Http;\n\nuse const App\\Fn\\OTHER;\n\nfunction other(): int\n{\n    return OTHER;\n}\n\nfunction keep(): int\n{\n    return 1;\n}\n",
        });
        await run({
            cwd: dir,
            verbose: false,
            moves: [
                { from: "app/Fn/consts.php", to: "app/Lib/consts.php", symbol: "LIMIT", imports: "fix" },
                { from: "app/Http/Ctl.php", to: "app/Http/Other.php", symbol: "other", imports: "fix" },
            ],
            // The planner is under test; `php -l` on six files alone runs past the test timeout.
            syntaxCheck: false,
        });
        expect(read(dir, "app/Http/User.php")).toContain("use const App\\Lib\\LIMIT;");
        expect(read(dir, "app/Fn/Sib.php")).toContain("use const App\\Lib\\LIMIT;");
        expect(read(dir, "app/Http/Ctl.php")).not.toContain("use const");
        expect(read(dir, "app/Http/Other.php")).toContain("use const App\\Fn\\OTHER;");
    });

    test("E7: imports=fix keeps a CRLF file CRLF, with no stray blank line", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e7-"));
        const crlf = (text: string): string => text.replace(/\n/g, "\r\n");
        put(dir, {
            "lib.ts": "export const x = 1;\n",
            "a.ts": crlf(
                'import { join } from "node:path";\nimport { x } from "./lib";\n\nexport function moved(): string {\n    return join("a", String(x));\n}\n\nexport const keep = 1;\n'
            ),
            "imp.ts": crlf('import { moved, keep } from "./a";\n\nexport const both = [moved, keep];\n'),
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "a.ts", to: "b.ts", symbol: "moved", imports: "fix" }],
        });
        const a = read(dir, "a.ts");
        const imp = read(dir, "imp.ts");
        expect(a).toBe("export const keep = 1;\r\n");
        expect(imp.replace(/\r\n/g, "")).not.toContain("\n");
        expect(imp).toContain('import { moved } from "./b";\r\n');
    });

    test("E9: a Swift copy that brings an import of a package module the target's module does not depend on warns", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e9-"));
        put(dir, {
            "Package.swift": [
                "// swift-tools-version: 5.9",
                "import PackageDescription",
                "",
                "let package = Package(",
                '    name: "Demo",',
                "    targets: [",
                '        .target(name: "App", path: "App"),',
                '        .target(name: "Core", dependencies: [], path: "Core"),',
                '        .target(name: "Tools", dependencies: ["App"], path: "Tools"),',
                "    ]",
                ")",
                "",
            ].join("\n"),
            "App/Thing.swift": "public struct Thing {}\n",
            "Tools/T.swift": "import App\n\nfunc helper() -> Int {\n    1\n}\n",
            "Core/Other.swift": "func other() {}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "Tools/T.swift", to: "Core/Other.swift", symbol: "helper", mode: "copy", imports: "fix" }],
        });
        expect(read(dir, "Core/Other.swift")).toStartWith("import App\n");
        expect((report.warnings ?? []).join("\n")).toContain(
            "target Core does not list App in its dependencies, so its new `import App` will not resolve"
        );
    });

    test("E10: a move that leaves no empty line under the imports reports no skipped op", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e10a-"));
        put(dir, {
            "lib.ts": "export const x = 1;\n",
            "a.ts": 'import { x } from "./lib";\nexport function moved(): number {\n    return x;\n}\n\nexport const keep = 1;\n',
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "a.ts", to: "b.ts", symbol: "moved", imports: "fix" }],
        });
        const statuses = report.files.flatMap((f) => f.ops.map((op) => op.status));
        expect(statuses).not.toContain("SKIP");
        expect(read(dir, "a.ts")).toBe("export const keep = 1;\n");
    });

    test("E10: two moves that cut the same lines are refused as already cut", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e10b-"));
        put(dir, { "a.ts": "export const one = 1;\nexport const two = 2;\n\nexport const three = 3;\n" });
        const failure = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "a.ts", to: "b.ts", lines: [1, 2] },
                { from: "a.ts", to: "c.ts", symbol: "two" },
            ],
        }).catch((error: unknown) => error);
        expect(String(failure)).toContain("a.ts line 2 is already cut by an earlier move of this batch");
        expect(read(dir, "a.ts")).toBe("export const one = 1;\nexport const two = 2;\n\nexport const three = 3;\n");
    });

    test("E10: a rollback removes the folder the failed batch made for a new file", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e10c-"));
        put(dir, { "a.ts": "export const one = 1;\n", "ro.ts": "export const ro = 1;\n" });
        chmodSync(join(dir, "ro.ts"), 0o444);
        const failure = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            backupDir: mkdtempSync(join(tmpdir(), "fr-e10c-bk-")),
            edits: [
                { file: "deep/new/x.ts", createWith: "export const x = 1;\n" },
                { file: "ro.ts", ops: [{ find: "= 1", replace: "= 2" }] },
            ],
        }).catch((error: unknown) => error);
        chmodSync(join(dir, "ro.ts"), 0o644);
        expect(String(failure)).toContain("write failed");
        expect(existsSync(join(dir, "deep"))).toBe(false);
    });

    test("E4: a declaration that starts mid-line is refused as such, not as missing", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-e4-"));
        put(dir, { "a.ts": "export const a = 1; export const b = 2;\n" });
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                moves: [{ from: "a.ts", to: "b.ts", symbol: "b" }],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain("b in a.ts starts in the middle of line 1, after `export const a = 1;`");
    });
});

describe("the copy marker's refusals", () => {
    const dir = mkdtempSync(join(tmpdir(), "fr-copy-spec-"));
    writeFileSync(join(dir, "src.ts"), "export const a = 1;\n");
    const refusal = (text: string): string => {
        try {
            parseSpec({ text, cwd: dir });
            return "";
        } catch (err) {
            return String(err);
        }
    };

    test("at=replace without a target name, and a body without at=, are refused", () => {
        expect(refusal("@@ src.ts\n<<< copy to=dst.ts symbol=a at=replace\n>>>\n")).toContain(
            "at=replace needs the target declaration's name as the body"
        );
        expect(refusal("@@ src.ts\n<<< copy to=dst.ts symbol=a\nx\n>>>\n")).toContain(
            "a copy body is only read as the anchor"
        );
    });

    test("optional is refused on a copy, and expect:/absent: on a section that is only copied from", () => {
        expect(refusal("@@ src.ts\n<<< copy optional to=dst.ts symbol=a\n>>>\n")).toContain("copy cannot be optional");
        expect(refusal("@@ src.ts\nexpect: const nope\n<<< copy to=dst.ts symbol=a\n>>>\n")).toContain(
            'expect: "const nope" is not in src.ts'
        );
        expect(refusal("@@ src.ts\nabsent: const a\n<<< copy to=dst.ts symbol=a\n>>>\n")).toContain(
            'absent: "const a" is in src.ts'
        );
        // A condition that holds is checked, and the section leaves the batch: only the target is edited.
        const holds = parseSpec({ text: "@@ src.ts\nexpect: const a\n<<< copy to=dst.ts symbol=a\n>>>\n", cwd: dir });
        expect(holds.map((edit) => edit.file)).toEqual(["dst.ts"]);
    });

    test("a copy needs to= and exactly one of symbol= or lines=", () => {
        expect(refusal("@@ src.ts\n<<< copy symbol=a\n>>>\n")).toContain("copy needs to=<path>");
        expect(refusal("@@ src.ts\n<<< copy to=dst.ts\n>>>\n")).toContain("copy needs exactly one of");
    });

    test("sha256 takes 8 hex characters for a copy, and a rewrite still needs all 64", () => {
        expect(refusal("@@ src.ts\n<<< copy to=dst.ts symbol=a sha256=abc\n>>>\n")).toContain("8 or more");
        expect(refusal("@@ src.ts\n<<< rewrite sha256=abcdef12\nnew\n>>>\n")).toContain("all 64 hex characters");
        expect(refusal("@@ src.ts\n<<< delete sha256=abcdef12\nx\n>>>\n")).toContain(
            "only applies to rewrite, move and copy"
        );
    });
});

describe("PR #914 review round 1", () => {
    // The planner is under test; the post-write syntax check only adds spawn time.
    const put = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const PSR4 = '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n';
    const PACKAGE = [
        "// swift-tools-version: 5.9",
        "import PackageDescription",
        "",
        "let package = Package(",
        '    name: "Demo",',
        "    targets: [",
        '        .target(name: "App", path: "App"),',
        '        .target(name: "Core", path: "Core"),',
        "    ]",
        ")",
        "",
    ].join("\n");

    test("t2: a PHP use const stays while a comparison still reads the constant", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t2-"));
        put(dir, {
            "composer.json": PSR4,
            "app/Fn/Calc.php":
                "<?php\n\nnamespace App\\Fn;\n\nuse const App\\Limits\\LIMIT;\n\nfunction over(int $n): bool\n{\n    return $n>LIMIT;\n}\n\nfunction limit(): int\n{\n    return LIMIT;\n}\n",
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "app/Fn/Calc.php", to: "app/Fn/Lim.php", symbol: "limit", imports: "fix" }],
        });
        expect(read(dir, "app/Fn/Calc.php")).toContain("use const App\\Limits\\LIMIT;");
    });

    test("t3: a PHP copy of const MODE leaves the target's use const of mode alone", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t3-"));
        const user =
            "<?php\n\nnamespace App\\Http;\n\nuse const A\\mode;\n\nfunction m(): int\n{\n    return mode;\n}\n";
        put(dir, {
            "composer.json": PSR4,
            "seat/consts.php": "<?php\n\nnamespace Seat;\n\nconst MODE = 1;\n",
            "app/Http/User.php": user,
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "seat/consts.php", to: "app/Http/User.php", symbol: "MODE", mode: "copy", imports: "fix" }],
        });
        const after = read(dir, "app/Http/User.php");
        expect(after).toContain("use const A\\mode;");
        expect(after).toContain("const MODE = 1;");
    });

    test("t4: the fix for a clashing use function keeps the function keyword", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t4-"));
        put(dir, {
            "composer.json": PSR4,
            "seat/a.php":
                "<?php\n\nnamespace Seat;\n\nuse function Vendor\\fmt;\n\nfunction show(): string\n{\n    return fmt();\n}\n",
            "app/Http/View.php":
                "<?php\n\nnamespace App\\Http;\n\nuse function Other\\fmt;\n\nfunction v(): string\n{\n    return fmt();\n}\n",
        });
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                moves: [{ from: "seat/a.php", to: "app/Http/View.php", symbol: "show", mode: "copy", imports: "fix" }],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain("copy: the copied code means Vendor\\fmt by fmt");
        expect(failure).toContain("`use function Other\\fmt as Otherfmt;`");
    });

    test("t5: a PHP copy into another namespace imports the source namespace's function and constant", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t5-"));
        put(dir, {
            "composer.json": PSR4,
            "app/A/Tools.php":
                "<?php\n\nnamespace App\\A;\n\nconst LIMIT = 3;\n\nfunction helper(): int\n{\n    return LIMIT;\n}\n\nfunction run(): int\n{\n    return helper() + LIMIT;\n}\n",
            "app/B/Use.php": "<?php\n\nnamespace App\\B;\n\nfunction b(): int\n{\n    return 1;\n}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "app/A/Tools.php", to: "app/B/Use.php", symbol: "run", mode: "copy", imports: "fix" }],
        });
        const after = read(dir, "app/B/Use.php");
        expect(after).toContain("use function App\\A\\helper;");
        expect(after).toContain("use const App\\A\\LIMIT;");
        expect(after).not.toContain("use App\\A\\LIMIT;");
        expect(report.warnings ?? []).toEqual([]);
    });

    test("t6: moving a PHP constant rewrites \\A\\Mode where it is the constant, and leaves new \\A\\Mode() to the class", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t6-"));
        put(dir, {
            "composer.json": PSR4,
            "app/A/consts.php": "<?php\n\nnamespace App\\A;\n\nconst Mode = 1;\n\nconst Other = 2;\n",
            "app/A/Mode.php": "<?php\n\nnamespace App\\A;\n\nclass Mode\n{\n}\n",
            "app/Http/Use.php":
                "<?php\n\nnamespace App\\Http;\n\nfunction f(): array\n{\n    return [\\App\\A\\Mode, new \\App\\A\\Mode()];\n}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "app/A/consts.php", to: "app/B/consts.php", symbol: "Mode", imports: "fix" }],
        });
        expect(read(dir, "app/Http/Use.php")).toContain("return [\\App\\B\\Mode, new \\App\\A\\Mode()];");
        expect((report.warnings ?? []).join("\n")).toContain(
            "names \\App\\A\\Mode 1 more time(s) where it can mean the class"
        );
    });

    test("t7: a Swift parameter hides a private source name only inside its function", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t7-"));
        put(dir, {
            "seat/Clock.swift":
                "private func helper() -> Int { 1 }\n\nfunc run(helper: () -> Int) -> Int {\n    helper()\n}\n\nfunc twice() -> Int {\n    do {\n        let helper = 2\n        _ = helper\n    }\n    return helper()\n}\n",
            "App/Main.swift": "func main() {}\n",
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "seat/Clock.swift", to: "App/Main.swift", symbol: "run", mode: "copy", imports: "fix" }],
        });
        expect(read(dir, "App/Main.swift")).toContain("func run(helper: () -> Int) -> Int {");
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                moves: [
                    { from: "seat/Clock.swift", to: "App/Main.swift", symbol: "twice", mode: "copy", imports: "fix" },
                ],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain("the copied code uses helper, which is private to seat/Clock.swift");
    });

    test("t8: a Swift copy across modules warns about a name another file of the source module declares", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t8-"));
        put(dir, {
            "Package.swift": PACKAGE,
            "App/Factory.swift": "func makeThing() -> Helper {\n    Helper()\n}\n",
            "App/Helper.swift": "struct Helper {}\n",
            "Core/Other.swift": "func other() {}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                {
                    from: "App/Factory.swift",
                    to: "Core/Other.swift",
                    symbol: "makeThing",
                    mode: "copy",
                    imports: "fix",
                },
            ],
        });
        const warnings = (report.warnings ?? []).join("\n");
        expect(warnings).toContain("the copied code names Helper, declared in App/Helper.swift");
        expect(warnings).toContain("<<< copy to=Core/Other.swift symbol=Helper imports=fix");
    });

    test("t9: a Swift copy by lines= of a type the target file already declares warns, once", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t9-"));
        put(dir, {
            "seat/W.swift": "struct Widget {\n    let id = 1\n}\n",
            "App/Main.swift": "struct Widget {}\n\nfunc main() {}\n",
        });
        const report = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "seat/W.swift", to: "App/Main.swift", lines: [1, 3], mode: "copy", imports: "fix" }],
        });
        expect((report.warnings ?? []).join("\n")).toContain("Widget is now declared twice in App/Main.swift");
        // By symbol=, the batch's own warning names it already; the planner does not say it a second time.
        put(dir, { "App/Main.swift": "struct Widget {}\n\nfunc main() {}\n" });
        const bySymbol = await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "seat/W.swift", to: "App/Main.swift", symbol: "Widget", mode: "copy", imports: "fix" }],
        });
        const warnings = (bySymbol.warnings ?? []).join("\n");
        expect(warnings).toContain("App/Main.swift already declares Widget, so it will hold two");
        expect(warnings).not.toContain("is now declared twice");
    });

    test("t10: an importer keeps a module bare when that module loads one with load-time code", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t10-"));
        put(dir, {
            "setup.ts": "export function register(): void {}\n\nregister();\n",
            "facade.ts":
                'import { register } from "./setup";\n\nexport function moved(): number {\n    return 1;\n}\n\nexport function boot(): void {\n    register();\n}\n',
            "user.ts": 'import { moved } from "./facade";\n\nexport const u = moved;\n',
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "facade.ts", to: "moved.ts", symbol: "moved", imports: "fix" }],
        });
        const user = read(dir, "user.ts");
        expect(user).toContain('import "./facade";');
        expect(user).toContain('import { moved } from "./moved";');
    });

    test("t12: a bare statement that gains a named binding does not bring its dropped default back", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t12-"));
        put(dir, {
            "dep.ts":
                "const D = 1;\n\nexport default D;\nexport const x = 2;\nexport const y = 3;\n\nsetup();\n\nfunction setup(): void {}\n",
            "a.ts": 'import D, { x } from "./dep";\n\nexport function cutMe(): number {\n    return D + x;\n}\n\nexport const keep = 1;\n',
            "c.ts": 'import { y } from "./dep";\n\nexport function yy(): number {\n    return y;\n}\n',
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "a.ts", to: "b.ts", symbol: "cutMe", imports: "fix" },
                { from: "c.ts", to: "a.ts", symbol: "yy", mode: "copy", imports: "fix" },
            ],
        });
        const a = read(dir, "a.ts");
        expect(a).toContain('import { y } from "./dep";');
        expect(a).not.toContain("import D");
        expect(a).toContain("export function yy(): number {");
    });

    test("t13: a bare import keeps its attributes, and a JSON import whose bindings all leave goes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t13-"));
        put(dir, {
            "s.css": ".a {}\n",
            "cfg.json": '{ "a": 1 }\n',
            "a.ts": 'import sheet from "./s.css" with { type: "css" };\n\nexport function cutMe(): unknown {\n    return sheet;\n}\n\nexport const keep = 1;\n',
            "j.ts": 'import cfg from "./cfg.json" with { type: "json" };\n\nexport function cutJ(): unknown {\n    return cfg;\n}\n\nexport const keepJ = 1;\n',
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "a.ts", to: "b.ts", symbol: "cutMe", imports: "fix" },
                { from: "j.ts", to: "k.ts", symbol: "cutJ", imports: "fix" },
            ],
        });
        expect(read(dir, "a.ts")).toBe('import "./s.css" with { type: "css" };\n\nexport const keep = 1;\n');
        expect(read(dir, "j.ts")).toBe("export const keepJ = 1;\n");
    });

    test("t14: a default binding stays while a block copied into the file uses it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t14-"));
        put(dir, {
            "dep.ts": "const D = 1;\n\nexport default D;\nexport const keep = 2;\n",
            "a.ts": 'import D, { keep } from "./dep";\n\nexport function oldUser(): number {\n    return D;\n}\n\nexport const k = keep;\n',
            "c.ts": 'import D from "./dep";\n\nexport function newUser(): number {\n    return D + 1;\n}\n',
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "a.ts", to: "b.ts", symbol: "oldUser", imports: "fix" },
                { from: "c.ts", to: "a.ts", symbol: "newUser", mode: "copy", imports: "fix" },
            ],
        });
        const a = read(dir, "a.ts");
        expect(a).toContain('import D, { keep } from "./dep";');
        expect(a).toContain("export function newUser(): number {");
    });

    test("t15: a cut that drops the default and a replace that drops the last named binding remove the import", async () => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-t15-"));
        put(dir, {
            "dep.ts": "const D = 1;\n\nexport default D;\nexport const x = 2;\n",
            "a.ts": 'import D, { x } from "./dep";\n\nexport function cutMe(): number {\n    return D;\n}\n\nexport function old(): number {\n    return x;\n}\n',
            "seat.ts": "export function old(): number {\n    return 0;\n}\n",
        });
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [
                { from: "a.ts", to: "b.ts", symbol: "cutMe", imports: "fix" },
                {
                    from: "seat.ts",
                    to: "a.ts",
                    symbol: "old",
                    mode: "copy",
                    imports: "fix",
                    at: { replace: { symbol: "old" } },
                },
            ],
        });
        const a = read(dir, "a.ts");
        expect(a).not.toContain('"./dep"');
        expect(a).toContain("return 0;");
    });
});

describe("PR #914 review round 2", () => {
    const put = (dir: string, files: Record<string, string>): void => {
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const PSR4 = '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n';
    const php = (namespace: string, ...body: string[]): string =>
        `<?php\n\nnamespace ${namespace};\n\n${body.join("\n\n")}\n`;
    const make = (files: Record<string, string>): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-r2-"));
        put(dir, files);
        return dir;
    };
    const apply = (dir: string, ...moves: Parameters<typeof run>[0]["moves"] & object) =>
        run({ cwd: dir, verbose: false, syntaxCheck: false, moves });
    const copy = (from: string, to: string, symbol: string) =>
        ({ from, to, symbol, mode: "copy", imports: "fix" }) as const;

    test("PHP: an ambiguous constant move leaves strings and union types to the class", async () => {
        const dir = make({
            "composer.json": PSR4,
            "app/A/consts.php": php("App\\A", "const Mode = 1;", "const Other = 2;"),
            "app/A/Mode.php": php("App\\A", "class Mode\n{\n}"),
            "app/Http/Use.php": php(
                "App\\Http",
                "function a(\\App\\A\\Mode|null $v): int|\\App\\A\\Mode\n{\n    return ['\\App\\A\\Mode', \\App\\A\\Mode];\n}"
            ),
        });
        await apply(dir, { from: "app/A/consts.php", to: "app/B/consts.php", symbol: "Mode", imports: "fix" });
        const after = read(dir, "app/Http/Use.php");
        expect(after).toContain("function a(\\App\\A\\Mode|null $v): int|\\App\\A\\Mode");
        expect(after).toContain("return ['\\App\\A\\Mode', \\App\\B\\Mode];");
    });

    test("PHP: a call written with a space is not a use of the constant of that name", async () => {
        const dir = make({
            "composer.json": PSR4,
            "seat/a.php": php(
                "Seat",
                "use function F\\MODE;\nuse const A\\MODE;",
                "function go(): int\n{\n    return MODE ();\n}"
            ),
            "app/Http/View.php": php("App\\Http", "use const B\\MODE;", "function v(): int\n{\n    return MODE;\n}"),
        });
        await apply(dir, copy("seat/a.php", "app/Http/View.php", "go"));
        expect(read(dir, "app/Http/View.php")).toContain("use function F\\MODE;");
    });

    test("PHP: a use const stays when the block that leaves is replaced by one that reads it too", async () => {
        const reads = (name: string) => `function ${name}(): int\n{\n    return LIMIT;\n}`;
        const dir = make({
            "composer.json": PSR4,
            "app/Fn/Calc.php": php("App\\Fn", "use const Config\\LIMIT;", reads("over")),
            "seat/c.php": php("Seat", "use const Config\\LIMIT;", reads("under")),
        });
        await apply(
            dir,
            { from: "app/Fn/Calc.php", to: "app/Fn/Lim.php", symbol: "over", imports: "fix" },
            copy("seat/c.php", "app/Fn/Calc.php", "under")
        );
        expect(read(dir, "app/Fn/Calc.php")).toContain("use const Config\\LIMIT;");
    });

    test("PHP: a copied const mode does not stand for the MODE the code reads", async () => {
        const dir = make({
            "composer.json": PSR4,
            "app/A/Tools.php": php(
                "App\\A",
                "const mode = 1;",
                "const MODE = 2;",
                "function go(): int\n{\n    return MODE;\n}"
            ),
            "app/B/Use.php": php("App\\B", "function b(): int\n{\n    return 1;\n}"),
        });
        await apply(
            dir,
            copy("app/A/Tools.php", "app/B/Use.php", "mode"),
            copy("app/A/Tools.php", "app/B/Use.php", "go")
        );
        expect(read(dir, "app/B/Use.php")).toContain("use const App\\A\\MODE;");
    });

    test("PHP: a copied call is refused when the target declares a function of its own by that name", async () => {
        const dir = make({
            "composer.json": PSR4,
            "app/A/Tools.php": php(
                "App\\A",
                "function helper(): int\n{\n    return 1;\n}",
                "function go(): int\n{\n    return helper();\n}"
            ),
            "app/B/Use.php": php("App\\B", "function helper(): int\n{\n    return 2;\n}"),
        });
        const failure = String(
            await apply(dir, copy("app/A/Tools.php", "app/B/Use.php", "go")).catch((err: unknown) => err)
        );
        expect(failure).toContain("app/B/Use.php declares its own helper");
    });

    test("PHP: a replace that removes the last qualified name leaves the move's rewrite count right", async () => {
        const dir = make({
            "composer.json": PSR4,
            "app/A/Mode.php": php("App\\A", "class Mode\n{\n}"),
            "app/Http/User.php": php("App\\Http", "function old(): object\n{\n    return new \\App\\A\\Mode();\n}"),
            "seat/u.php": php("Seat", "function old(): ?object\n{\n    return null;\n}"),
        });
        await apply(
            dir,
            { from: "app/A/Mode.php", to: "app/B/Mode.php", symbol: "Mode", imports: "fix" },
            { ...copy("seat/u.php", "app/Http/User.php", "old"), at: { replace: { symbol: "old" } } }
        );
        expect(read(dir, "app/Http/User.php")).toContain("return null;");
    });

    const swiftCopy = async (source: string, target = "func main() {}\n"): Promise<string> => {
        const dir = make({ "seat/Clock.swift": source, "App/Main.swift": target });
        const failure = await apply(dir, copy("seat/Clock.swift", "App/Main.swift", "run")).then(
            () => "",
            (err: unknown) => String(err)
        );
        return failure;
    };

    test("Swift: a for loop's where filter sees the loop variable", async () => {
        const source =
            "private func helper() {}\n\nfunc run(values: [Int]) {\n    for helper in values where helper > 0 {\n        print(helper)\n    }\n}\n";
        expect(await swiftCopy(source)).toBe("");
    });

    test("Swift: a guard binding does not hide the private function its else block calls", async () => {
        const source =
            "private func helper() -> Int { 1 }\n\nfunc run(input: Int?) -> Int {\n    guard let helper = input else { return helper() }\n    return helper\n}\n";
        expect(await swiftCopy(source)).toContain("uses helper, which is private");
    });

    test("Swift: a target overload answers for a private function only with the same parameters", async () => {
        const source = "private func helper(_ n: Int) {}\n\nfunc run() {\n    helper(1)\n}\n";
        expect(await swiftCopy(source, "func helper(_ s: String) {}\n")).toContain("uses helper, which is private");
        expect(await swiftCopy(source, "func helper(_ count: Int) {}\n")).toBe("");
    });

    test("TypeScript: getters, static blocks and computed static fields run at load", () => {
        for (const text of [
            "export const installed = registry.ready;\n",
            "export const { a } = source;\n",
            'export const b = table["k"];\n',
            "export default registry.ready;\n",
            "export class Setup {\n    static {\n        register();\n    }\n}\n",
            "export class Setup {\n    static ready = register();\n}\n",
            "export const Setup = class {\n    static {\n        register();\n    }\n};\n",
        ]) {
            expect({ text, runs: runsAtLoadText(text) }).toEqual({ text, runs: true });
        }

        for (const text of [
            "export const ratio = 1.5;\n",
            "export class Box {\n    static count = 0;\n    static make = () => register();\n    open(): void {\n        register();\n    }\n}\n",
        ]) {
            expect({ text, runs: runsAtLoadText(text) }).toEqual({ text, runs: false });
        }
    });

    test("TypeScript: a module path on the line after from is still an import", () => {
        expect(parseImports('export { setup } from\n"./setup";\n').map((s) => s.specifier)).toEqual(["./setup"]);
    });

    const EFFECTS =
        "export const x = 1;\nexport interface T {\n    n: number;\n}\n\nboot();\n\nfunction boot(): void {}\n";

    test("TypeScript: a statement left with inline types only keeps the module's load", async () => {
        const dir = make({
            "effects.ts": EFFECTS,
            "a.ts": 'import { type T, x } from "./effects";\n\nexport function cutMe(): number {\n    return x;\n}\n\nexport const keep: T = { n: 1 };\n',
        });
        await apply(dir, { from: "a.ts", to: "b.ts", symbol: "cutMe", imports: "fix" });
        expect(read(dir, "a.ts")).toContain('import "./effects";\nimport { type T } from "./effects";');
    });

    test("TypeScript: reviving a bare import with types only keeps the bare line", async () => {
        const dir = make({
            "effects.ts": EFFECTS,
            "a.ts": 'import { x } from "./effects";\n\nexport function cutMe(): number {\n    return x;\n}\n',
            "seat.ts": 'import { type T } from "./effects";\n\nexport function yy(t: T): T {\n    return t;\n}\n',
        });
        await apply(dir, { from: "a.ts", to: "b.ts", symbol: "cutMe", imports: "fix" }, copy("seat.ts", "a.ts", "yy"));
        expect(read(dir, "a.ts")).toContain('import "./effects";\nimport { type T } from "./effects";');
    });

    test("TypeScript: a moved name landing in the importer leaves no empty import after its default went", async () => {
        const dir = make({
            "a.ts": "const D = 1;\n\nexport default D;\n\nexport const x = 2;\n",
            "u.ts": 'import D, { x } from "./a";\n\nexport function cutMe(): number {\n    return D;\n}\n\nexport const k = x;\n',
        });
        await apply(
            dir,
            { from: "u.ts", to: "c.ts", symbol: "cutMe", imports: "fix" },
            { from: "a.ts", to: "u.ts", symbol: "x", imports: "fix" }
        );
        expect(read(dir, "u.ts")).not.toContain('"./a"');
    });
});

describe("PR #914 review round 3", () => {
    const make = (files: Record<string, string>): string => {
        const dir = mkdtempSync(join(tmpdir(), "fr-914-r3-"));
        for (const [file, content] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            writeFileSync(join(dir, file), content);
        }

        return dir;
    };
    const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
    const php = (namespace: string, ...body: string[]): string =>
        `<?php\n\nnamespace ${namespace};\n\n${body.join("\n\n")}\n`;

    test("PHP: an ambiguous constant after many flags is rewritten in linear time", async () => {
        const flags = (count: number, separator: string): string =>
            Array.from({ length: count }, (_, i) => `FLAG_${i}`).join(separator);
        const lines = "\n            | ";
        const dir = make({
            "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "app/" } } }\n',
            "app/A/consts.php": php("App\\A", "const Mode = 1;", "const Other = 2;"),
            "app/A/Mode.php": php("App\\A", "class Mode\n{\n}"),
            "app/Http/Use.php": php(
                "App\\Http",
                `function a(): int\n{\n    return f(${flags(9, " | ")} | \\App\\A\\Mode);\n}`,
                `function b(): int\n{\n    return f(${flags(5, lines)}${lines}\\App\\A\\Mode);\n}`
            ),
        });
        const start = performance.now();
        await run({
            cwd: dir,
            verbose: false,
            syntaxCheck: false,
            moves: [{ from: "app/A/consts.php", to: "app/B/consts.php", symbol: "Mode", imports: "fix" }],
        });
        expect(performance.now() - start).toBeLessThan(1000);
        expect(read(dir, "app/Http/Use.php").split("\\App\\B\\Mode")).toHaveLength(3);
    }, 60_000);

    test("TypeScript: a static field value ends outside its brackets, not at its first newline", () => {
        for (const value of [
            "[\n        register(),\n    ];",
            "{\n        a: register(),\n    };",
            '[\n        ")]}",\n        register(),\n    ];',
            "[\n        // ] };\n        register(),\n    ];",
            "[\n        `;\\n]`,\n        register(),\n    ];",
            "\n        register();",
        ]) {
            const text = `export class A {\n    static list = ${value}\n}\n`;
            expect({ text, runs: runsAtLoadText(text) }).toEqual({ text, runs: true });
        }

        for (const value of [
            "[\n        1,\n    ];",
            '"([{";\n    static make = () => register();',
            "1\n    static make = () => register()",
        ]) {
            const text = `export class A {\n    static list = ${value}\n}\n`;
            expect({ text, runs: runsAtLoadText(text) }).toEqual({ text, runs: false });
        }
    });

    test("Swift: a guard case binding inside parentheses does not hide the function its else block calls", async () => {
        for (const binding of ["case .some(let helper) = input", "case (let helper, _) = (input, 1)"]) {
            const dir = make({
                "seat/Clock.swift": `private func helper() -> Int { 1 }\n\nfunc run(input: Int?) -> Int {\n    guard ${binding} else { return helper() }\n    return 0\n}\n`,
                "App/Main.swift": "func main() {}\n",
            });
            const failure = await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                moves: [
                    { from: "seat/Clock.swift", to: "App/Main.swift", symbol: "run", mode: "copy", imports: "fix" },
                ],
            }).then(
                () => "",
                (err: unknown) => String(err)
            );
            expect(failure).toContain("uses helper, which is private");
        }
    });

    test("a file written by someone else between the plan and the write is not overwritten", async () => {
        const dir = make({ "first.ts": "export const a = 1;\n", "second.ts": "export const b = 2;\n" });
        // Ops run at plan time, so this replacer writes after first.ts was read and before anything is written.
        const intrude = (): string => {
            writeFileSync(join(dir, "first.ts"), "export const a = 100;\n");
            return "3";
        };
        const failure = String(
            await run({
                cwd: dir,
                verbose: false,
                syntaxCheck: false,
                edits: [
                    { file: "first.ts", ops: [{ kind: "regex", find: /1/g, replace: "10", expect: 1 }] },
                    { file: "second.ts", ops: [{ kind: "regex", find: /2/g, replace: intrude, expect: 1 }] },
                ],
            }).catch((err: unknown) => err)
        );
        expect(failure).toContain("first.ts changed on disk after it was read");
        expect(read(dir, "first.ts")).toBe("export const a = 100;\n");
        expect(read(dir, "second.ts")).toBe("export const b = 2;\n");
    });
});
