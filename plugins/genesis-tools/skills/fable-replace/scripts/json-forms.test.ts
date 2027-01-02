import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyOps } from "./edit-one-file";
import { FableReplaceError } from "./internal";
import { editsOfRequest, handledBy } from "./move-batch";
import { expandMoves } from "./move-blocks";
import { editsFromJson, requestFromJson } from "./report-json";
import { run } from "./sweep-many-files";
import type { ImportRequest } from "./types";

// The forms that exist only in JSON: the import key of a file, and the move of a block. One temp folder without git.

let root = "";
let count = 0;

/** A new folder with these files. */
const project = (files: Record<string, string>): string => {
    const dir = path.join(root, String(count++));
    for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), content);
    }

    return dir;
};

const read = (dir: string, file: string): string => fs.readFileSync(path.join(dir, file), "utf8");

/** Runs a JSON request as the CLI does, and answers its warnings. */
const send = async (dir: string, request: unknown): Promise<string[]> => {
    const warnings: string[] = [];
    const edits = editsOfRequest(requestFromJson(request), { cwd: dir, onWarning: (text) => warnings.push(text) });
    // The first start of `swiftc` alone takes 17 to 20 s on the CI runner. A Mac has it warm, so there the result is parsed.
    const syntaxCheck = process.platform === "darwin" || !edits.some((edit) => edit.file?.endsWith(".swift"));
    await run({ cwd: dir, edits, verbose: false, diff: "none", syntaxCheck });
    return warnings;
};

