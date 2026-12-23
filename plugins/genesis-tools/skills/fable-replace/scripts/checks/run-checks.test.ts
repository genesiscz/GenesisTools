import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rollback } from "../backup-and-rollback";
import { FableReplaceError } from "../internal";
import { run } from "../sweep-many-files";
import type { FileEdit, RunReport } from "../types";

// The checks as run() uses them: what they add lands with the ops, a broken data file stops the batch, and nothing
// runs for a batch that writes nothing. Each check has its own tests beside it.

let base = "";
let dir = "";
let count = 0;
let home: string | undefined;

const put = (rel: string, content: string): void => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
};

const read = (rel: string): string => fs.readFileSync(path.join(dir, rel), "utf8");

const sweep = (edits: FileEdit[], options: Partial<Parameters<typeof run>[0]> = {}): Promise<RunReport> =>
    run({ edits, cwd: dir, check: "fast", ...options });

const refusedReport = async (
    edits: FileEdit[],
    options: Partial<Parameters<typeof run>[0]> = {}
): Promise<RunReport> => {
    const err: unknown = await sweep(edits, options).catch((thrown: unknown) => thrown);
    if (err instanceof FableReplaceError && err.report !== undefined) {
        return err.report;
    }

    throw new Error(`the run did not fail with a report: ${String(err)}`);
};

beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "fr checks ů-"));
    home = process.env.FABLE_REPLACE_HOME;
    process.env.FABLE_REPLACE_HOME = path.join(base, "home");
});

beforeEach(() => {
    count += 1;
    dir = path.join(base, `case ${count}`);
    fs.mkdirSync(dir, { recursive: true });
});

afterAll(() => {
    if (home === undefined) {
        delete process.env.FABLE_REPLACE_HOME;
    } else {
        process.env.FABLE_REPLACE_HOME = home;
    }

    fs.rmSync(base, { recursive: true, force: true });
});

