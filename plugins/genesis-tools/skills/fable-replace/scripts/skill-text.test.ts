import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { output } from "../evals/fixtures";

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

test("the evaluation's judge gives up on a program that does not end in time", () => {
    expect(output(import.meta.dir, ["-e", "Bun.sleepSync(3000); console.log(1)"], 500)).toBeNull();
});
