import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { output, TASKS } from "../evals/fixtures";
import { importsOf, withoutImports } from "../evals/kit";

const SKILL = join(import.meta.dir, "..");
const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const references = readdirSync(join(SKILL, "references"));

test("the text every caller loads stays under 9 KB, and names each reference file it leaves out", () => {
    expect(Buffer.byteLength(text)).toBeLessThan(9_000);
    const named = new Set([...text.matchAll(/references\/([\w-]+\.md)/g)].map((match) => match[1]));
    expect([...named].sort()).toEqual([...references].sort());
});

test("every op kind the skill names is one the JSON door takes", () => {
    const door = readFileSync(join(import.meta.dir, "report-json.ts"), "utf8");
    const kinds = [text, ...references.map((name) => readFileSync(join(SKILL, "references", name), "utf8"))]
        .flatMap((page) => [...page.matchAll(/\bkind: "(\w+)"/g)])
        .map((match) => match[1]);
    expect(kinds.length).toBeGreaterThan(4);
    expect(kinds.filter((kind) => !door.includes(`"${kind}"`))).toEqual([]);
});

test("no reference keeps the harness placeholder, which only SKILL.md gets filled in", () => {
    const left = references.filter((name) =>
        readFileSync(join(SKILL, "references", name), "utf8").includes("CLAUDE_PLUGIN_ROOT")
    );
    expect(left).toEqual([]);
});

test("the judge reads an import in either quote, with or without its semicolon", () => {
    const text = "import './a';\nimport { b } from './b'\nimport { c } from \"./c\";\nconst d = 1;\n";
    expect(withoutImports(text)).toBe("import './a';\nconst d = 1;\n");
    expect(importsOf(text, "./b")).toEqual(["import { b } from './b'"]);
});

test("the judge wants a deleted file gone, and reads a return type without spaces as the same type", () => {
    const task = (id: string) => {
        const found = TASKS.find((one) => one.id === id);
        if (found === undefined) {
            throw new Error(`no task ${id}`);
        }

        return found;
    };
    const root = mkdtempSync(join(tmpdir(), "fr-eval-judge-"));
    const emptied = join(root, "split");
    mkdirSync(join(emptied, "src"), { recursive: true });
    writeFileSync(join(emptied, "src", "util.ts"), "");
    expect(task("split-file").faults(emptied)).toContain("src/util.ts is still there");

    const narrow = join(root, "ambiguous");
    mkdirSync(narrow);
    const ambiguous = task("ambiguous");
    ambiguous.setup(narrow);
    ambiguous.solve(narrow);
    const find = join(narrow, "src", "find.ts");
    writeFileSync(find, readFileSync(find, "utf8").replaceAll("Entry | null", "Entry|null"));
    expect(ambiguous.faults(narrow)).toEqual([]);
    rmSync(root, { recursive: true, force: true });
});

test("the evaluation names every task it does not know and wants whole numbers, before it runs anything", () => {
    const run = join(SKILL, "evals", "run.ts");
    for (const args of [
        ["--task", "signature,nothing-of-this"],
        ["--runs", "Infinity"],
        ["--jobs", "1.5"],
    ]) {
        const child = Bun.spawnSync([process.execPath, run, "--check", ...args], { env: process.env, timeout: 20_000 });
        expect([child.exitCode, child.stderr.toString()]).toEqual([2, expect.stringContaining("Nothing was run.")]);
    }
});

test("the evaluation's judge gives up on a program that does not end in time", () => {
    expect(output(import.meta.dir, ["-e", "Bun.sleepSync(3000); console.log(1)"], 500)).toBeNull();
});
