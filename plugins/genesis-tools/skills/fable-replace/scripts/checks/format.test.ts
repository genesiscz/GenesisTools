import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatFiles } from "./format";
import type { PlannedFile } from "./types";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../../../..");
const BINARY_NAME = process.platform === "win32" ? "biome.exe" : "biome";
const CLI = path.join("@biomejs", `cli-${process.platform}-${process.arch}`);
const REAL_BIOME = path.join(REPO_ROOT, "node_modules", CLI, BINARY_NAME);
const CONFIG = JSON_CONFIG();
const MESSY = "export const  a = 1\n";
const CLEAN = "export const a = 1;\n";

function JSON_CONFIG(): string {
    return `{ "formatter": { "indentStyle": "space", "indentWidth": 4 }, "files": { "includes": ["**", "!**/skip.ts"] } }`;
}

const made: string[] = [];
afterAll(() => {
    for (const dir of made) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

interface ProjectOptions {
    git?: boolean;
    config?: string | null;
    /** A file to link as the binary; null for a project with no binary. */
    binary?: string | null;
    name?: string;
}

const project = ({ git = true, config = CONFIG, binary = REAL_BIOME, name = "p" }: ProjectOptions = {}): string => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fr-format-")));
    made.push(root);
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    if (git) {
        fs.mkdirSync(path.join(dir, ".git"));
    }

    if (config !== null) {
        fs.writeFileSync(path.join(dir, "biome.json"), config);
    }

    if (binary !== null) {
        const bin = path.join(dir, "node_modules", CLI);
        fs.mkdirSync(bin, { recursive: true });
        fs.symlinkSync(binary, path.join(bin, BINARY_NAME));
    }

    return dir;
};

const planned = (dir: string, file: string, before: string | null, after: string): PlannedFile => ({
    file,
    abs: path.join(dir, file),
    before,
    after,
});

const format = async (dir: string, file: string, before: string | null, after: string, timeoutMs?: number) => {
    const result = await formatFiles({ cwd: dir, files: [planned(dir, file, before, after)] }, { timeoutMs });
    return { ...result, content: result.contents.get(path.join(dir, file)) };
};

describe("formatFiles with the real Biome", () => {
    test("formats a file that was clean before", async () => {
        const dir = project();
        const result = await format(dir, "src/a.ts", CLEAN, `${CLEAN}export const  b = 2\n`);
        expect(result.content).toBe(`${CLEAN}export const b = 2;\n`);
        expect(result.changes).toHaveLength(1);
        expect(result.warnings).toEqual([]);
    });

    test("formats a new file, also in a folder that does not exist yet", async () => {
        const result = await format(project(), "new/deep/a.ts", null, MESSY);
        expect(result.content).toBe(CLEAN);
    });

    test("leaves a file that was not clean, with one warning", async () => {
        const result = await format(project(), "a.ts", MESSY, `${MESSY}export const  b = 2\n`);
        expect(result.content).toBeUndefined();
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0].text).toContain("not formatted");
    });

    test("keeps CRLF, BOM and a missing final newline", async () => {
        const before = "\uFEFFexport const a = 1;\r\nexport const b = 2;";
        const after = "\uFEFFexport const a = 1;\r\nexport const  b = 3";
        const result = await format(project(), "a.ts", before, after);
        expect(result.content).toBe("\uFEFFexport const a = 1;\r\nexport const b = 3;");
        expect(result.warnings).toEqual([]);
    });

    test("works with a path that has a space and a non-ASCII name", async () => {
        const dir = project({ name: "my prójekt" });
        expect((await format(dir, "sr c/žluť ünï.ts", null, MESSY)).content).toBe(CLEAN);
    });

    test("works in a folder that is no git repository", async () => {
        expect((await format(project({ git: false }), "a.ts", null, MESSY)).content).toBe(CLEAN);
    });

    test("does nothing for an ignored file, an unhandled type, and an empty file", async () => {
        const dir = project();
        for (const [file, text] of [
            ["skip.ts", MESSY],
            ["a.md", "#  hi"],
            ["a.py", "x=1"],
            ["a.yaml", "a:   1"],
            ["a.ts", ""],
        ]) {
            const result = await format(dir, file, null, text);
            expect([file, result.contents.size, result.warnings]).toEqual([file, 0, []]);
        }
    });

    test("does not format a new file that the git ignore file names", async () => {
        const dir = project({
            git: false,
            config: '{ "vcs": { "enabled": true, "clientKind": "git", "useIgnoreFile": true } }',
        });
        expect(Bun.spawnSync(["git", "init", "-q"], { cwd: dir, env: process.env }).exitCode).toBe(0);
        fs.writeFileSync(path.join(dir, ".gitignore"), "gen/\n");
        expect((await format(dir, "gen/a.ts", null, MESSY)).contents.size).toBe(0);
        expect((await format(dir, "src/a.ts", null, MESSY)).contents.size).toBe(1);
    });

    test("leaves an ignored file that exists, and a new one in an excluded folder", async () => {
        const dir = project({ config: '{ "files": { "includes": ["**", "!**/dist", "!**/skip.ts"] } }' });
        fs.writeFileSync(path.join(dir, "skip.ts"), MESSY);
        expect((await format(dir, "skip.ts", MESSY, `${MESSY}\n`)).contents.size).toBe(0);
        for (const file of ["dist/a.ts", "pkg/dist/deep/a.ts", "sub/skip.ts"]) {
            const result = await format(dir, file, null, MESSY);
            expect([file, result.contents.size, result.warnings]).toEqual([file, 0, []]);
        }
    });

    test("does nothing without a biome.json or without a binary, and says nothing", async () => {
        for (const dir of [project({ config: null }), project({ binary: null })]) {
            const result = await format(dir, "a.ts", null, MESSY);
            expect([result.contents.size, result.warnings]).toEqual([0, []]);
        }
    });

    test("does not take a config above the git root", async () => {
        const outer = project({ git: false });
        const inner = path.join(outer, "inner");
        fs.mkdirSync(path.join(inner, ".git"), { recursive: true });
        expect((await format(inner, "a.ts", null, MESSY)).contents.size).toBe(0);
    });

    test("takes biome.jsonc and the binary above the config", async () => {
        const dir = project({ config: null });
        const pkg = path.join(dir, "pkg");
        fs.mkdirSync(pkg);
        fs.writeFileSync(path.join(pkg, "biome.jsonc"), `// c\n${CONFIG}`);
        expect((await format(pkg, "a.ts", null, MESSY)).content).toBe(CLEAN);
    });

    test("a broken config is a warning, not a silent pass", async () => {
        const result = await format(project({ config: "{ nope" }), "a.ts", null, MESSY);
        expect(result.contents.size).toBe(0);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0].text).toContain("not formatted");
    });

    test("a config that Biome refuses is a warning", async () => {
        const result = await format(project({ config: '{ "nokey": 1 }' }), "a.ts", null, MESSY);
        expect(result.contents.size).toBe(0);
        expect(result.warnings[0].text).toContain("exited with 1");
    });

    test("more than 16 files: no format and one warning that names the command", async () => {
        const dir = project();
        const files = Array.from({ length: 17 }, (_, i) => planned(dir, `f${i}.ts`, null, MESSY));
        const result = await formatFiles({ cwd: dir, files });
        expect(result.contents.size).toBe(0);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0].text).toContain("biome check --write");
        const sixteen = await formatFiles({ cwd: dir, files: files.slice(1) });
        expect(sixteen.contents.size).toBe(16);
    });

    test("past the time limit a file stays as given and is named as unknown", async () => {
        const dir = project();
        const files = [planned(dir, "a.ts", null, MESSY)];
        const result = await formatFiles({ cwd: dir, files, deadline: Date.now() - 1 });
        expect(result.contents.size).toBe(0);
        expect(result.warnings[0].text).toContain("format unknown");
    });

    test("17 files that Biome does not handle are no reason for a warning", async () => {
        const dir = project();
        const files = Array.from({ length: 17 }, (_, i) => planned(dir, `f${i}.md`, null, "x"));
        expect((await formatFiles({ cwd: dir, files })).warnings).toEqual([]);
    });

    test("a file the run did not change is not touched", async () => {
        const result = await format(project(), "a.ts", MESSY, MESSY);
        expect([result.contents.size, result.warnings]).toEqual([0, []]);
    });
});