describe("check: fast", () => {
    const USE = 'import { one } from "./numbers";\n\nexport const keep = 0;\nexport const sum = one;\n';

    test("the import line of a new name lands with the edit, and the changed lines name it", async () => {
        put("numbers.ts", "export const one = 1;\nexport const two = 2;\n");
        put("use.ts", USE);
        const report = await sweep([{ file: "use.ts", ops: [{ find: "sum = one;", replace: "sum = one + two;" }] }]);

        expect(read("use.ts")).toBe(
            'import { one, two } from "./numbers";\n\nexport const keep = 0;\nexport const sum = one + two;\n'
        );
        expect(report.changes?.map(({ file }) => file)).toEqual(["use.ts"]);
        expect(report.files[0].changedLines).toBe("1,4");
        expect(report.files[0].diffStat).toEqual({ added: 2, removed: 2 });
    });

    test("without check, only the ops land", async () => {
        put("numbers.ts", "export const one = 1;\nexport const two = 2;\n");
        put("use.ts", USE);
        const report = await sweep([{ file: "use.ts", ops: [{ find: "sum = one;", replace: "sum = one + two;" }] }], {
            check: undefined,
        });

        expect(read("use.ts")).toBe(
            'import { one } from "./numbers";\n\nexport const keep = 0;\nexport const sum = one + two;\n'
        );
        expect(report.changes).toEqual([]);
    });

    test("a dry run tells the same change and writes nothing", async () => {
        put("numbers.ts", "export const one = 1;\nexport const two = 2;\n");
        put("use.ts", USE);
        const report = await sweep([{ file: "use.ts", ops: [{ find: "sum = one;", replace: "sum = one + two;" }] }], {
            dryRun: true,
        });

        expect(report.changes).toHaveLength(1);
        expect(report.files[0].changedLines).toBe("1,4");
        expect(read("use.ts")).toBe(USE);
    });

    test("a JSON file the ops broke stops the whole batch", async () => {
        put("data.json", '{\n    "a": 1\n}\n');
        put("other.txt", "old\n");
        const report = await refusedReport([
            { file: "other.txt", ops: [{ find: "old", replace: "new" }] },
            { file: "data.json", ops: [{ find: '"a": 1', replace: '"a": 1 "b": 2' }] },
        ]);

        expect(report.written).toEqual([]);
        expect(report.files[1].postConditionFailures[0]).toContain("does not parse after it");
        expect(read("other.txt")).toBe("old\n");
        expect(read("data.json")).toBe('{\n    "a": 1\n}\n');
    });

    test("a run without a check still refuses broken data and names a leftover, and its bytes stay the caller's", async () => {
        put("numbers.ts", "export const one = 1;\nexport const two = 2;\n");
        put("a.test.ts", 'import { one } from "./numbers";\ntest( "one", () => one);\n');
        put("data.yaml", "a: 1\n");
        const broken = [{ file: "data.yaml", ops: [{ find: "a: 1", replace: "a: [1" }] }];
        const report = await refusedReport(broken, { check: undefined });
        expect(report.files[0].postConditionFailures[0]).toContain("does not parse after it");
        expect(read("data.yaml")).toBe("a: 1\n");
        await sweep(broken, { check: undefined, syntaxCheck: false });
        expect(read("data.yaml")).toBe("a: [1\n");

        const only = [
            { file: "a.test.ts", ops: [{ find: 'test( "one", () => one)', replace: 'test.only( "two", () => two)' }] },
        ];
        const left = await sweep(only, { check: undefined });
        expect(left.warnings?.join()).toContain("a.test.ts:2");
        expect(read("a.test.ts")).toBe('import { one } from "./numbers";\ntest.only( "two", () => two);\n');
    });
    test("a data file that was broken before stays editable", async () => {
        put("data.json", '{ "a": 1, }}\n');
        const report = await sweep([{ file: "data.json", ops: [{ find: '"a": 1', replace: '"a": 2' }] }]);
        expect(report.ok).toBe(true);
        expect(read("data.json")).toBe('{ "a": 2, }}\n');
    });

    test("a leftover on a changed line is a warning with its line", async () => {
        put("a.test.ts", 'test("one", () => {});\n');
        const report = await sweep([{ file: "a.test.ts", ops: [{ find: "test(", replace: "test.only(" }] }]);
        expect(report.ok).toBe(true);
        expect(report.warnings?.join()).toContain("a.test.ts:1");
    });

    test("a renamed file is checked under its new name", async () => {
        put("numbers.ts", "export const one = 1;\nexport const two = 2;\n");
        put("use.ts", USE);
        const report = await sweep([
            {
                file: "use.ts",
                renameTo: "lib/use.ts",
                ops: [
                    { find: "./numbers", replace: "../numbers" },
                    { find: "sum = one;", replace: "sum = one + two;" },
                ],
            },
        ]);
        expect(report.warnings).toEqual([]);
        expect(read("lib/use.ts")).toBe(
            'import { one, two } from "../numbers";\n\nexport const keep = 0;\nexport const sum = one + two;\n'
        );
    });
});

