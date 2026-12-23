import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { fixImports } from "./imports";
import type { CheckInput } from "./types";

const roots: string[] = [];

afterAll(() => {
    // Temp folders only; the OS clears them.
    roots.length = 0;
});

const writeTree = (root: string, files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) {
        const abs = join(root, name);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
    }
};

const folder = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), "fr imports ě-"));
    roots.push(root);
    writeTree(root, files);
    return root;
};

const git = (root: string, ...args: string[]): void => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(0);
};

const repo = (files: Record<string, string>): string => {
    const root = folder(files);
    git(root, "init", "-q");
    git(root, "add", "-A");
    return root;
};

/** One planned file: its content on disk is `before`, the run makes it `after`. */
const plan = (root: string, file: string, after: string, before?: string | null): CheckInput => {
    const abs = join(root, file);
    const onDisk = before === undefined ? (existsSync(abs) ? readFileSync(abs, "utf8") : null) : before;
    return { cwd: root, files: [{ file, abs, before: onDisk, after }] };
};

const run = async (root: string, file: string, after: string, before?: string | null) => {
    const input = plan(root, file, after, before);
    const result = await fixImports(input);
    return {
        content: result.contents.get(input.files[0].abs),
        changes: result.changes.map((note) => note.text),
        lines: result.changes.map((note) => note.line),
        warnings: result.warnings.map((note) => note.text),
        size: result.contents.size,
    };
};

const JSON_USER = 'import { SafeJSON } from "@acme/utils/json";\n\nexport const other = SafeJSON.parse("{}");\n';

