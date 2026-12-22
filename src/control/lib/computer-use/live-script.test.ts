import { describe, expect, test } from "bun:test";
import { readStep, ScriptReader } from "./live-script";

describe("step language", () => {
    test.each([
        ['click "Export"', { op: "click", target: { name: "Export" } }],
        ['click "Edit" #2', { op: "click", target: { name: "Edit", nth: 2 } }],
        ['type "Q4 \\"final\\"" in "Name"', { op: "type", text: 'Q4 "final"', target: { name: "Name" } }],
        ['type "a\\nb" in "Note" #3', { op: "type", text: "a\nb", target: { name: "Note", nth: 3 } }],
        ['key "cmd+f"', { op: "key", key: "cmd+f" }],
        ["scroll down", { op: "scroll", direction: "down" }],
        ['scroll up in "Results"', { op: "scroll", direction: "up", target: { name: "Results" } }],
        ["point 512 300", { op: "point", x: 512, y: 300 }],
        ['expect "Uloženo"', { op: "expect", text: "Uloženo" }],
        ["look", { op: "look" }],
        ["done", { op: "done" }],
        ['answer "Three rows"', { op: "answer", answer: "Three rows" }],
        ['stop "No such page"', { op: "stop", reason: "No such page" }],
        [
            'confirm "Send this to Alice?" click "Send"',
            { op: "confirm", question: "Send this to Alice?", step: { op: "click", target: { name: "Send" } } },
        ],
    ])("reads %s", (line, step) => {
        expect(readStep(line)).toEqual(step as never);
    });

    test.each([
        "click Export",
        'click "Export" now',
        'click "Export", then click "Save"',
        'click "Broken \\q escape"',
        "point 1200 40",
        'press "Export"',
        'confirm "Sure?" done',
        "I will now export the file.",
    ])("does not guess at %s", (line) => {
        expect(readStep(line)).toBeUndefined();
    });

    test("a step comes out as soon as its line is complete, and not before", () => {
        const reader = new ScriptReader();
        expect(reader.push('```\n1. click "Exp')).toEqual([]);
        expect(reader.push('ort"')).toEqual([]);
        expect(reader.push('\n- expect "Saved"\n\nHello')).toEqual([
            { line: 'click "Export"', step: { op: "click", target: { name: "Export" } } },
            { line: 'expect "Saved"', step: { op: "expect", text: "Saved" } },
        ]);
        expect(reader.push(" there\ndone")).toEqual([{ line: "Hello there" }]);
        expect(reader.end()).toEqual([{ line: "done", step: { op: "done" } }]);
        expect(reader.end()).toEqual([]);
    });

    test("a line without an end is reported and not kept forever", () => {
        const reader = new ScriptReader();
        const [line] = reader.push("x".repeat(7000));
        expect(line.step).toBeUndefined();
        expect(line.line.length).toBeLessThan(100);
        expect(reader.push("done\n")).toEqual([{ line: "done", step: { op: "done" } }]);
    });
});