const refusal = async (dir: string, request: unknown): Promise<string> => {
    try {
        await send(dir, request);
    } catch (error) {
        if (error instanceof FableReplaceError) {
            return error.message;
        }

        throw error;
    }

    throw new Error("the request was taken");
};

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "json-forms-"));
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe("imports: what a file takes from which module", () => {
    const USER =
        'import { join } from "node:path";\nimport type { Note } from "./a";\n\nexport const u: Note = join("a", "b");\n';
    const merged = (imports: ImportRequest[], content = USER, file = "/repo/src/user.ts") => {
        const { content: after, results } = applyOps(content, [{ kind: "imports", imports }], file);
        return { after, status: results[0].status, reason: results[0].reason };
    };

    test("a name joins the import of its module in order, and one that is there changes nothing", () => {
        expect(merged([{ from: "node:path", names: ["basename", "resolve as abs", "join"] }]).after).toBe(
            USER.replace("{ join }", "{ basename, join, resolve as abs }")
        );
        expect(
            merged([
                { from: "node:path", names: ["join"] },
                { from: "./a", types: ["Note"] },
            ])
        ).toEqual({
            after: USER,
            status: "OK",
            reason: undefined,
        });
    });

    test("a type import becomes a value import when the name is asked for as a value, and takes a value beside it", () => {
        expect(merged([{ from: "./a", names: ["Note"] }]).after).toContain('import { Note } from "./a";');
        expect(merged([{ from: "./a", names: ["Note", "has"], types: ["Other"] }]).after).toContain(
            'import { has, Note, type Other } from "./a";'
        );
    });

    test("a module that is not imported gets its line at its place, also with a default, a namespace or no name", () => {
        expect(
            merged([{ from: "node:fs", namespace: "fs" }, { from: "react", default: "React" }, { from: "./side.css" }])
                .after
        ).toStartWith(
            'import * as fs from "node:fs";\nimport { join } from "node:path";\nimport React from "react";\nimport type { Note } from "./a";\nimport "./side.css";\n\n'
        );
        expect(merged([{ from: "./a", types: ["Note"] }], "/** File. */\n\nexport const x = 1;\n").after).toBe(
            '/** File. */\n\nimport type { Note } from "./a";\n\nexport const x = 1;\n'
        );
    });

    test("a name that something else binds is a miss that says what binds it, and nothing changes", () => {
        expect(merged([{ from: "./b", names: ["join"] }])).toEqual({
            after: USER,
            status: "MISS",
            reason: 'join is imported from "node:path" already',
        });
        expect(merged([{ from: "./b", names: ["u"] }]).reason).toBe("u is declared in this file already");
        expect(merged([{ from: "./b", names: ["a-b"] }]).reason).toContain("is no name to import");
        expect(merged([{ from: "os" }], "x = 1\n", "/repo/a.py").reason).toContain("write the line yourself");
    });

    test("one local name as a namespace and as a name is a miss, and a declaration in Unicode binds it", () => {
        expect(merged([{ from: "pkg", namespace: "ns", names: ["ns"] }]).reason).toBe(
            "ns is asked for as a namespace and as a name"
        );
        expect(merged([{ from: "pkg", default: "d", names: ["default as d"] }]).status).toBe("OK");
        expect(merged([{ from: "pkg", names: ["foo as ž"] }], "const ž = 1;\n").reason).toBe(
            "ž is declared in this file already"
        );
    });

    test("in Swift a module goes in by its name, and one under #if does not count", () => {
        const swift = "import AppKit\nimport SwiftUI\n#if DEBUG\nimport Foundation\n#endif\n\nstruct M {}\n";
        const { after } = merged(
            [{ from: "Foundation" }, { from: "@testable Kit" }, { from: "AppKit" }],
            swift,
            "/repo/M.swift"
        );
        expect(after).toStartWith(
            "import AppKit\nimport Foundation\n@testable import Kit\nimport SwiftUI\n#if DEBUG\n"
        );
        expect(merged([{ from: "Kit", names: ["A"] }], swift, "/repo/M.swift").reason).toContain("names a module only");
    });

    test("a type statement loads no module, a Unicode alias is read again, and @testable is added to a plain import", () => {
        const typed = 'import type { Config } from "pkg";\n\nexport const u = 1;\n';
        expect(merged([{ from: "pkg" }], typed).after).toContain('import "pkg";');
        const loaded = 'import "pkg";\n\nexport const u = 1;\n';
        expect(merged([{ from: "pkg" }], loaded).after).toBe(loaded);
        const once = merged([{ from: "pkg", names: ["foo as ž"] }], "export const u = 1;\n").after;
        expect(merged([{ from: "pkg", names: ["foo as ž"] }], once).after).toBe(once);
        const swift = "public import Kit\n\nstruct M {}\n";
        expect(merged([{ from: "@testable Kit" }], swift, "/repo/M.swift").after).toBe(
            "@testable public import Kit\n\nstruct M {}\n"
        );
        expect(merged([{ from: "@testable Kit" }], "@testable import Kit\n", "/repo/M.swift").after).toBe(
            "@testable import Kit\n"
        );
    });

    test("the key stands beside the edits of its file, also of a new one, and keeps CRLF", async () => {
        const dir = project({ "a.ts": 'import { b } from "./b";\r\n\r\nexport const a = b;\r\n' });
        await send(dir, [
            { file: "a.ts", find: "a = b", replace: "a = b + c", imports: { from: "./b", names: ["c"] } },
            { file: "new.ts", createWith: "export const n = b;\n", imports: [{ from: "./b", names: ["b"] }] },
        ]);
        expect(read(dir, "a.ts")).toBe('import { b, c } from "./b";\r\n\r\nexport const a = b + c;\r\n');
        expect(read(dir, "new.ts")).toBe('import { b } from "./b";\n\nexport const n = b;\n');
        expect(() => editsFromJson([{ file: "a.ts", imports: [{ from: "./b", name: ["c"] }] }])).toThrow(
            "[0].imports[0].name is not a known key of an import"
        );
    });
});

