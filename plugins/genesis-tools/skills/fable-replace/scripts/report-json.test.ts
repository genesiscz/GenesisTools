import { describe, expect, test } from "bun:test";
import { shortAnswer } from "./answer";
import { FableReplaceError } from "./internal";
import { editsFromJson, reportToJson } from "./report-json";
import type { FileEdit, RunReport, RunReportJson } from "./types";

// The JSON doors are a contract for code mode, the CLI's --edits and the MCP tool. These tests pin the round trip of
// every RegExp-bearing op, the refusal of a bad or unknown field by its path, and the report shape a caller parses.

/** What a code-mode caller sends: RegExp fields as { source, flags }, then parsed back from text. */
const throughJson = (edits: FileEdit[]): unknown => {
    const text = JSON.stringify(edits, (_key, value: unknown) =>
        value instanceof RegExp ? { source: value.source, flags: value.flags } : value
    );
    return JSON.parse(text);
};

const refusal = (value: unknown): FableReplaceError => {
    try {
        editsFromJson(value);
    } catch (err) {
        if (err instanceof FableReplaceError) {
            return err;
        }

        throw err;
    }

    throw new Error("editsFromJson accepted the value");
};

describe("editsFromJson", () => {
    test("an object-shaped kind is refused by its field path", () => {
        const error = refusal([{ file: "a.ts", ops: [{ kind: { toString: 1 } }] }]);
        expect(error.code).toBe(2);
        expect(error.message).toContain("[0].ops[0].kind");
    });
    test("a literal, a regex, deleteLines and dropComments with matching, and a rewrite round-trip", () => {
        const edits: FileEdit[] = [
            {
                file: "src/alpha.ts",
                ops: [
                    { find: "oldName", replace: "newName", count: "all", label: "rename" },
                    { kind: "regex", find: /foo(\d+)/g, replace: "bar$1", expect: 2 },
                    { kind: "deleteLines", matching: /^\s*debugger;$/m, expect: 1 },
                    { kind: "dropComments", matching: /TODO/i, scope: "line", optional: true },
                ],
                expectAfter: ["newName"],
                absentAfter: ["oldName"],
                absentInChange: ["console.log"],
                diff: "full",
            },
            {
                file: "src/beta.ts",
                ops: [{ kind: "rewrite", content: "export const beta = 2;\n", expectSha256: "a".repeat(64) }],
                renameTo: "src/gamma.ts",
                gitMove: true,
            },
            { file: "src/old.ts", delete: true },
        ];

        const back = editsFromJson(throughJson(edits));

        expect(back).toEqual(edits);
        const regex = back[0].ops?.[1];
        expect(regex?.kind === "regex" ? regex.find.flags : undefined).toBe("g");
        // No key is present with an undefined value, so a later spread cannot erase a set field.
        expect(Object.keys(back[2])).toEqual(["file", "delete"]);
    });

    test("a wrong field type names its path", () => {
        const err = refusal([{ file: 1 }]);
        expect(err.code).toBe(2);
        expect(err.message).toContain("[0].file");
    });

    test("an unknown key names its path", () => {
        const err = refusal([{ file: "a", opz: [] }]);
        expect(err.code).toBe(2);
        expect(err.message).toContain("[0].opz");
        expect(refusal([{ file: "a", absentAfer: ["x"] }]).message).toContain("[0].absentAfer");
    });

    test("a bad op field names the op's path", () => {
        const fine = { file: "a", ops: [{ find: "x", replace: "y" }] };
        const badPattern = refusal([fine, fine, { file: "c", ops: [{ kind: "regex", find: "(", replace: "y" }] }]);
        expect(badPattern.message).toContain("[2].ops[0].find is not a valid regex");
        expect(
            refusal([{ file: "a", ops: [{ kind: "regex", find: { source: "(" }, replace: "" }] }]).message
        ).toContain("[0].ops[0].find is not a valid regex");
        expect(refusal([{ file: "a", ops: [{ kind: "regex", find: { source: "x" }, replace: 1 }] }]).message).toContain(
            "[0].ops[0].replace"
        );
        expect(refusal([{ file: "a", ops: [{ kind: "wipe" }] }]).message).toContain("[0].ops[0].kind");
        expect(refusal([{ file: "a", ops: [{ find: "x", replace: "y", cuont: 2 }] }]).message).toContain(
            "[0].ops[0].cuont"
        );
        expect(refusal("a").message).toContain("array");
    });
});