describe("the checks and what the edit asked for", () => {
    test("a check that would break a condition of the edit is left out, and its notes with it", async () => {
        put("numbers.ts", "export const one = 1;\n");
        put("use.ts", "export const keep = 0;\n");
        const report = await sweep([
            { file: "use.ts", ops: [{ find: "keep = 0", replace: "keep = one" }], absentAfter: ["import"] },
        ]);

        expect(report.ok).toBe(true);
        expect(read("use.ts")).toBe("export const keep = one;\n");
        expect(report.changes).toEqual([]);
        expect(report.warnings?.join()).toContain("was left out");
    });

    test("a renamed module runs the test that still imports the old path", async () => {
        put("package.json", '{"packageManager":"bun@1.0.0","scripts":{"test":"bun test"}}\n');
        put("a.ts", "export const a = 1;\n");
        put(
            "user.test.ts",
            'import { expect, test } from "bun:test";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n'
        );
        const report = await refusedReport([{ file: "a.ts", renameTo: "b.ts" }], { check: "full" });

        expect(report.checks?.tests.files).toEqual(["user.test.ts"]);
        expect(report.checks?.tests.failed.length).toBeGreaterThan(0);
    }, 60_000);

    test("the undo keeps an edit made to a swept file while the linked tests ran", async () => {
        put("package.json", '{"packageManager":"bun@1.0.0","scripts":{"test":"bun test"}}\n');
        put("a.ts", "export const a = 1;\n");
        put(
            "a.test.ts",
            'import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("w", () => writeFileSync(`${import.meta.dir}/a.ts`, "by hand\\n"));\n'
        );
        const backupDir = path.join(dir, "backup");
        const edits = [{ file: "a.ts", ops: [{ find: "a = 1", replace: "a = 2" }] }];
        const report = await sweep(edits, { check: "full", backupDir });
        const undo = rollback({ backupDir });

        expect(report.warnings?.join()).toContain("a.ts: changed while the linked tests ran");
        expect(undo.drifted).toEqual([path.join(dir, "a.ts")]);
        expect(read("a.ts")).toBe("by hand\n");
    }, 60_000);

    test("a forced undo takes back a git move whose file a linked test rewrote", async () => {
        put("package.json", '{"packageManager":"bun@1.0.0","scripts":{"test":"bun test"}}\n');
        put("a.ts", "export const a = 1;\n");
        put(
            "w.test.ts",
            'import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\nimport { a } from "./b";\ntest("w", () => writeFileSync(`${import.meta.dir}/b.ts`, `by hand ${a}\n`));\n'
        );
        const git = (...args: string[]): string => {
            const done = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
            expect(done.status).toBe(0);
            return done.stdout;
        };
        git("init", "-q");
        git("add", "-A");
        git("-c", "user.name=alice", "-c", "user.email=alice@example.com", "commit", "-q", "-m", "state");
        const backupDir = path.join(base, `undo ${count}`);
        await sweep([{ file: "a.ts", renameTo: "b.ts", gitMove: true }], { check: "full", backupDir });
        expect(read("b.ts")).toBe("by hand 1\n");
        expect(git("ls-files")).toContain("b.ts");
        rollback({ backupDir, force: true });

        expect(read("a.ts")).toBe("export const a = 1;\n");
        expect(fs.existsSync(path.join(dir, "b.ts"))).toBe(false);
        expect(git("ls-files")).toBe("a.ts\npackage.json\nw.test.ts\n");
    }, 60_000);
});

describe("the undo after a verify command", () => {
    test("keeps a file that changed while the command ran, restores the others, and says so", async () => {
        put("a.txt", "one\n");
        put("b.txt", "two\n");
        const backupDir = path.join(dir, "backup");
        const report = await sweep(
            [
                { file: "a.txt", ops: [{ find: "one", replace: "uno" }] },
                { file: "b.txt", ops: [{ find: "two", replace: "dos" }] },
            ],
            { backupDir, verifyCommand: "cp b.txt a.txt" }
        );

        expect(report.warnings?.join()).toContain("changed while the verify command ran");
        const undo = rollback({ backupDir });
        expect(undo.drifted).toEqual([path.join(dir, "a.txt")]);
        expect(read("a.txt")).toBe("dos\n");
        expect(read("b.txt")).toBe("two\n");

        rollback({ backupDir, force: true });
        expect(read("a.txt")).toBe("one\n");
    });
});

