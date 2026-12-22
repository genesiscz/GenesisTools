import { describe, expect, test } from "bun:test";
import { applyOps } from "./edit-one-file";
import type { Op } from "./types";

const FILE = ["function a() {", "    return total;", "}", "", "function b() {", "    return 1;", "}", ""].join("\n");

describe("an op whose text an op above it wrote a second time", () => {
    test("changes the place the file had, and says so", () => {
        const { content, results } = applyOps(FILE, [
            { find: "    return 1;\n", replace: "    if (late) {\n    return total;\n    }\n\n    return 1;\n" },
            { find: "    return total;\n", replace: "    return sum;\n" },
        ]);

        expect(content).toContain("function a() {\n    return sum;\n}");
        expect(content).toContain("if (late) {\n    return total;\n");
        expect(results[1]).toMatchObject({ status: "OK", found: 1, lines: [2] });
        expect(results[1].note).toContain("took the text the file had at line 2");
    });

    test("holds for the anchor of a line insert, on both sides", () => {
        for (const kind of ["insertLinesAfter", "insertLinesBefore"] as const) {
            const { content, results } = applyOps(FILE, [
                { kind: "insertLinesBefore", anchor: "function a() {", text: "function b() {\n}\n" },
                { kind, anchor: "function b() {", text: "// here" },
            ]);

            expect(results[1]).toMatchObject({ status: "OK", lines: [5] });
            expect(content).toContain(
                kind === "insertLinesAfter"
                    ? "function b() {\n// here\n    return 1;"
                    : "\n// here\nfunction b() {\n    return 1;"
            );
        }
    });

    test("still misses when the file itself has it twice, and lists the lines of the file", () => {
        const { content, results } = applyOps("x\ny\nx\n", [
            { find: "y\n", replace: "x\nx\ny\n" },
            { find: "x", replace: "z" },
        ]);

        expect(content).toBe("x\nx\nx\ny\nx\n");
        expect(results[1].reason).toContain(
            "found 4: 2 in the file at line(s) 1, 3, 2 in text that the ops above it wrote"
        );
    });

    test("a text that only an op above wrote is found as before", () => {
        const { content, results } = applyOps("a\n", [
            { find: "a", replace: "b" },
            { find: "b", replace: "c" },
        ]);

        expect(content).toBe("c\n");
        expect(results[1].note).toBeUndefined();
    });

    test("after a regex the places are not known, so two copies are a miss", () => {
        const { results } = applyOps("a\nq\n", [
            { kind: "regex", find: /q/g, replace: "a" },
            { find: "a", replace: "b" },
        ]);

        expect(results[1].status).toBe("MISS");
    });
});

describe("the line an op names with atLine", () => {
    test("is a line of the file the caller read, whatever the ops above added", () => {
        const { content, results } = applyOps("top\nx\nmid\nx\n", [
            { find: "top\n", replace: "top\none\ntwo\n" },
            { find: "x", replace: "z", atLine: 4 },
        ]);

        expect(content).toBe("top\none\ntwo\nx\nmid\nz\n");
        expect(results[1]).toMatchObject({ status: "OK", lines: [4] });
    });

    test("refuses after an op that changed the text without saying where, and changes nothing more", () => {
        const { content, results } = applyOps("drop\nkeep\nx\nx\n", [
            { kind: "regex", find: /drop\n/g, replace: "" },
            { find: "x", replace: "y", atLine: 3 },
        ]);

        expect(results[1]).toMatchObject({ status: "MISS" });
        expect(results[1].reason).toContain("without saying where");
        expect(content).toBe("keep\nx\nx\n");
    });

    test("names the lines of the file when it misses", () => {
        const { results } = applyOps("top\nx\nmid\nx\n", [
            { find: "top\n", replace: "top\none\n" },
            { find: "x", replace: "z", atLine: 3 },
        ]);

        expect(results[1].reason).toContain("no occurrence starts at line 3; found 2 at line(s) 2, 4");
    });
});

/** A small deterministic generator, so a failure repeats. */
const random = (seed: number): ((below: number) => number) => {
    let state = seed;
    return (below) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
        return (state >>> 8) % below;
    };
};

test("the places of the file stay right over any mix of ops", () => {
    let resolved = 0;
    for (let seed = 1; seed <= 1500; seed += 1) {
        const pick = random(seed);
        const word = (max: number): string => Array.from({ length: 1 + pick(max) }, () => "abc\n"[pick(4)]).join("");
        const original = Array.from({ length: 12 + pick(20) }, () => "abc\n"[pick(4)]).join("");
        // The model: every character with the place it had in the original, or null when an op wrote it.
        let model = [...original].map((char, orig) => ({ char, orig: orig as number | null }));
        const ops: Op[] = [];
        for (let count = 1 + pick(4); count > 0; count -= 1) {
            const text = model.map(({ char }) => char).join("");
            const find = word(2);
            const added = [...word(4)].map((char) => ({ char, orig: null }));
            const replace = added.map(({ char }) => char).join("");
            const at = text.indexOf(find);
            if (at === -1 || find === replace) {
                continue;
            }

            if (pick(3) === 0) {
                ops.push({ kind: "insertAfter", anchor: find, text: replace });
                model.splice(at + find.length, 0, ...added);
            } else if (pick(2) === 0) {
                ops.push({ find, replace, count: "all" });
                const next: typeof model = [];
                for (let index = 0; index < text.length; ) {
                    const hit = text.startsWith(find, index);
                    next.push(...(hit ? added : [model[index]]));
                    index += hit ? find.length : 1;
                }
                model = next;
            } else {
                ops.push({ kind: "deleteBlock", from: find, to: find.at(-1) ?? "", occurrence: 1 });
                const end = text.indexOf(find.at(-1) ?? "", at + find.length);
                if (end === -1) {
                    ops.pop();
                    continue;
                }
                model.splice(at, end + 1 - at);
            }
        }

        const text = model.map(({ char }) => char).join("");
        const needle = word(2);
        const found: number[] = [];
        for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
            found.push(at);
        }

        const own = found.filter((at) =>
            [...needle].every((_, k) => {
                const first = model[at].orig;
                return first !== null && model[at + k].orig === first + k;
            })
        );
        const { content, results } = applyOps(original, [...ops, { find: needle, replace: "Z" }]);
        const last = results.at(-1);
        const at = found.length === 1 ? found[0] : ops.length > 0 && own.length === 1 ? own[0] : null;
        const expected = at === null ? text : `${text.slice(0, at)}Z${text.slice(at + needle.length)}`;
        expect({ seed, content, status: last?.status }).toEqual({
            seed,
            content: expected,
            status: at === null ? "MISS" : "OK",
        });
        resolved += found.length > 1 && at !== null ? 1 : 0;
    }

    expect(resolved).toBeGreaterThan(50);
});
