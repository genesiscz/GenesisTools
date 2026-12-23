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
        ['scroll down until "1034"', { op: "scroll", direction: "down", until: "1034" }],
        [
            'scroll up in "List" #2 until "Invoice"',
            { op: "scroll", direction: "up", target: { name: "List", nth: 2 }, until: "Invoice" },
        ],
        ["point 512 300", { op: "point", x: 512, y: 300 }],
        ['expect "Uloženo"', { op: "expect", text: "Uloženo" }],
        ['double click "Report"', { op: "click", target: { name: "Report" }, how: "double" }],
        ['right click "Report" #2', { op: "click", target: { name: "Report", nth: 2 }, how: "right" }],
        ['cmd click "Report"', { op: "click", target: { name: "Report" }, how: "cmd" }],
        ['menu "File > Export as PDF…"', { op: "menu", path: ["File", "Export as PDF…"] }],
        ['menu "Rename"', { op: "menu", path: ["Rename"] }],
        ['drag "Box" to "Tray" #2', { op: "drag", from: { name: "Box" }, to: { name: "Tray", nth: 2 } }],
        ["drag point 100 200 to point 600 300", { op: "drag", from: { x: 100, y: 200 }, to: { x: 600, y: 300 } }],
        ['drag "Box" to point 6 3', { op: "drag", from: { name: "Box" }, to: { x: 6, y: 3 } }],
        ['when "Failed" click "Retry"', { op: "when", text: "Failed", target: { name: "Retry" } }],
        ['copy "Total"', { op: "copy", target: { name: "Total" } }],
        ['paste in "Amount"', { op: "paste", target: { name: "Amount" } }],
        ['show "Dark mode"', { op: "show", target: { name: "Dark mode" } }],
        ['window "Report"', { op: "window", title: "Report" }],
        ['open "Notes"', { op: "open", app: "Notes" }],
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
        'key "cmd"',
        'key "Shift+Cmd"',
        'menu "File > > Export"',
        'menu ""',
        'when "Failed" type "a" in "b"',
        "drag 100 200 to 600 300",
        'triple click "Report"',
        'confirm "Sure?" done',
        "I will now export the file.",
    ])("does not guess at %s", (line) => {
        expect(readStep(line)).toBeUndefined();
    });

    test("a step comes out as soon as its line is complete, and not before", () => {
        const reader = new ScriptReader();
        expect(reader.push('```\n1. click "Exp')).toEqual([]);
        expect(reader.push('ort"')).toEqual([]);
        expect(reader.push('\n- expect "Saved"\n\nPress "No')).toEqual([
            { line: 'click "Export"', step: { op: "click", target: { name: "Export" } } },
            { line: 'expect "Saved"', step: { op: "expect", text: "Saved" } },
        ]);
        expect(reader.push('w"\ndone')).toEqual([{ line: 'Press "Now"' }]);
        expect(reader.end()).toEqual([{ line: "done", step: { op: "done" } }]);
        expect(reader.end()).toEqual([]);
    });

    test("a remark after a step is skipped, and a reply that is only a remark is not", () => {
        const read = (text: string) => {
            const reader = new ScriptReader();
            return [...reader.push(text), ...reader.end()].map(({ line, step }) => step?.op ?? line);
        };
        expect(read('click "Save"\nImplicit no commentary only steps.\ndone')).toEqual(["click", "done"]);
        expect(read("I cannot do that.")).toEqual(["I cannot do that."]);
        expect(read('click "Save"\ndrag the blue box into the tray')).toEqual([
            "click",
            "drag the blue box into the tray",
        ]);
    });

    test("steps without a line break between them are read when each one is whole", () => {
        const read = (text: string) =>
            new ScriptReader().push(`${text}\n`).map(({ line, step }) => (step ? line : `? ${line}`));
        expect(read('click "Open report"click "Mark as read"')).toEqual([
            'click "Open report"',
            'click "Mark as read"',
        ]);
        expect(read('type "a click \\"b\\"" in "Note" done')).toEqual(['type "a click \\"b\\"" in "Note"', "done"]);
        expect(read("point 10 20point 30 40")).toEqual(["point 10 20", "point 30 40"]);
        expect(read("lookpoint 10 20")).toEqual(["look", "point 10 20"]);
        // The model began its reply again.
        expect(read('click "Open report"click "Open report"')).toEqual(['click "Open report"']);
        expect(read('click "+"\nclick "+"')).toEqual(['click "+"', 'click "+"']);
        for (const broken of ['click "Open"click "Mark', 'click "Open" and click "Mark"', 'click "Open" then done']) {
            expect(read(broken)).toEqual([`? ${broken}`]);
        }
    });

    test("a line over the limit does not run, also when it comes whole in one chunk", () => {
        const long = `type "${"x".repeat(7000)}" in "Note"`;
        for (const lines of [
            new ScriptReader().push(`${long}\n`),
            new ScriptReader().push(`click "Send"\n${long}\n`).slice(1),
        ]) {
            expect(lines).toHaveLength(1);
            expect(lines[0].step).toBeUndefined();
            expect(lines[0].line.length).toBeLessThan(100);
        }
    });

    test("a line without an end is reported and not kept forever", () => {
        const reader = new ScriptReader();
        const [line] = reader.push("x".repeat(7000));
        expect(line.step).toBeUndefined();
        expect(line.line.length).toBeLessThan(100);
        // The rest of that line is dropped, also when it reads as a step.
        expect(reader.push("xx")).toEqual([]);
        expect(reader.push('click "Send"\ndone\n')).toEqual([{ line: "done", step: { op: "done" } }]);
    });
});