describe("adding an import", () => {
    test("takes the module the repository already imports the name from, as it is written", async () => {
        const root = repo({ "src/a.ts": JSON_USER, "src/b.ts": "export const x = 1;\n" });
        const result = await run(root, "src/b.ts", 'export const x = SafeJSON.parse("1");\n');

        expect(result.content).toBe(
            'import { SafeJSON } from "@acme/utils/json";\n\nexport const x = SafeJSON.parse("1");\n'
        );
        expect(result.changes).toEqual(['added import { SafeJSON } from "@acme/utils/json"']);
        expect(result.lines).toEqual([1]);
        expect(result.warnings).toEqual([]);
    });

    test("merges into the import of the same module and keeps quotes and semicolons", async () => {
        const root = repo({
            "a.ts": "import { alpha, gamma } from '@acme/lib'\nalpha(gamma)\n",
            "b.ts": "import { gamma } from '@acme/lib'\n\ngamma()\n",
        });
        const result = await run(root, "b.ts", "import { gamma } from '@acme/lib'\n\ngamma(alpha)\n");

        expect(result.content).toBe("import { alpha, gamma } from '@acme/lib'\n\ngamma(alpha)\n");
        expect(result.changes).toEqual(["added alpha to the import from '@acme/lib'"]);
    });

    test("recomputes a relative module for the file that needs it", async () => {
        const root = repo({
            "src/lib/helper.ts": "export const helper = () => 1;\n",
            "src/user.ts": 'import { helper } from "./lib/helper";\nhelper();\n',
            "src/deep/er/b.ts": "export const x = 1;\n",
        });
        const result = await run(root, "src/deep/er/b.ts", "export const x = helper();\n");

        expect(result.content).toBe('import { helper } from "../../lib/helper";\n\nexport const x = helper();\n');
    });

    test("uses the alias spelling only where it resolves to the same file", async () => {
        const root = repo({
            "tsconfig.json": '{ "compilerOptions": { "paths": { "@app/*": ["./src/*"] } } }\n',
            "src/lib/helper.ts": "export const helper = () => 1;\n",
            "src/user.ts": 'import { helper } from "@app/lib/helper";\nhelper();\n',
            "src/b.ts": "export const x = 1;\n",
        });
        const result = await run(root, "src/b.ts", "export const x = helper();\n");

        expect(result.content).toContain('import { helper } from "@app/lib/helper";');
    });

    test("looks for the one exporter when nobody imports the name yet", async () => {
        const root = repo({
            "src/math/clamp.ts": "export function clamp(n: number): number {\n    return n;\n}\n",
            "src/b.ts": "export const x = 1;\n",
        });
        const result = await run(root, "src/b.ts", "export const x = clamp(2);\n");

        expect(result.content).toBe('import { clamp } from "./math/clamp";\n\nexport const x = clamp(2);\n');
    });

    test("never climbs out of a package with a relative path, and says where the name is", async () => {
        const root = repo({
            "package.json": '{ "name": "app" }\n',
            "src/tool/wait.ts": "export const waitFor = () => 1;\n",
            "src/utils/package.json": '{ "name": "@acme/utils" }\n',
            "src/utils/a.ts": "export const x = 1;\n",
            "src/utils/deep/inside.ts": "export const inside = () => 1;\n",
        });
        const outside = await run(root, "src/utils/a.ts", "export const x = waitFor();\n");
        const within = await run(root, "src/utils/a.ts", "export const x = inside();\n");

        expect(outside.changes).toEqual([]);
        expect(outside.warnings).toEqual([
            'waitFor is only in "../tool/wait", which is another package: not imported, add the one you mean',
        ]);
        expect(within.content).toContain('import { inside } from "./deep/inside";');
    });

    test("sees an untracked exporter", async () => {
        const root = repo({ "b.ts": "export const x = 1;\n" });
        writeTree(root, { "fresh.ts": "export const fresh = 1;\n" });
        const result = await run(root, "b.ts", "export const x = fresh;\n");

        expect(result.content).toContain('from "./fresh"');
    });

    test("sees an exporter that the same run creates", async () => {
        const root = repo({ "b.ts": "export const x = 1;\n" });
        const input: CheckInput = {
            cwd: root,
            files: [
                {
                    file: "b.ts",
                    abs: join(root, "b.ts"),
                    before: "export const x = 1;\n",
                    after: "export const x = made();\n",
                },
                { file: "made.ts", abs: join(root, "made.ts"), before: null, after: "export const made = () => 1;\n" },
            ],
        };
        const result = await fixImports(input);

        expect(result.contents.get(join(root, "b.ts"))).toContain('import { made } from "./made";');
    });

    test("names both modules and adds nothing when the repository disagrees", async () => {
        const root = repo({
            "a.ts": 'import { join } from "node:path";\njoin();\n',
            "c.ts": 'import { join } from "@acme/strings";\njoin();\n',
            "b.ts": "export const x = 1;\n",
        });
        const result = await run(root, "b.ts", "export const x = join('a');\n");

        expect(result.size).toBe(0);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0]).toContain("node:path");
        expect(result.warnings[0]).toContain("@acme/strings");
    });

    test("names both exporters and adds nothing when two files declare the name", async () => {
        const root = repo({
            "one.ts": "export const limit = 1;\n",
            "two.ts": "export const limit = 2;\n",
            "b.ts": "export const x = 1;\n",
        });
        const result = await run(root, "b.ts", "export const x = limit;\n");

        expect(result.size).toBe(0);
        expect(result.warnings[0]).toContain("./one");
        expect(result.warnings[0]).toContain("./two");
    });

    test("names the line when nobody has the name, and stays silent when another file uses it as an ambient one", async () => {
        const root = repo({ "b.ts": "export const x = 1;\n" });
        const result = await run(root, "b.ts", "export const x = nowhere();\n");
        expect(result).toMatchObject({ size: 0, changes: [] });
        expect(result.warnings).toEqual([
            "nowhere is not declared or imported, and no other file of the repository has it",
        ]);

        const ambient = repo({ "b.ts": "export const x = 1;\n", "globals.js": "nowhere();\n" });
        expect(await run(ambient, "b.ts", "export const x = nowhere();\n")).toMatchObject({ size: 0, warnings: [] });
    });

    test("without a repository, a module the file imports already is known in any folder", async () => {
        const old = 'import { one } from "../numbers";\n\nexport const x = one;\n';
        const root = folder({ "numbers.ts": "export const one = 1;\nexport const two = 2;\n", "lib/b.ts": old });
        const result = await run(root, "lib/b.ts", old.replace("x = one", "x = one + two"));
        expect(result.content).toContain('import { one, two } from "../numbers";');
    });

    test("adds a default and a namespace import as the repository writes them", async () => {
        const root = repo({
            "a.ts": 'import pino from "pino";\nimport * as path from "node:path";\npino(path);\n',
            "b.ts": "export const x = 1;\n",
        });
        const result = await run(root, "b.ts", "export const x = pino(path.sep);\n");

        expect(result.content).toContain('import * as path from "node:path";');
        expect(result.content).toContain('import pino from "pino";');
    });

    test("leaves alone globals, declarations, parameters, strings and comments", async () => {
        const root = repo({
            "decoys.ts":
                "export const Response = 1;\nexport const Record = 2;\nexport const inner = 3;\nexport const ghost = 4;\nexport const local = 5;\nexport const div = 6;\nexport const HTMLElement = 7;\n",
            "b.tsx": "export const x = 1;\n",
        });
        const after = [
            "const local = 1;",
            "export const f = (inner: Record<string, HTMLElement>): Response => {",
            "    // ghost",
            '    const s = "ghost";',
            "    return inner as unknown as Response;",
            "};",
            'export const x = <div className="s">{local}</div>;',
            "",
        ].join("\n");
        const result = await run(root, "b.tsx", after);

        expect(result).toMatchObject({ size: 0, warnings: [], changes: [] });
    });

    test("does not add a name that was already missing before this run", async () => {
        const root = repo({ "a.ts": "export const ambient = 1;\n", "b.ts": "ambient();\n" });
        const result = await run(root, "b.ts", "ambient();\nambient(2);\n");

        expect(result.size).toBe(0);
    });

    test("marks a type-only name the way the file does", async () => {
        const root = repo({
            "types.ts": "export interface Row {\n    id: number;\n}\nexport interface Cell {\n    n: number;\n}\n",
            "b.ts": 'import type { Cell } from "./types";\n\nexport const c: Cell | null = null;\n',
        });
        const result = await run(
            root,
            "b.ts",
            'import type { Cell } from "./types";\n\nexport const c: Cell | Row | null = null;\n'
        );

        expect(result.content).toContain('import type { Cell, Row } from "./types";');
    });

    test("marks a type-only name the way the neighbours do", async () => {
        const root = repo({
            "dir/types.ts": "export interface Row {\n    id: number;\n}\n",
            "dir/n.ts": 'import type { Other } from "@acme/x";\nexport const n: Other | null = null;\n',
            "dir/b.ts": "export const x = 1;\n",
        });
        const result = await run(root, "dir/b.ts", "export const x: Row | null = null;\n");

        expect(result.content).toContain('import type { Row } from "./types";');
    });

    test("writes no type marker when nobody around writes one", async () => {
        const root = repo({ "types.ts": "export class Row {}\n", "b.ts": "export const x = 1;\n" });
        const result = await run(root, "b.ts", "export const x: Row | null = null;\n");

        expect(result.content).toContain('import { Row } from "./types";');
    });

    test("turns a type import into a value import when the run uses the value", async () => {
        const root = repo({
            "types.ts": "export class Row {}\nexport interface Cell {}\n",
            "b.ts": 'import type { Cell, Row } from "./types";\n\nexport const x: Row | Cell | null = null;\n',
        });
        const result = await run(
            root,
            "b.ts",
            'import type { Cell, Row } from "./types";\n\nexport const x: Row | Cell = new Row();\n'
        );

        expect(result.content).toContain('import { type Cell, Row } from "./types";');
        expect(result.changes[0]).toContain("value import");
    });

    test("drops the inline type marker of an entry", async () => {
        const root = repo({
            "types.ts": "export class Row {}\n",
            "b.ts": 'import { type Row } from "./types";\nexport const x: Row | null = null;\n',
        });
        const result = await run(
            root,
            "b.ts",
            'import { type Row } from "./types";\nexport const x: Row = new Row();\n'
        );

        expect(result.content).toBe('import { Row } from "./types";\nexport const x: Row = new Row();\n');
    });
});