describe("move: a block that goes to another file", () => {
    const FILES = {
        "a.ts": 'import { join } from "node:path";\n\n/** Where notes live. */\nexport function notesDir(): string {\n    return join("a", "notes");\n}\n\nexport const has = (): boolean => notesDir() !== "";\n',
        "user.ts": 'import { has, notesDir } from "./a";\n\nexport const u = [has(), notesDir()];\n',
    };

    test("a file that the moves empty, but for a broken import over several lines, goes", async () => {
        const dir = project({
            "dep.ts": "export const token = 1;\n",
            "a.ts": 'import {\n    token,\n} from "./dep";\n\nexport const use = (): number => token;\n',
        });
        await send(dir, [
            { move: { from: "a.ts", symbol: "use" }, to: "b.ts" },
            { file: "a.ts", delete: true },
        ]);
        expect(fs.existsSync(path.join(dir, "a.ts"))).toBe(false);
    });

    test("a pattern that only adds a line leaves the importer in the warning", () => {
        const handled = (find: RegExp, replace: string): boolean =>
            handledBy([{ file: "a.ts", ops: [{ kind: "regex", find, replace }] }], "/repo")("/repo/a.ts", 'from "./a"');
        expect(handled(/^/, "// moved\n")).toBe(false);
        expect(handled(/from "\.\/a"/, 'from "./b"')).toBe(true);
    });

    test("a rename onto a lockfile is refused, and one out of the folder is said", async () => {
        const dir = project({ "in/next.json": "{}\n", "in/package-lock.json": "{}\n" });
        const cwd = path.join(dir, "in");
        const lock = [{ file: "next.json", renameTo: "package-lock.json", overwrite: true }];
        await expect(run({ cwd, edits: lock, verbose: false })).rejects.toThrow("lockfile");
        const warned: string[] = [];
        const original = console.warn;
        console.warn = (text: unknown) => warned.push(String(text));
        try {
            const report = await run({
                cwd,
                edits: [{ file: "next.json", renameTo: "../next.json" }],
                verbose: false,
                dryRun: true,
            });
            expect(report.warnings?.join(" ")).toContain("../next.json: outside of cwd");
        } finally {
            console.warn = original;
        }
    });

    test("the imports and every importer follow, and an edit of the target sees the block", async () => {
        const dir = project(FILES);
        const warnings = await send(dir, [
            { move: { from: "a.ts", symbol: "notesDir" }, to: "b.ts" },
            { file: "b.ts", find: '"notes"', replace: '"n"' },
        ]);
        expect(warnings).toEqual([]);
        expect(read(dir, "a.ts")).toBe(
            'import { notesDir } from "./b";\n\nexport const has = (): boolean => notesDir() !== "";\n'
        );
        expect(read(dir, "b.ts")).toBe(
            'import { join } from "node:path";\n\n/** Where notes live. */\nexport function notesDir(): string {\n    return join("a", "n");\n}\n'
        );
        expect(read(dir, "user.ts")).toStartWith('import { has } from "./a";\nimport { notesDir } from "./b";\n');
    });

    test("a file whose code all moves away can be deleted in the same batch, and one that keeps code cannot", async () => {
        const dir = project(FILES);
        const away = [
            { move: { from: "a.ts", symbol: "notesDir" }, to: "b.ts" },
            { move: { from: "a.ts", symbol: "has" }, to: "b.ts" },
        ];
        expect(await refusal(dir, [away[0], { file: "a.ts", delete: true }])).toContain(
            'the moves leave code in it: "export const has'
        );
        await send(dir, [...away, { file: "a.ts", delete: true }]);
        expect(fs.existsSync(path.join(dir, "a.ts"))).toBe(false);
        expect(read(dir, "user.ts")).toStartWith('import { has, notesDir } from "./b";\n');
    });

    test("an importer of nothing else keeps no bare import, also when the module has a rest parameter", async () => {
        const dir = project({
            "a.ts": 'export const one = 1;\nexport const join = (...parts: string[]): string => parts.map(String).join("/");\n',
            "user.ts": 'import { one } from "./a";\n\nexport const u = one;\n',
        });
        await send(dir, [{ move: { from: "a.ts", symbol: "one" }, to: "b.ts" }]);
        expect(read(dir, "user.ts")).toBe('import { one } from "./b";\n\nexport const u = one;\n');
    });

    test("imports none moves the bytes alone and names the files that need a change", async () => {
        const dir = project(FILES);
        const warnings = await send(dir, [{ move: { from: "a.ts", lines: "3-6" }, to: "b.ts", imports: "none" }]);
        expect(warnings.join("\n")).toContain("would also change a.ts, b.ts and each file that imports what moved");
        expect(read(dir, "user.ts")).toBe(FILES["user.ts"]);
    });

    test("text that has no imports moves too, and between names a region", async () => {
        const dir = project({ "a.md": "# A\n\n## One\n\ntext\n\n## Two\n", "b.md": "# B\n" });
        await send(dir, [{ move: { from: "a.md", between: { start: "## One", end: "text" } }, to: "b.md" }]);
        expect(read(dir, "b.md")).toBe("# B\n\n## One\n\ntext\n");
    });

    test("a request that names no block, two of them or a wrong key is refused with its place", () => {
        const bad =
            (item: object): (() => unknown) =>
            () =>
                requestFromJson([{ file: "x.ts", append: "x\n" }, item]);
        expect(bad({ move: { from: "a.ts" }, to: "b.ts" })).toThrow(
            "[1].move must name the block by one of symbol, lines or between (got none)"
        );
        expect(bad({ move: { from: "a.ts", symbol: "x", lines: [1, 2] }, to: "b.ts" })).toThrow("got symbol and lines");
        expect(bad({ move: { from: "a.ts", symbol: "x" } })).toThrow("[1].to is required");
        expect(bad({ move: { from: "a.ts", symbol: "x" }, to: "b.ts", at: { after: "a", before: "b" } })).toThrow(
            "[1].at must name one place"
        );
        expect(() => editsFromJson({ move: { from: "a.ts", symbol: "x" }, to: "b.ts" })).toThrow("[0] is a move");
        const beside =
            (more: object): (() => unknown) =>
            () =>
                editsFromJson({ file: "a.ts", insertBefore: { symbol: "second" }, text: "added()", ...more });
        expect(beside({ symbol: "first" })).toThrow("has symbol beside insertBefore too");
        expect(beside({})).not.toThrow();
    });

    test("a private helper that would stay behind is refused, and the refusal shows the JSON form", async () => {
        const dir = project({ "a.ts": "const base = 1;\n\nexport const top = (): number => base;\n" });
        const text = await refusal(dir, [{ move: { from: "a.ts", symbol: "top" }, to: "b.ts" }]);
        expect(text).toContain("edits JSON: [0]");
        expect(text).toContain('visibility: "widen" }');
        await send(dir, [{ move: { from: "a.ts", symbol: "top" }, to: "b.ts", visibility: "widen" }]);
        expect(read(dir, "a.ts")).toBe("export const base = 1;\n");
    });
});