// The fake binary is /bin/sh, which runs the file `check` of its cwd (the first argument Biome gets). So no
// test makes a new executable, which macOS checks at its first start.
describe.skipIf(process.platform === "win32")("formatFiles with a Biome that misbehaves", () => {
    const fake = (body: string): string => {
        const dir = project({ binary: "/bin/sh" });
        fs.writeFileSync(path.join(dir, "check"), body);
        return dir;
    };
    const run = async (body: string, timeoutMs?: number) => format(fake(body), "a.ts", null, MESSY, timeoutMs);

    test("a failure is one warning", async () => {
        const result = await run("echo 'boom happened' >&2\nexit 1\n");
        expect(result.contents.size).toBe(0);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0].text).toContain("boom happened");
    });

    test("empty output for a non-empty file is a warning and no new content", async () => {
        const result = await run("exit 0\n");
        expect(result.contents.size).toBe(0);
        expect(result.warnings).toHaveLength(1);
    });

    test("a hang ends at the deadline with a warning", async () => {
        const start = Date.now();
        const result = await run("sleep 30\n", 300);
        expect(Date.now() - start).toBeLessThan(10_000);
        expect(result.contents.size).toBe(0);
        expect(result.warnings[0].text).toContain("did not finish");
    });

    test("runs files in parallel, at most 8 at a time", async () => {
        const dir = fake("mkdir run.$$\nls -d run.* | wc -l >> peak\nsleep 0.4\nrmdir run.$$\nexec cat\n");
        const files = Array.from({ length: 16 }, (_, i) => planned(dir, `f${i}.ts`, null, CLEAN));
        await formatFiles({ cwd: dir, files });
        const peak = Math.max(...fs.readFileSync(path.join(dir, "peak"), "utf8").trim().split(/\s+/).map(Number));
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(8);
    });
});