describe("an import the edit removed", () => {
    const FILES = {
        "lib.ts": "export const a = 1;\nexport const b = 2;\n",
        "u.ts": 'import { a, b } from "./lib";\n\nexport const x = a + b;\n',
    };

    test("comes back while the file still uses the name", async () => {
        const result = await run(repo(FILES), "u.ts", 'import { b } from "./lib";\n\nexport const x = a + b;\n');

        expect(result.content).toBe(FILES["u.ts"]);
    });

    test("is told when nothing exports the name any more", async () => {
        const root = repo({ ...FILES, "lib.ts": "export const b = 2;\n" });
        const result = await run(root, "u.ts", 'import { b } from "./lib";\n\nexport const x = a + b;\n');

        expect(result.size).toBe(0);
        expect(result.warnings).toEqual([
            'a was imported from "./lib", which no longer exports it: not imported, add the one you mean',
        ]);
        expect(result.lines).toEqual([]);
    });

    test("comes back from its own module, not from the one another file takes the name from", async () => {
        const root = repo({
            "left.ts": "export const a = 1;\nexport const b = 2;\n",
            "right.ts": "export const a = 3;\n",
            "other.ts": 'import { a } from "./right";\n\nexport const y = a;\n',
            "u.ts": 'import { a, b } from "./left";\n\nexport const x = a + b;\n',
        });
        const result = await run(root, "u.ts", 'import { b } from "./left";\n\nexport const x = a + b;\n');

        expect(result.content).toBe('import { a, b } from "./left";\n\nexport const x = a + b;\n');
        expect(result.warnings).toEqual([]);
    });

    test("is not replaced by another module's name once its own module lost it", async () => {
        const root = repo({
            "left.ts": "export const b = 2;\n",
            "right.ts": "export const a = 3;\n",
            "other.ts": 'import { a } from "./right";\n\nexport const y = a;\n',
            "u.ts": 'import { a, b } from "./left";\n\nexport const x = a + b;\n',
        });
        const result = await run(root, "u.ts", 'import { b } from "./left";\n\nexport const x = a + b;\n');

        expect(result.size).toBe(0);
        expect(result.warnings.join()).toContain("no longer exports it");
    });

    test("is told when the module gives the name as its default only", async () => {
        for (const declared of ["function a() {}", "async function* a() {}", "class a {}"]) {
            const root = repo({ ...FILES, "lib.ts": `export default ${declared}\nexport const b = 2;\n` });
            const result = await run(root, "u.ts", 'import { b } from "./lib";\n\nexport const x = a + b;\n');

            expect(result.size).toBe(0);
            expect(result.warnings.join()).toContain("no longer exports it");
        }
    });

    test("comes back when a default declaration is also listed under its own name", async () => {
        const root = repo({
            ...FILES,
            "lib.ts": "export default function a() {}\nexport { a };\nexport const b = 2;\n",
        });
        const result = await run(root, "u.ts", 'import { b } from "./lib";\n\nexport const x = a + b;\n');

        expect(result.content).toBe(FILES["u.ts"]);
    });

    test("keeps its alias, and passes through a barrel", async () => {
        const root = repo({
            "lib/a.ts": "export const one = 1;\nexport const two = 2;\n",
            "lib/index.ts": 'export * from "./a";\n',
            "u.ts": 'import { one as first, two } from "./lib";\n\nexport const x = first + two;\n',
        });
        const result = await run(root, "u.ts", 'import { two } from "./lib";\n\nexport const x = first + two;\n');

        expect(result.content).toContain("one as first");
        expect(result.warnings).toEqual([]);
    });

    test("a type-only default and named import come back as two statements", async () => {
        const root = repo({
            "lib.ts": "export default interface Foo {}\nexport interface Bar {}\n",
            "c.ts": "export interface Baz {}\n",
            "u.ts": "1;\n",
        });
        const imports = 'import type Foo from "./lib";\nimport type { Bar } from "./lib";\n';
        const rest = 'import type { Baz } from "./c";\n\nexport const x = (a: Foo, b: Bar, c: Baz) => 1;\n';
        const result = await run(root, "u.ts", rest, `${imports}${rest}`);

        expect(result.content).toContain('import type Foo from "./lib";');
        expect(result.content).toContain('import type { Bar } from "./lib";');
    });
});