describe("move: a member of a Swift type", () => {
    const MODEL = [
        "import SwiftUI",
        "",
        "final class Model {",
        "    @Published private var count = 0",
        "    public private(set) var total = 0",
        "",
        "    /// Puts it back.",
        "    func reset() {",
        "        count = 0",
        "    }",
        "",
        "    private func bump() {",
        "        total += 1",
        "    }",
        "",
        '    var label: String { "\\(total) }" }',
        "",
        "    func run() {",
        "        bump()",
        "    }",
        "}",
        "",
        "public extension Model where Self: Sendable {",
        "    func same() {}",
        "}",
        "",
    ].join("\n");
    const EXTRA =
        'import SwiftUI\n\nextension Model {\n    func extra() {\n        print("x")\n    }\n}\n\nstruct Other {\n}\n';
    const member = (symbol: string, to = "Extra.swift", more: object = {}): object => ({
        move: { from: "Model.swift", symbol },
        to,
        ...more,
    });

    test("it goes into a new extension with the module imports, or into the one that is there", async () => {
        const dir = project({ "Model.swift": MODEL, "Extra.swift": EXTRA });
        await send(dir, [member("label", "New.swift"), member("label2", "New.swift")].slice(0, 1));
        expect(read(dir, "New.swift")).toBe(
            'import SwiftUI\n\nextension Model {\n    var label: String { "\\(total) }" }\n}\n'
        );
        await send(dir, [
            member("bump", undefined, { visibility: "widen" }),
            member("run", undefined, { visibility: "widen" }),
        ]);
        expect(read(dir, "Extra.swift")).toBe(
            EXTRA.replace(
                "    }\n}\n\nstruct",
                "    }\n\n    private func bump() {\n        total += 1\n    }\n\n    func run() {\n        bump()\n    }\n}\n\nstruct"
            )
        );
        expect(read(dir, "Model.swift")).toContain("    public internal(set) var total = 0\n");
    });

    test("a private name across the cut is refused with its name, and visibility widen drops private on either side", async () => {
        const dir = project({ "Model.swift": MODEL });
        expect(await refusal(dir, [member("reset", "R.swift")])).toContain(
            "the moved code uses count, private in Model.swift"
        );
        expect(await refusal(dir, [member("bump", "R.swift", {})])).toContain(
            "still uses bump, private in the moved code"
        );
        await send(dir, [
            member("reset", "R.swift", { visibility: "widen" }),
            member("bump", "B.swift", { visibility: "widen" }),
        ]);
        expect(read(dir, "Model.swift")).toContain("    @Published var count = 0\n");
        expect(read(dir, "B.swift")).toContain("extension Model {\n    func bump() {");
    });

    test("a second binding, the access of an extension and its attributes count, and a copy hides nothing", async () => {
        const model = [
            "struct Model {}",
            "",
            "extension Model {",
            "    private var first = 0, second = 0",
            "",
            "    func read() -> Int {",
            "        second",
            "    }",
            "}",
            "",
            "private extension Model {",
            "    func helper() {}",
            "}",
            "",
            "extension Model {",
            "    func caller() {",
            "        helper()",
            "    }",
            "}",
            "",
            "@MainActor extension Model {",
            "    func draw() {}",
            "}",
            "",
        ].join("\n");
        const dir = project({ "Model.swift": model, "Extra.swift": "extension Model {\n}\n" });
        const move = (symbol: string, to = "Extra.swift", more: object = {}): object => ({
            move: { from: "Model.swift", symbol },
            to,
            ...more,
        });
        expect(await refusal(dir, [move("read", "R.swift")])).toContain("uses second, private in Model.swift");
        expect(await refusal(dir, [move("helper", "H.swift", { visibility: "widen" })])).toContain(
            "helper: private through its extension"
        );
        // Only a caller of the planner can copy into an extension; the copy stays, so it is still across the cut.
        const both = [
            { from: "Model.swift", symbol: "caller", to: "Extra.swift", members: "extension" as const },
            {
                from: "Model.swift",
                symbol: "helper",
                to: "Extra.swift",
                members: "extension" as const,
                mode: "copy" as const,
            },
        ];
        expect(() => expandMoves(both, { cwd: dir })).toThrow("helper: private through its extension");
        await send(dir, [move("draw")]);
        expect(read(dir, "Extra.swift")).toContain("@MainActor extension Model {\n    func draw() {}\n}");
    });

    test("private(set) in a private extension hides the reads too", async () => {
        const dir = project({
            "Model.swift": [
                "struct Model {}",
                "",
                "private extension Model {",
                "    private(set) var size: Int {",
                "        get { 1 }",
                "        set {}",
                "    }",
                "}",
                "",
                "extension Model {",
                "    func read() -> Int {",
                "        size",
                "    }",
                "}",
                "",
            ].join("\n"),
        });
        expect(await refusal(dir, [{ move: { from: "Model.swift", symbol: "read" }, to: "R.swift" }])).toContain(
            "size: private through its extension"
        );
    });

    test("a member that goes to a named line is warned about, and a comment behind the brace is no attribute", async () => {
        const dir = project({
            "Model.swift": "@MainActor extension Model { // helpers\n    func a() {}\n\n    func b() {}\n}\n",
            "New.swift": "func top() {}\n",
        });
        const warnings = await send(dir, [
            { move: { from: "Model.swift", symbol: "a" }, to: "New.swift", at: { after: "func top() {}" } },
        ]);
        expect(warnings.join("\n")).toContain("it is a member of Model");
        expect(read(dir, "Model.swift")).toStartWith("@MainActor extension Model { // helpers\n");
        expect(read(dir, "New.swift")).toContain("func a() {}");
    });

    test("two members go into a CRLF file one after the other", async () => {
        const dir = project({
            "Model.swift": "struct Model {\n    func a() {}\n\n    func b() {}\n}\n",
            "New.swift": "import Foundation\r\n",
        });
        await send(dir, [
            { move: { from: "Model.swift", symbol: "a" }, to: "New.swift" },
            { move: { from: "Model.swift", symbol: "b" }, to: "New.swift" },
        ]);
        expect(read(dir, "New.swift")).toContain("extension Model {\r\n    func a() {}\r\n\r\n    func b() {}\r\n}");
    });

    test("an extension keeps its access and its where clause in the other file", async () => {
        const dir = project({ "Model.swift": MODEL, "Extra.swift": EXTRA });
        await send(dir, [member("same")]);
        expect(read(dir, "Extra.swift")).toEndWith(
            "\npublic extension Model where Self: Sendable {\n    func same() {}\n}\n"
        );
    });

    test("what an extension cannot hold is refused, and code inside of a function too", async () => {
        const dir = project({ "Model.swift": MODEL });
        expect(await refusal(dir, [member("count", "R.swift")])).toContain(
            "the stored property count (line 4) cannot leave"
        );
        expect(await refusal(dir, [{ move: { from: "Model.swift", lines: [9, 9] }, to: "R.swift" }])).toContain(
            "inside of a function"
        );
        expect(read(dir, "Model.swift")).toBe(MODEL);
    });
});