describe("one op", () => {
    test("atLine changes the occurrence on that line only, and a wrong line names the right ones", async () => {
        put("a.txt", "x\ny\nx\n");
        await sweep([{ file: "a.txt", ops: [{ find: "x", replace: "z", atLine: 3 }] }]);
        expect(read("a.txt")).toBe("x\ny\nz\n");

        put("a.txt", "x\ny\nx\n");
        const report = await refusedReport([{ file: "a.txt", ops: [{ find: "x", replace: "z", atLine: 2 }] }]);
        expect(report.files[0].ops[0].reason).toContain("no occurrence starts at line 2; found 2 at line(s) 1, 3");
        expect(read("a.txt")).toBe("x\ny\nx\n");
    });

    test("an op that equals its text is named and stops nothing", async () => {
        put("a.txt", "one\ntwo\n");
        const report = await sweep([
            {
                file: "a.txt",
                ops: [
                    { find: "one", replace: "one" },
                    { find: "two", replace: "2" },
                ],
            },
        ]);
        expect(report.missCount).toBe(0);
        expect(report.warnings?.[0]).toContain("this op changed nothing");
        expect(read("a.txt")).toBe("one\n2\n");
    });
});

test("check fast past the deadline writes the caller's text and names what it did not look at", async () => {
    put("numbers.ts", "export const one = 1;\n");
    put("use.ts", 'import { one } from "./numbers";\n\nexport const sum = one;\n');
    const report = await sweep([{ file: "use.ts", ops: [{ find: "sum = one;", replace: "sum = two;" }] }], {
        deadline: Date.now() - 1,
    });

    expect(report.ok).toBe(true);
    expect(read("use.ts")).toBe('import { one } from "./numbers";\n\nexport const sum = two;\n');
    expect(report.warnings?.join("\n")).toContain("imports unknown");
});

test("broken data is not excused by a source in another format or with conflict markers", async () => {
    put("note.txt", "plain text\n");
    put("x.json", '<<<<<<< ours\n{"a":1}\n=======\n{"a":2}\n>>>>>>> theirs\n');
    const renamed = await refusedReport([{ file: "note.txt", renameTo: path.join(dir, "note.json") }]);
    expect(renamed.ok).toBe(false);
    const conflicted = await refusedReport([
        { file: "x.json", ops: [{ find: read("x.json"), replace: '{"a":1,}\n' }] },
    ]);
    expect(conflicted.ok).toBe(false);
    expect(read("note.txt")).toBe("plain text\n");
    expect(read("x.json")).toContain("<<<<<<<");
});

test("past the deadline a verify command is unknown, not passed, and the undo works", async () => {
    put("a.txt", "one\n");
    const backupDir = path.join(dir, "undo");
    const report = await refusedReport([{ file: "a.txt", ops: [{ find: "one", replace: "two" }] }], {
        verifyCommand: "sleep 20",
        deadline: Date.now() + 300,
        backupDir,
    });

    expect(report.verify?.status).toBe("unknown");
    expect(read("a.txt")).toBe("two\n");
    rollback({ backupDir });
    expect(read("a.txt")).toBe("one\n");
});
describe("check: full with a deadline", () => {
    const EDIT: FileEdit[] = [{ file: "a.ts", ops: [{ find: "a = 1", replace: "a = 2" }] }];

    test("past it the run still answers: written, undoable, and both checks unknown instead of passed", async () => {
        put("tsconfig.json", "{}");
        // A linked test that starts all the same fails the run.
        put("package.json", '{"scripts":{"test":"exit 1"}}');
        put("a.ts", "export const a = 1;\n");
        put("a.test.ts", 'import { a } from "./a";\n\nconsole.log(a);\n');
        const report = await sweep(EDIT, {
            check: "full",
            deadline: Date.now() - 1,
            backupDir: path.join(dir, "undo"),
        });

        expect(read("a.ts")).toBe("export const a = 2;\n");
        expect(report.ok).toBe(true);
        expect(report.written).toHaveLength(1);
        expect(report.backupDir).toBeDefined();
        expect(report.warnings?.join("\n")).toMatch(/types not checked: .*timed out/);
        expect(report.warnings?.join("\n")).toMatch(/linked tests not checked: .*timed out/);
    });
});