test("past the time limit a file stays as given and is named as unknown", async () => {
    const root = repo({ "src/a.ts": JSON_USER, "src/b.ts": "export const x = 1;\n" });
    const input = plan(root, "src/b.ts", 'export const x = SafeJSON.parse("1");\n');
    const result = await fixImports({ ...input, deadline: Date.now() - 1 });

    expect(result.contents.size).toBe(0);
    expect(result.warnings.map((note) => note.text)).toEqual([
        "imports unknown: the time limit of the run ran out, so it is written as you gave it",
    ]);
});

test("a time limit that runs out while the found files are read is unknown too", async () => {
    const many = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`src/n${i}.ts`, `// SafeJSON\nexport const n${i} = 1;\n`])
    );
    const root = repo({ ...many, "src/z.ts": JSON_USER, "src/b.ts": "export const x = 1;\n" });
    const input = plan(root, "src/b.ts", 'export const x = SafeJSON.parse("1");\n');
    const now = Date.now();
    let looks = 0;
    // The clock passes the limit at the tenth look: after the search, before the last of the 31 files.
    const clock = spyOn(Date, "now").mockImplementation(() => (++looks < 10 ? now : now + 120_000));
    try {
        const result = await fixImports({ ...input, deadline: now + 60_000 });

        expect(result.contents.size).toBe(0);
        expect(result.warnings.map((note) => note.text)).toEqual([
            "imports unknown: the time limit of the run ran out, so it is written as you gave it",
        ]);
    } finally {
        clock.mockRestore();
    }
});

