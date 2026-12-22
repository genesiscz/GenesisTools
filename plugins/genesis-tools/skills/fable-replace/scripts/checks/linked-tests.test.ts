import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runLinkedTests } from "./linked-tests";

let base = "";
let dir = "";
let count = 0;
let savedPath: string | undefined;

const put = (rel: string, content: string): string => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
};

const manifest = (folder: string, script?: string, extra: Record<string, unknown> = {}): void => {
    const scripts = script === undefined ? {} : { test: script };
    put(path.join(folder, "package.json"), JSON.stringify({ name: "demo", scripts, ...extra }));
    put(path.join(folder, "bun.lock"), "{}");
};

const passing = (spec: string): string =>
    `import { expect, test } from "bun:test";\nimport { a } from "${spec}";\ntest("reads a", () => expect(a).toBe(1));\n`;

/** A test script that prints `output` and exits with `code`, so any runner's output can be played back. */
const playback = (output: string[], code: number): void => {
    manifest("", "sh out.sh");
    put("out.sh", `cat out.txt\nexit ${code}\n`);
    put("out.txt", `${output.join("\n")}\n`);
    put("a.test.ts", 'import { a } from "./a";\n');
};

beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "fr linked é-"));
    savedPath = process.env.PATH;
});

beforeEach(() => {
    count += 1;
    dir = path.join(base, `case ${count}`);
    fs.mkdirSync(dir, { recursive: true });
    process.env.PATH = savedPath;
});

afterAll(() => {
    process.env.PATH = savedPath;
    fs.rmSync(base, { recursive: true, force: true });
});

const run = (written: string[], timeoutMs?: number) => runLinkedTests({ cwd: dir, written, timeoutMs });

describe("runLinkedTests: which tests", () => {
    test("importers by relative path, alias, dynamic import and name, plus the written test itself", async () => {
        manifest("", "bun test");
        put("tsconfig.json", '{ "compilerOptions": { "paths": { "@demo/*": ["./src/*"] } } }');
        const source = put("src/my mod é.ts", "export const a = 1;\n");
        put("tests/relative.test.ts", passing("../src/my mod é"));
        put("tests/alias.test.ts", passing("@demo/my mod é"));
        put(
            "tests/dynamic.test.ts",
            'import { expect, test } from "bun:test";\ntest("d", async () => expect((await import("../src/my mod é")).a).toBe(1));\n'
        );
        put("src/my mod é.spec.ts", passing("./my mod é"));
        put("tests/other.test.ts", passing("../src/unrelated"));
        put("src/unrelated.ts", "export const a = 2;\n");
        put("tests/commented.test.ts", '// import { a } from "../src/my mod é";\n');
        const written = put(
            "tests/fresh.test.ts",
            `\ufeff${passing("../src/unrelated").replace("toBe(1)", "toBe(2)")}`
        );
        const result = await run([source, written]);

        expect(result.files.sort()).toEqual(
            [
                "src/my mod é.spec.ts",
                "tests/alias.test.ts",
                "tests/dynamic.test.ts",
                "tests/fresh.test.ts",
                "tests/relative.test.ts",
            ].map((file) => path.normalize(file))
        );
        expect(result.unknown).toBeUndefined();
        expect(result.failed).toEqual([]);
        expect(result.passed).toBe(5);
        expect(result.ran).toContain("bun run test");
    });

    test("a red test comes back with its name and its expected and received lines", async () => {
        manifest("", "bun test");
        const source = put("a.ts", "export const a = 2;\r\n");
        put("a.test.ts", passing("./a"));
        const result = await run([source]);

        expect(result.failed).toHaveLength(1);
        expect(result.failed[0]?.name).toBe("reads a");
        expect(result.failed[0]?.detail).toContain("Expected: 1");
        expect(result.failed[0]?.detail).toContain("Received: 2");
        expect(result.passed).toBe(0);
        expect(result.unknown).toBeUndefined();
    });

    test("a deleted file runs its importers, which fail", async () => {
        manifest("", "bun test");
        put("a.test.ts", passing("./gone"));
        const result = await run([path.join(dir, "gone.ts")]);

        expect(result.files).toEqual(["a.test.ts"]);
        expect(result.failed.length).toBeGreaterThan(0);
    });

    test("an import of another file with the same name is not a link", async () => {
        manifest("", "bun test");
        put("one/a.ts", "export const a = 1;\n");
        put("two/a.test.ts", passing("./a"));
        put("two/a.ts", "export const a = 1;\n");
        const result = await run([path.join(dir, "one/a.ts")]);

        expect(result.files).toEqual([]);
        expect(result.unknown).toContain("no linked test file");
        expect(result.ran).toBeUndefined();
    });

    test("more than 20 linked files: unknown with the count, nothing runs", async () => {
        manifest("", "bun test");
        const source = put("a.ts", "export const a = 1;\n");
        for (let i = 0; i < 21; i += 1) {
            put(`t${i}.test.ts`, passing("./a"));
        }

        const result = await run([source]);

        expect(result.unknown).toContain("21");
        expect(result.ran).toBeUndefined();
        expect(result.passed).toBeUndefined();
    });
});

