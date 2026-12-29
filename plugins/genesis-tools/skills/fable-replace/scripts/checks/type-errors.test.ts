import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { persistentFixture } from "../../../../../../src/utils/test/persistent-fixture";
import { FableReplaceError } from "../internal";
import { run as sweep } from "../sweep-many-files";
import { afterWriteChecks } from "./run-checks";
import { checkTypes } from "./type-errors";

// The fake compiler is one script that is made once and never removed (macOS checks every new executable), and each
// folder links to it. What it prints and how it exits comes from the fake.sh beside the tsconfig.
const SHIM = "#!/bin/sh\n. ./fake.sh\n";
let shim = "";

const ENV_KEYS = ["PATH", "FABLE_REPLACE_HOME"];
let saved: Record<string, string | undefined> = {};
let base = "";
let dir = "";
let count = 0;

const put = (rel: string, content: string): string => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
};

const link = (rel: string): void => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.symlinkSync(shim, full);
};

const diagnostic = (file: string, line: number, text: string): string => `${file}(${line},1): error TS2322: ${text}`;

/** A fake.sh that lists `files` the way --listFiles does, prints `lines` and exits with `code`. */
const fake = (folder: string, { files, lines = [], code }: { files: string[]; lines?: string[]; code?: number }) => {
    const printed = [...lines, ...files.map((file) => `$PWD/${file}`)].map((line) => `echo "${line}"`);
    put(path.join(folder, "fake.sh"), `${printed.join("\n")}\nexit ${code ?? (lines.length > 0 ? 2 : 0)}\n`);
};

const project = (): string => {
    link("node_modules/.bin/tsc");
    put("tsconfig.json", "{}");
    return put("a.ts", "export const a = 1;\n");
};

beforeAll(() => {
    // The test temp root is removed after a run, and an executed file must never be: the fixture lives beside it.
    shim = persistentFixture("compiler", `fable-replace-compiler\n${SHIM}`, (file) => {
        fs.writeFileSync(file, SHIM, { mode: 0o755 });
    });
    base = fs.mkdtempSync(path.join(os.tmpdir(), "fr types é-"));
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
});

beforeEach(() => {
    count += 1;
    dir = path.join(base, `case ${count}`);
    fs.mkdirSync(dir, { recursive: true });
    process.env.FABLE_REPLACE_HOME = path.join(dir, "home");
    process.env.PATH = "/usr/bin:/bin";
});