test("two defaults of one module each get their own statement", async () => {
    const root = repo({
        "one.ts": 'import First from "@acme/widgets";\nFirst();\n',
        "two.ts": 'import Second from "@acme/widgets";\nSecond();\n',
        "u.ts": "1;\n",
    });
    const result = await run(root, "u.ts", "First();\nSecond();\n");

    expect(result.content).toContain('import First from "@acme/widgets";');
    expect(result.content).toContain('import Second from "@acme/widgets";');
    expect(result.warnings).toEqual([]);
});

describe("removing an import", () => {
    const LIB = { "lib.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n" };

    test("removes only what this run made unused", async () => {
        const root = repo({ ...LIB, "u.ts": 'import { a, b, c } from "./lib";\n\nexport const x = a + b;\n' });
        const result = await run(root, "u.ts", 'import { a, b, c } from "./lib";\n\nexport const x = a;\n');

        expect(result.content).toBe('import { a, c } from "./lib";\n\nexport const x = a;\n');
        expect(result.changes).toEqual(['removed the unused import of b from "./lib"']);
    });

    test("removes the whole statement and the blank line it leaves at the top", async () => {
        const root = repo({ ...LIB, "u.ts": 'import { a } from "./lib";\n\nexport const x = a;\n' });
        const result = await run(root, "u.ts", 'import { a } from "./lib";\n\nexport const x = 1;\n');

        expect(result.content).toBe("export const x = 1;\n");
    });

    test("never touches a side-effect import", async () => {
        const root = repo({ ...LIB, "u.ts": 'import "./lib";\nexport const x = 1;\n' });
        const result = await run(root, "u.ts", 'import "./lib";\nexport const x = 2;\n');

        expect(result.size).toBe(0);
    });

    test("keeps a bare import when the module runs code at load", async () => {
        const root = repo({
            "boot.ts": "console.log('booted');\nexport const a = 1;\n",
            "u.ts": 'import { a } from "./boot";\nexport const x = a;\n',
        });
        const result = await run(root, "u.ts", 'import { a } from "./boot";\nexport const x = 1;\n');

        expect(result.content).toBe('import "./boot";\nexport const x = 1;\n');
    });

    test("removes the whole import of a module that only builds its own values", async () => {
        const root = repo({
            "log.ts":
                'import { a } from "./boot";\nconst log = make(a);\nexport { log };\n\nif (import.meta.main) {\n    run();\n}\n',
            "boot.ts": "console.log('booted');\nexport const a = 1;\n",
            "u.ts": 'import { log } from "./log";\nexport const x = log;\n',
        });
        const result = await run(root, "u.ts", 'import { log } from "./log";\nexport const x = 1;\n');

        expect(result.content).toBe("export const x = 1;\n");
    });

    test("keeps an export-list use and a classic JSX React import", async () => {
        const root = repo({
            ...LIB,
            "u.tsx": 'import React from "react";\nimport { a } from "./lib";\nexport const x = <b>{a}</b>;\n',
        });
        const result = await run(
            root,
            "u.tsx",
            'import React from "react";\nimport { a } from "./lib";\nexport const x = <b>2</b>;\nexport { a };\n'
        );

        expect(result.size).toBe(0);
    });

    test("removes and adds in one run", async () => {
        const root = repo({ ...LIB, "u.ts": 'import { a } from "./lib";\nexport const x = a;\n' });
        const result = await run(root, "u.ts", 'import { a } from "./lib";\nexport const x = b;\n');

        expect(result.content).toBe('import { b } from "./lib";\nexport const x = b;\n');
    });
});