describe("reportToJson", () => {
    const report: RunReport = {
        ok: false,
        files: [
            {
                file: "/repo/src/alpha.ts",
                action: "edited",
                ops: [{ status: "OK", desc: "rename", found: 3, expected: "all", lines: [1, 4, 9] }],
                postConditionFailures: [],
                changed: true,
                diffStat: { added: 3, removed: 3 },
            },
        ],
        written: ["/repo/src/alpha.ts"],
        writtenPaths: ["/repo/src/alpha.ts"],
        missCount: 0,
        backupDir: "/tmp/backup",
        verify: {
            command: "bun run test",
            status: "fail",
            exitCode: 1,
            signal: null,
            timedOut: false,
            buffered: false,
            ms: 120,
            outputChars: 40,
            shown: ["1 fail"],
        },
    };

    test("a code 2 refusal without a report gives ok false, exit 2 and the error", () => {
        const json = reportToJson({
            error: new FableReplaceError("edits JSON: [0].file is required", 2),
            dryRun: true,
        });
        expect(json).toEqual({
            v: 1,
            ok: false,
            exitCode: 2,
            dryRun: true,
            missCount: 0,
            written: [],
            files: [],
            error: "edits JSON: [0].file is required",
        });
    });

    test("a thrown report keeps its code and maps files, ops and verify", () => {
        const json = reportToJson({ error: new FableReplaceError("verify failed", 3, report), dryRun: false });
        expect(json.ok).toBe(false);
        expect(json.exitCode).toBe(3);
        expect(json.files).toEqual([
            {
                file: "/repo/src/alpha.ts",
                action: "edited",
                diffStat: { added: 3, removed: 3 },
                ops: [{ status: "OK", desc: "rename", found: 3, expected: "all", lines: [1, 4, 9] }],
                postConditionFailures: [],
            },
        ]);
        expect(json.verify).toEqual({
            command: "bun run test",
            status: "fail",
            exitCode: 1,
            timedOut: false,
            shown: ["1 fail"],
        });
        expect(JSON.parse(JSON.stringify(json))).toEqual(json);
    });

    test("an internal NOOP remains a MISS with its reason in the frozen v1 report", () => {
        const refused: RunReport = {
            ...report,
            ok: false,
            missCount: 1,
            written: [],
            files: [
                {
                    ...report.files[0],
                    ops: [
                        {
                            status: "NOOP",
                            desc: "same text",
                            found: 1,
                            expected: 1,
                            lines: [1],
                            reason: "find === replace (no-op edit)",
                        },
                    ],
                },
            ],
        };
        const json = reportToJson({ report: refused, dryRun: true });
        expect(json.v).toBe(1);
        expect(json.files[0].ops[0]).toMatchObject({
            status: "MISS",
            found: 1,
            expected: 1,
            lines: [1],
            reason: "find === replace (no-op edit)",
        });
        expect(json.missCount).toBe(1);
    });

    test("a returned report is exit 0 and carries no error", () => {
        const json = reportToJson({ report: { ...report, ok: true, verify: undefined }, dryRun: false });
        expect(json.ok).toBe(true);
        expect(json.exitCode).toBe(0);
        expect("error" in json).toBe(false);
        expect("verify" in json).toBe(false);
        expect(json.backupDir).toBe("/tmp/backup");
    });
});