afterAll(() => {
    for (const key of ENV_KEYS) {
        const value = saved[key];
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    fs.rmSync(base, { recursive: true, force: true });
});

const run = (written: string[], timeoutMs?: number) => checkTypes({ cwd: dir, written, timeoutMs });

describe("checkTypes: what runs", () => {
    test("no TypeScript file: nothing runs and nothing is unknown", async () => {
        project();
        const result = await run([put("notes.md", "x"), put("data.json", "{}")]);

        expect(result).toEqual({ ran: [], added: [], known: 0 });
    });

    test("no tsconfig is unknown, and a tsconfig above the git root is not used", async () => {
        put("tsconfig.json", "{}");
        fs.mkdirSync(path.join(dir, "repo", ".git"), { recursive: true });
        const file = put("repo/a.ts", "export const a = 1;\n");
        const result = await run([file]);

        expect(result.unknown).toContain("no tsconfig.json");
        expect(result.ran).toEqual([]);
    });

    test("no compiler is unknown", async () => {
        put("tsconfig.json", "{}");
        const result = await run([put("a.ts", "")]);

        expect(result.unknown).toContain("no TypeScript compiler");
    });

    test("tsc-rs on PATH wins over tsgo, and tsgo wins over tsc", async () => {
        const file = project();
        fake("", { files: ["a.ts"] });
        expect((await run([file])).ran[0]).toContain(path.join("node_modules", ".bin", "tsc "));

        link("node_modules/.bin/tsgo");
        expect((await run([file])).ran[0]).toContain(path.join(".bin", "tsgo "));

        link("bin/tsc-rs");
        process.env.PATH = `${path.join(dir, "bin")}:/usr/bin:/bin`;
        expect((await run([file])).ran[0]).toContain("tsc-rs --noEmit --pretty false");
        // Three process starts: more than the default 5 s on a loaded Mac.
    }, 30_000);
});

describe("checkTypes: added is the difference to the last recorded check", () => {
    const old = [diagnostic("a.ts", 1, "one"), diagnostic("a.ts", 2, "two"), diagnostic("a.ts", 3, "three")];

    test("without a record every error is added and ran says so; with one only the new error is added", async () => {
        const file = project();
        fake("", { files: ["a.ts"], lines: old });
        const first = await run([file]);

        expect(first.unknown).toBeUndefined();
        expect(first.added.map((problem) => problem.text)).toEqual(["one", "two", "three"]);
        expect(first.known).toBe(0);
        expect(first.ran[0]).toContain("no earlier check to compare with");

        // The old errors moved down, and one is new.
        fake("", {
            files: ["a.ts"],
            lines: [
                diagnostic("a.ts", 11, "one"),
                diagnostic("a.ts", 12, "two"),
                diagnostic("a.ts", 13, "three"),
                diagnostic("a.ts", 20, "four"),
                "  Type 'string' is not assignable.",
            ],
        });
        const second = await run([file]);

        expect(second.known).toBe(3);
        expect(second.added).toEqual([
            { file: "a.ts", line: 20, code: "TS2322", text: "four\nType 'string' is not assignable." },
        ]);
    });

    test("a second copy of an old error is one new error", async () => {
        const file = project();
        fake("", { files: ["a.ts"], lines: [diagnostic("a.ts", 1, "one")] });
        await run([file]);
        fake("", { files: ["a.ts"], lines: [diagnostic("a.ts", 1, "one"), diagnostic("a.ts", 2, "one")] });

        expect((await run([file])).added).toHaveLength(1);
    });

    test("a clean check is a record too", async () => {
        const file = project();
        fake("", { files: ["a.ts"] });
        await run([file]);
        fake("", { files: ["a.ts"], lines: [diagnostic("a.ts", 1, "one")] });
        const result = await run([file]);

        expect(result.added).toHaveLength(1);
        expect(result.ran[0]).not.toContain("no earlier check");
    });
});

describe("checkTypes: no verdict is unknown, never clean", () => {
    const unreadable: [string, string, string][] = [
        ["a non-zero exit without a parsed error", "echo boom\nexit 1\n", "boom"],
        ["a crash code with parsed errors", `echo "${diagnostic("a.ts", 1, "x")}"\nexit 134\n`, "134"],
        ["a signal", "kill -9 $$\n", "SIGKILL"],
        ["only an error of the configuration", 'echo "error TS18003: No inputs were found."\nexit 2\n', "TS18003"],
        ["a written file that the tsconfig does not include", 'echo "$PWD/other.ts"\nexit 0\n', "not part of"],
    ];

    for (const [name, script, reason] of unreadable) {
        test(name, async () => {
            const file = project();
            put("fake.sh", script);
            const result = await run([file]);

            expect(result.unknown).toContain(reason);
            expect(fs.existsSync(path.join(dir, "home", ".genesis-tools", "fable-replace", "types"))).toBe(false);
        });
    }

    test("a timeout is unknown and ends the whole process group", async () => {
        const file = project();
        put("fake.sh", "sleep 60 &\necho $! > child.pid\nwait\n");
        const result = await run([file], 1500);

        expect(result.unknown).toContain("timed out");
        const pid = Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8"));
        await Bun.sleep(200);
        expect(isProcessAlive(pid)).toBe(false);
    });

    test("a compiler that leaves a child running still answers", async () => {
        const file = project();
        put("fake.sh", 'sleep 60 &\necho $! > child.pid\necho "$PWD/a.ts"\nexit 0\n');
        const result = await run([file], 30_000);

        expect(result.unknown).toBeUndefined();
        await Bun.sleep(200);
        expect(() => process.kill(Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8")), 0)).toThrow();
    });

    test("one tsconfig without a verdict does not hide the errors of the next", async () => {
        link("node_modules/.bin/tsc");
        put("one/tsconfig.json", "{}");
        put("two/tsconfig.json", "{}");
        put("one/fake.sh", "exit 1\n");
        fake("two", { files: ["b.ts"], lines: [diagnostic("b.ts", 1, "bad")] });
        const result = await run([put("one/a.ts", ""), put("two/b.ts", "")]);

        expect(result.unknown).toContain("one");
        expect(result.added.map((problem) => problem.file)).toEqual([path.join("two", "b.ts")]);
        expect(result.ran).toHaveLength(2);
    });

    test("a deleted file does not count as one that the tsconfig leaves out", async () => {
        project();
        fake("", { files: ["a.ts"] });
        const result = await run([path.join(dir, "gone.ts")]);

        expect(result.unknown).toBeUndefined();
    });

    test("an unreadable record is said, and every error is added", async () => {
        const file = project();
        fake("", { files: ["a.ts"], lines: [diagnostic("a.ts", 1, "one")] });
        await run([file]);
        const folder = path.join(dir, "home", ".genesis-tools", "fable-replace", "types");
        for (const name of fs.readdirSync(folder)) {
            fs.writeFileSync(path.join(folder, name), "not json");
        }

        const result = await run([file]);

        expect(result.added).toHaveLength(1);
        expect(result.ran[0]).toContain("could not be read");
    });
});

const realCompiler = Bun.which("tsc-rs");

describe.skipIf(realCompiler === null)("checkTypes with the real compiler", () => {
    test("three old errors and one new one name only the new one (CRLF, BOM, spaces in the path)", async () => {
        process.env.PATH = saved.PATH;
        put("tsconfig.json", '{ "compilerOptions": { "strict": true, "noEmit": true }, "include": ["src é/*.ts"] }');
        const olds = ["one", "two", "three"].map((name) => `export const ${name}: number = "x";`);
        const file = put("src é/a b.ts", `\ufeff${olds.join("\r\n")}`);
        const first = await run([file]);

        expect(first.unknown).toBeUndefined();
        expect(first.added).toHaveLength(3);

        put("src é/a b.ts", `\ufeff// moved\r\n${olds.join("\r\n")}\r\nexport const four: string = 4;`);
        const second = await run([file]);

        expect(second.unknown).toBeUndefined();
        expect(second.known).toBe(3);
        expect(second.added).toEqual([
            {
                file: path.join("src é", "a b.ts"),
                line: 5,
                code: "TS2322",
                text: "Type 'number' is not assignable to type 'string'.",
            },
        ]);
    }, 120_000);
});

test("a project with no record does not hide the new error of one that has a record", async () => {
    link("node_modules/.bin/tsc");
    put("a/tsconfig.json", "{}");
    put("b/tsconfig.json", "{}");
    const api = put("a/api.ts", "export const a = 1;\n");
    const other = put("b/b.ts", "export const b = 1;\n");
    fake("a", { files: ["api.ts", "consumer.ts"] });
    await afterWriteChecks({ cwd: dir, written: [api] });

    fake("a", { files: ["api.ts", "consumer.ts"], lines: [diagnostic("consumer.ts", 2, "broken by the edit")] });
    fake("b", { files: ["b.ts", "old.ts"], lines: [diagnostic("old.ts", 1, "old")] });
    const checks = await afterWriteChecks({ cwd: dir, written: [api, other] });

    expect(checks.typeErrors.map(({ file, text }) => [file, text])).toEqual([
        [path.join("a", "consumer.ts"), "broken by the edit"],
    ]);
}, 60_000);

describe("check: full, through a whole run", () => {
    const edit = (find: string, replace: string) =>
        sweep({ edits: [{ file: "a.ts", ops: [{ kind: "replace", find, replace }] }], cwd: dir, check: "full" });

    test("an old error in another file passes; a new one ends the run with 3, keeps the files and names it", async () => {
        project();
        const old = diagnostic("b.ts", 4, "old");
        fake("", { files: ["a.ts", "b.ts"], lines: [old] });
        const first = await edit("a = 1", "a = 2");

        expect(first.ok).toBe(true);
        expect(first.checks?.typeErrors).toEqual([]);

        fake("", { files: ["a.ts", "b.ts"], lines: [old, diagnostic("b.ts", 9, "new")] });
        const err: unknown = await edit("a = 2", "a = 3").catch((thrown: unknown) => thrown);

        if (!(err instanceof FableReplaceError)) {
            throw new Error(`the run did not fail as expected: ${String(err)}`);
        }

        const { code, report } = err;
        expect(code).toBe(3);
        expect(report?.written).toEqual(["a.ts"]);
        expect(report?.checks?.typeErrors.map(({ file, line, text }) => [file, line, text])).toEqual([
            ["b.ts", 9, "new"],
        ]);
        expect(fs.readFileSync(path.join(dir, "a.ts"), "utf8")).toBe("export const a = 3;\n");
    });
});