describe("the bytes around the change", () => {
    test("keeps CRLF, a BOM and a missing final newline", async () => {
        const root = repo({
            "lib.ts": "export const a = 1;\n",
            "u.ts": "\uFEFFexport const x = 1;\r\nexport const y = 2;",
        });
        const result = await run(root, "u.ts", "\uFEFFexport const x = a;\r\nexport const y = 2;");

        expect(result.content).toBe(
            '\uFEFFimport { a } from "./lib";\r\n\r\nexport const x = a;\r\nexport const y = 2;'
        );
    });

    test("puts a new import under a shebang, a directive and a file header", async () => {
        const root = repo({ "lib.ts": "export const a = 1;\n", "u.ts": "1;\n" });
        const head = '#!/usr/bin/env bun\n"use strict";\n/** The file. */\n\n';
        const result = await run(root, "u.ts", `${head}/** Doc of x. */\nexport const x = a;\n`);

        expect(result.content).toBe(`${head}import { a } from "./lib";\n\n/** Doc of x. */\nexport const x = a;\n`);
    });

    test("handles a new file, an empty file and a path with a space and an accent", async () => {
        const root = repo({ "my lib/číslo.ts": "export const číslo = 1;\n" });

        expect((await run(root, "new file.ts", "export const x = číslo;\n", null)).content).toBe(
            'import { číslo } from "./my lib/číslo";\n\nexport const x = číslo;\n'
        );
        expect(await run(root, "empty.ts", "", null)).toMatchObject({ size: 0, warnings: [] });
    });
});

describe("when something is unknown", () => {
    test("says so for content that does not parse", async () => {
        const root = repo({ "lib.ts": "export const a = 1;\n", "u.ts": "1;\n" });
        const result = await run(root, "u.ts", "export const x = a + (;\n");

        expect(result.size).toBe(0);
        expect(result.warnings[0]).toContain("does not parse");
    });

    test("says so when the repository search fails", async () => {
        const root = folder({ "far/lib.ts": "export const a = 1;\n", "u.ts": "1;\n", ".git": "gitdir: /nowhere\n" });
        const result = await run(root, "u.ts", "export const x = a;\n");

        expect(result.size).toBe(0);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0]).toContain("not searched");
    });

    test("still takes a name from the folder and from the files of the run when the search fails", async () => {
        const root = folder({ "lib.ts": "export const a = 1;\n", "u.ts": "1;\n", ".git": "gitdir: /nowhere\n" });
        const made = join(root, "far", "made.ts");
        const input = plan(root, "u.ts", "export const x = a + b;\n");
        input.files.push({ file: "far/made.ts", abs: made, before: null, after: "export const b = 2;\n" });
        const result = await fixImports(input);

        expect(result.contents.get(join(root, "u.ts"))).toContain('import { b } from "./far/made";');
        expect(result.contents.get(join(root, "u.ts"))).toContain('import { a } from "./lib";');
        expect(result.warnings).toEqual([]);
    });

    test("says so when no compiler is found, and changes nothing", () => {
        const root = repo({ "lib.ts": "export const a = 1;\n", "u.ts": "1;\n" });
        const script = `import { fixImports } from ${JSON.stringify(join(import.meta.dir, "imports.ts"))};
const r = await fixImports({ cwd: ${JSON.stringify(root)}, files: [{ file: "u.ts", abs: ${JSON.stringify(join(root, "u.ts"))}, before: "1;", after: "a;" }] });
console.log(JSON.stringify([r.contents.size, r.warnings.map((w) => w.text)]));`;
        const child = spawnSync(process.execPath, ["-e", script], {
            encoding: "utf8",
            env: { ...process.env, FABLE_REPLACE_PARSER: "text" },
        });

        expect(child.stderr).toBe("");
        const [size, warnings] = JSON.parse(child.stdout);
        expect(size).toBe(0);
        expect(warnings[0]).toContain("imports not checked");
    });

    test("looks only at neighbours outside a repository", async () => {
        const root = folder({
            "dir/lib.ts": "export const near = 1;\n",
            "other/far.ts": "export const far = 2;\n",
            "dir/u.ts": "1;\n",
        });
        const result = await run(root, "dir/u.ts", "export const x = near + far;\n");

        expect(result.content).toContain('import { near } from "./lib";');
        expect(result.content).not.toContain("far.ts");
        expect(result.content).not.toContain('"../other/far"');
    });

    test("looks only at neighbours when there is no git binary", async () => {
        const root = repo({ "dir/lib.ts": "export const near = 1;\n", "dir/u.ts": "1;\n" });
        await env.testing.withOverrides({ PATH: join(root, "empty-bin") }, async () => {
            const result = await run(root, "dir/u.ts", "export const x = near;\n");

            expect(result.content).toContain('import { near } from "./lib";');
            expect(result.warnings[0]).toContain("git was not found");
        });
    });
});