describe("runLinkedTests: no verdict is unknown", () => {
    const unknown = async (reason: string, timeoutMs?: number): Promise<void> => {
        const result = await run([put("a.ts", "export const a = 1;\n")], timeoutMs);

        expect(result.unknown).toContain(reason);
        expect(result.passed).toBeUndefined();
        expect(result.failed).toEqual([]);
    };

    test("no package.json", async () => {
        put("a.test.ts", passing("./a"));
        await unknown("no package.json");
    });

    test("no test script", async () => {
        manifest("");
        put("a.test.ts", passing("./a"));
        await unknown("no test script");
    });

    test("no package manager to be found", async () => {
        put("package.json", JSON.stringify({ scripts: { test: "bun test" } }));
        put("a.test.ts", passing("./a"));
        await unknown("no lockfile");
    });

    test("the package manager is not installed", async () => {
        manifest("", "bun test", { packageManager: "pnpm@9.0.0" });
        put("a.test.ts", passing("./a"));
        process.env.PATH = path.join(dir, "empty");
        await unknown("pnpm is not on PATH");
    });

    test("the script names a program that does not exist", async () => {
        manifest("", "no-such-runner-here");
        put("a.test.ts", passing("./a"));
        await unknown("127");
    });

    test("a timeout is never passed", async () => {
        manifest("", "bun test");
        put("a.test.ts", 'import { test } from "bun:test";\ntest("waits", () => Bun.sleep(30_000), 60_000);\n');
        await unknown("timed out", 1500);
    });

    test("a green run that says no test ran", async () => {
        playback(["No tests found, exiting with code 0"], 0);
        await unknown("no test ran");
    });

    test("a script that ends well and prints no test summary", async () => {
        playback(["done"], 0);
        await unknown("no test summary");
    });

    test("a green run that skipped every test", async () => {
        playback([" 0 pass", " 3 skip", " 0 fail", "Ran 3 tests across 1 file. [2.00ms]"], 0);
        await unknown("no test ran");
    });

    test("a green run that ran fewer files than it was given", async () => {
        playback([" 1 pass", " 0 fail", "Ran 1 test across 1 file. [2.00ms]"], 0);
        put("b.test.ts", 'import { a } from "./a";\n');
        await unknown("only 1 of 2");
    });
});

describe("runLinkedTests: the output of a runner", () => {
    const linked = () => run([put("a.ts", "export const a = 1;\n")]);

    test("the summary of a run that a test started does not count, only the last one", async () => {
        playback(
            [
                "(fail) inner > breaks on purpose",
                " 0 pass",
                " 1 fail",
                "Ran 1 test across 1 file. [1.00ms]",
                " 2 pass",
                " 0 fail",
                "Ran 2 tests across 1 file. [2.00ms]",
            ],
            0
        );
        const result = await linked();

        expect(result.failed).toEqual([]);
        expect(result.unknown).toBeUndefined();
        expect(result.passed).toBe(2);
    });

    test("Vitest", async () => {
        playback(
            [
                " ❯ a.test.ts (3 tests | 1 failed)",
                " FAIL  a.test.ts > math > adds",
                "AssertionError: expected 1 to be 2",
                "- Expected",
                "+ Received",
                "- 2",
                "+ 1",
                "⎯⎯⎯⎯⎯⎯⎯",
                " Test Files  1 failed (1)",
                "      Tests  1 failed | 2 passed (3)",
            ],
            1
        );
        const result = await linked();

        expect(result.passed).toBe(2);
        expect(result.failed.map((failure) => failure.name)).toEqual(["a.test.ts > math > adds"]);
        expect(result.failed[0]?.detail).toContain("+ Received");
        expect(result.unknown).toBeUndefined();
    });

    test("Jest", async () => {
        playback(
            [
                "  ● math › adds",
                "",
                "    expect(received).toBe(expected)",
                "",
                "    Expected: 2",
                "    Received: 1",
                "",
                "Test Suites: 1 failed, 1 total",
                "Tests:       1 failed, 2 passed, 3 total",
            ],
            1
        );
        const result = await linked();

        expect(result.passed).toBe(2);
        expect(result.failed.map((failure) => failure.name)).toEqual(["math › adds"]);
        expect(result.failed[0]?.detail).toContain("Received: 1");
    });

    test("an output that cannot be read is no verdict, though the exit code is 0", async () => {
        playback(["all good"], 0);
        const result = await linked();

        expect(result.unknown).toContain("no test summary");
        expect(result.passed).toBeUndefined();
        expect(result.failed).toEqual([]);
    });

    test("and another code is one failure with the last 15 lines", async () => {
        playback(
            Array.from({ length: 30 }, (_, i) => `line ${i}`),
            3
        );
        const result = await linked();

        expect(result.failed).toHaveLength(1);
        expect(result.failed[0]?.name).toContain("exit 3");
        expect(result.failed[0]?.detail.split("\n")).toHaveLength(15);
        expect(result.failed[0]?.detail).toContain("line 29");
    });

    test("a red exit after only passing tests is still a failure", async () => {
        playback([" 2 pass", " 0 fail", "coverage is below the threshold"], 1);
        const result = await linked();

        expect(result.failed).toHaveLength(1);
    });

    test("a script that hides the exit code does not hide a failed test", async () => {
        playback([" 1 pass", " 1 fail", "Ran 2 tests across 1 file. [2.00ms]"], 0);
        const result = await linked();

        expect(result.failed).toHaveLength(1);
    });

    test("two packages: each runs its own script", async () => {
        manifest("one", "bun test");
        manifest("two", "bun test");
        put("one/a.ts", "export const a = 1;\n");
        put("one/a.test.ts", passing("./a"));
        put("two/b.ts", "export const a = 1;\n");
        put("two/b.test.ts", passing("./b"));
        const result = await run([path.join(dir, "one/a.ts"), path.join(dir, "two/b.ts")]);

        expect(result.passed).toBe(2);
        expect(result.unknown).toBeUndefined();
    });
});