describe("the short form of an edit", () => {
    const cases: [string, unknown, unknown][] = [
        ["one literal", { file: "a", find: "x", replace: "y" }, { find: "x", replace: "y" }],
        ["every match", { file: "a", find: "x", replace: "y", all: true }, { find: "x", replace: "y", count: "all" }],
        ["expect is count", { file: "a", find: "x", replace: "y", expect: 3 }, { find: "x", replace: "y", count: 3 }],
        ["one of several", { file: "a", find: "x", replace: "y", at: 12 }, { find: "x", replace: "y", atLine: 12 }],
        [
            "a regex by its shape",
            { file: "a", find: { source: "x+", flags: "gi" }, replace: "y", count: 2 },
            { kind: "regex", find: /x+/gi, replace: "y", expect: 2 },
        ],
        [
            "a regex as text",
            { file: "a", kind: "regex", find: "x+", flags: "g", replace: "y", all: true },
            { kind: "regex", find: /x+/g, replace: "y" },
        ],
        [
            "a regex that says all and how many",
            { file: "a", kind: "regex", find: "x+", flags: "g", replace: "y", all: true, count: 2 },
            { kind: "regex", find: /x+/g, replace: "y", expect: 2 },
        ],
        [
            "whole lines after an anchor",
            { file: "a", insertAfter: "// here", text: "one\n" },
            { kind: "insertLinesAfter", anchor: "// here", text: "one" },
        ],
        [
            "whole lines before an anchor",
            { file: "a", insertBefore: "// here", text: "one\n" },
            { kind: "insertLinesBefore", anchor: "// here", text: "one" },
        ],
        ["the end of a file", { file: "a", append: "last\n" }, { kind: "append", text: "last\n" }],
    ];

    test.each(cases)("%s", (_name, item, op) => {
        const [edit] = editsFromJson(item);
        expect(edit).toEqual({ file: "a", ops: [op] } as FileEdit);
        // The same op inside ops, without its file.
        const { file: _file, ...inner } = item as Record<string, unknown>;
        expect(editsFromJson([{ file: "a", ops: [inner] }])).toEqual([edit]);
    });

    test("the keys of the file stay beside the op", () => {
        expect(editsFromJson({ file: "a", find: "x", replace: "y", renameTo: "b", absentAfter: ["x"] })).toEqual([
            { file: "a", renameTo: "b", absentAfter: ["x"], ops: [{ find: "x", replace: "y" }] },
        ]);
    });

    test("two meanings in one op are refused, never guessed", () => {
        const refused: [unknown, string][] = [
            [{ file: "a", find: "x", replace: "y", insertAfter: "z" }, "[0] mixes insertAfter"],
            [{ file: "a", insertAfter: "x", insertBefore: "z", text: "t" }, "[0] mixes insertBefore"],
            [{ file: "a", append: "x", find: "x", replace: "" }, "[0] mixes append"],
            [{ file: "a", find: "x", replace: "y", count: 2, expect: 3 }, "both count (2) and expect (3)"],
            [{ file: "a", find: "x", replace: "y", ops: [] }, "has ops and also find, replace"],
            [{ file: "a", find: "x", replace: "y", count: 2, at: 4 }, "cannot stand beside count"],
        ];
        for (const [value, message] of refused) {
            expect(refusal(value).message).toContain(message);
        }
    });

    test("a key of another editor is refused with the key that is meant", () => {
        const { message } = refusal({ file: "a", find: "x", replace: "y", op: "z" });
        expect(message).toContain("[0].op");
        expect(message).toContain('did you mean "ops"');
        // One with a single meaning is taken for it, and a second value for the same thing is not.
        for (const wrong of ["old_string", "new", "path"]) {
            expect(refusal({ file: "a", find: "x", replace: "y", [wrong]: "z" }).message).toContain(
                `and ${wrong} ("z"): keep one`
            );
        }
    });
});

describe("shortAnswer", () => {
    const op = { desc: '"const a"', expected: 1, lines: [12], found: 1 };
    const landed: RunReportJson = {
        v: 1,
        ok: true,
        exitCode: 0,
        dryRun: false,
        missCount: 0,
        written: ["src/utils/some/deep/folder/a.ts"],
        backupDir: "/tmp/cc/Project/0b5c/fable-replace/cli-61234-AbCdEf",
        files: [
            {
                file: "src/utils/some/deep/folder/a.ts",
                action: "edited",
                sha256Before: "0".repeat(64),
                diffStat: { added: 6, removed: 2 },
                changedLines: "12,40-44",
                ops: [{ ...op, status: "OK" }],
                postConditionFailures: [],
            },
        ],
    };

    test("one edit that landed is under 300 characters and names the lines and the undo id", () => {
        const answer = shortAnswer(landed);
        expect(answer).toEqual({
            v: 1,
            ok: true,
            wrote: ["src/utils/some/deep/folder/a.ts:12,40-44 +6 -2"],
            undo: "cli-61234-AbCdEf",
        });
        expect(JSON.stringify(answer).length).toBeLessThan(300);
    });

    test("a miss names the file, the op and the reason, and where the saved input is", () => {
        const answer = shortAnswer({
            ...landed,
            ok: false,
            exitCode: 1,
            missCount: 1,
            written: [],
            backupDir: undefined,
            files: [{ ...landed.files[0], ops: [{ ...op, status: "MISS", reason: "needle not found" }] }],
            retry: { file: "/tmp/edits.json", door: "edits", next: "bun cli.ts" },
            error: "fable-replace: 1 MISS(es) — nothing written",
        });
        expect(answer).toEqual({
            v: 1,
            ok: false,
            exitCode: 1,
            missed: ['src/utils/some/deep/folder/a.ts: "const a": needle not found'],
            retry: "/tmp/edits.json",
        });
    });

    test("a check without a verdict reads as unknown, never as clean", () => {
        const tests = { files: [], failed: [], unknown: "timed out" };
        const types = { ran: [], added: [], known: 0, unknown: "no tsconfig.json above a.ts" };
        const answer = shortAnswer({ ...landed, checks: { types, tests, typeErrors: [], failed: false } });
        expect(answer.types).toBe("unknown: no tsconfig.json above a.ts");
        expect(answer.tests).toBe("unknown: timed out");
    });

    test("a long sweep is cut with its count, so no file is missing without a word", () => {
        const names = Array.from({ length: 60 }, (_, index) => `f${index}.ts`);
        const files = names.map((file) => ({ ...landed.files[0], file }));
        const { wrote } = shortAnswer({ ...landed, written: names, files });
        expect(wrote).toHaveLength(41);
        expect(wrote?.at(-1)).toBe("and 20 more");
    });
});