describe("what it leaves alone", () => {
    test("other languages, declaration files and CommonJS", async () => {
        const root = repo({ "lib.ts": "export const a = 1;\n", "u.cjs": "1;\n" });
        for (const file of ["u.php", "u.swift", "u.md", "u.d.ts", "u.cjs"]) {
            expect(await run(root, file, "a;\n", "1;\n")).toMatchObject({ size: 0, warnings: [] });
        }
    });

    test("spawns no process for a file of this repository with no free name", async () => {
        const file = join(import.meta.dir, "..", "move-imports-ts.ts");
        const before = readFileSync(file, "utf8");
        const trace = join(folder({}), "git-trace.log");
        await env.testing.withOverrides({ GIT_TRACE: trace }, async () => {
            const result = await fixImports({
                cwd: import.meta.dir,
                files: [
                    {
                        file,
                        abs: file,
                        before,
                        after: `${before}// a note about resolveThing\nexport const added = createResolver();\n`,
                    },
                ],
            });

            expect(result.contents.size).toBe(0);
            expect(existsSync(trace)).toBe(false);
        });
    });
});

describe("shapes that are easy to get wrong", () => {
    test("imports a JSX component, and never an element of the page", async () => {
        const root = repo({
            "ui.tsx": "export function Button() {\n    return null;\n}\nexport const span = 1;\n",
            "b.tsx": "export const x = 1;\n",
        });
        const result = await run(root, "b.tsx", "export const x = <span><Button /></span>;\n");

        expect(result.content).toBe('import { Button } from "./ui";\n\nexport const x = <span><Button /></span>;\n');
    });

    test("an element of the page is no use of a name that another word of the line spells", async () => {
        const root = repo({
            "kit.ts": "export const label = 1;\nexport const p = 2;\n",
            "b.tsx": "export const x = 1;\n",
        });
        const after =
            'export const x = (\n    <label aria-label="p">\n        <p className="p-4 label">\n            p label\n        </p>\n    </label>\n);\n';
        const result = await run(root, "b.tsx", after);

        expect(result.size).toBe(0);
        expect(result.warnings).toEqual([]);
    });

    test("finds a name with a dollar sign", async () => {
        const root = repo({ "lib.ts": "export const $run = 1;\n", "b.ts": "export const x = 1;\n" });
        const result = await run(root, "b.ts", "export const x = $run;\n");

        expect(result.content).toContain('import { $run } from "./lib";');
    });

    test("adds braces beside a default import", async () => {
        const root = repo({
            "a.ts": 'import logger, { level } from "@acme/log";\nlogger(level);\n',
            "b.ts": 'import logger from "@acme/log";\nlogger();\n',
        });
        const result = await run(root, "b.ts", 'import logger from "@acme/log";\nlogger(level);\n');

        expect(result.content).toBe('import logger, { level } from "@acme/log";\nlogger(level);\n');
    });

    test("keeps the layout and the comments of a list on several lines in a CRLF file", async () => {
        const root = repo({
            "lib.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
            "u.ts": 'import {\r\n    a, // first\r\n    c,\r\n} from "./lib";\r\n\r\nexport const x = a + c;\r\n',
        });
        const result = await run(
            root,
            "u.ts",
            'import {\r\n    a, // first\r\n    c,\r\n} from "./lib";\r\n\r\nexport const x = a + c + b;\r\n'
        );

        expect(result.content).toBe(
            'import {\r\n    a, // first\r\n    b,\r\n    c,\r\n} from "./lib";\r\n\r\nexport const x = a + c + b;\r\n'
        );
    });

    test("puts a new import where a removed one stood", async () => {
        const root = repo({
            "one.ts": "export const one = 1;\n",
            "two.ts": "export const two = 2;\n",
            "u.ts": 'import { one } from "./one";\n\nexport const x = one;\n',
        });
        const result = await run(root, "u.ts", 'import { one } from "./one";\n\nexport const x = two;\n');

        expect(result.content).toBe('import { two } from "./two";\n\nexport const x = two;\n');
        expect(result.changes).toHaveLength(2);
    });

    test("removes two statements and leaves no empty top", async () => {
        const root = repo({
            "one.ts": "export const one = 1;\nexport const two = 2;\n",
            "u.ts": 'import { one } from "./one";\nimport { two } from "./one.ts";\n\nexport const x = one + two;\n',
        });
        const result = await run(
            root,
            "u.ts",
            'import { one } from "./one";\nimport { two } from "./one.ts";\n\nexport const x = 0;\n'
        );

        expect(result.content).toBe("export const x = 0;\n");
    });

    test("does not split a comment from the import it belongs to", async () => {
        const root = repo({
            "a.ts": "export const a = 1;\n",
            "z.ts": "export const z = 1;\n",
            "u.ts": '// biome-ignore lint: order\nimport { z } from "./z";\nexport const x = z;\n',
        });
        const result = await run(
            root,
            "u.ts",
            '// biome-ignore lint: order\nimport { z } from "./z";\nexport const x = z + a;\n'
        );

        expect(result.content).toStartWith('import { a } from "./a";\n// biome-ignore lint: order\nimport { z }');
    });

    test("writes the extension the file writes", async () => {
        const root = repo({
            "a.ts": "export const a = 1;\n",
            "z.ts": "export const z = 1;\n",
            "u.ts": 'import { z } from "./z.ts";\nexport const x = z;\n',
        });
        const result = await run(root, "u.ts", 'import { z } from "./z.ts";\nexport const x = z + a;\n');

        expect(result.content).toContain('import { a } from "./a.ts";');
    });

    test("ignores an installed package's own files", async () => {
        const root = repo({ "u.ts": "1;\n" });
        writeTree(root, { "node_modules/p/index.ts": "export const installed = 1;\n" });
        const result = await run(root, "u.ts", "export const x = installed;\n");

        expect(result.size).toBe(0);
    });

    test("leaves a name that a type declares with infer", async () => {
        const root = repo({ "lib.ts": "export type Item = 1;\n", "u.ts": "1;\n" });
        const result = await run(root, "u.ts", "export type X<T> = T extends Array<infer Item> ? Item : never;\n");

        expect(result.size).toBe(0);
    });

    test("gives a CommonJS script no import line", async () => {
        const root = repo({ "lib.js": "export const a = 1;\n", "u.js": 'const fs = require("fs");\n' });
        const result = await run(root, "u.js", 'const fs = require("fs");\na(fs);\n');

        expect(result.size).toBe(0);
    });
});

describe("old content and JSDoc", () => {
    test("says so when the old content does not parse, and removes nothing", async () => {
        const root = repo({
            "lib.ts": "export const a = 1;\n",
            "u.ts": 'import { a } from "./lib";\nexport const x = a + (;\n',
        });
        const result = await run(root, "u.ts", 'import { a } from "./lib";\nexport const x = 1;\n');

        expect(result.size).toBe(0);
        expect(result.warnings[0]).toContain("unused imports not checked");
    });

    test("keeps an import that only a JSDoc type still names", async () => {
        const root = repo({
            "lib.js": "export class Row {}\n",
            "u.js": 'import { Row } from "./lib";\nexport const x = new Row();\n',
        });
        const result = await run(
            root,
            "u.js",
            'import { Row } from "./lib";\n/** @type {Row} */\nexport const x = null;\n'
        );

        expect(result.size).toBe(0);
    });
});

test("reads a package or alias spelling the way it resolves from the file that needs it", async () => {
    const root = repo({
        "tsconfig.json": '{ "compilerOptions": { "paths": { "@lib/*": ["./src/*"] } } }\n',
        "src/json.ts": "export const Json = 1;\n",
        "src/user.ts": 'import { Json } from "@lib/json";\nJson;\n',
        "mobile/tsconfig.json": '{ "compilerOptions": { "paths": { "@lib/*": ["./shims/*"] } } }\n',
        "mobile/shims/json.ts": "export const Json = 2;\n",
        "mobile/app.ts": 'import { Json } from "@lib/json";\nJson;\n',
        "src/b.ts": "export const x = 1;\n",
    });
    const result = await run(root, "src/b.ts", "export const x = Json;\n");

    expect(result.warnings).toEqual([]);
    expect(result.content).toContain('import { Json } from "@lib/json";');
});

test("does not count another app's own alias, which means nothing from this file", async () => {
    const root = repo({
        "lib/json.ts": "export const Json = 1;\n",
        "user.ts": 'import { Json } from "./lib/json";\nJson;\n',
        "mobile/tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./shims/*"] } } }\n',
        "mobile/shims/json.ts": "export const Json = 2;\n",
        "mobile/app.ts": 'import { Json } from "@/json";\nJson;\n',
        "b.ts": "export const x = 1;\n",
    });
    const result = await run(root, "b.ts", "export const x = Json;\n");

    expect(result.warnings).toEqual([]);
    expect(result.content).toContain('import { Json } from "./lib/json";');
});
