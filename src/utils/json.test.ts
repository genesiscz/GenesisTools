import { describe, expect, it } from "bun:test";
import { sha256Json } from "./hash";
import { isJsonParseError, parseConcatenatedJson, parseJSON, SafeJSON } from "./json";
import { jsonItems, jsonMembers, jsonStringPrefix, jsonValueEnd, withJsonNulls } from "./json-spans";

describe("SafeJSON", () => {
    it("retains persisted JSON hash bytes for recorder and timing-cache keys", () => {
        expect(sha256Json({ kind: "fixture", n: 1 })).toBe(
            "84ade938e4b306d06ec07c4d7f7d90a54684e399b28de07914b1490e1b50d065"
        );
        expect(sha256Json("žluťoučký")).toBe("b14e48b3e12a9e2c7ebbd08388ee873a316710e187b12e7176b519ac86648e05");
        expect(sha256Json([1, 2])).toBe("49a64717d5d4cb19952e6eac2946415cf6879adacf9908e7d872332d32c6e684");
    });

    it("parses standard JSON", () => {
        expect(SafeJSON.parse('{"a":1}') as Record<string, number>).toEqual({ a: 1 });
    });

    it('parses plain JSON natively: plain arrays, unboxed primitives, and "__proto__" kept as a key', () => {
        const parsed = SafeJSON.parse('{"list":[1,2],"__proto__":{"polluted":true}}');

        expect(Object.getPrototypeOf(parsed.list)).toBe(Array.prototype);
        expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
        expect(parsed.polluted).toBeUndefined();
        expect(SafeJSON.parse("123")).toBe(123);
    });

    it("throws for text that is neither JSON nor JSON with comments", () => {
        expect(() => SafeJSON.parse("{ not json")).toThrow();
    });

    it("a text at fault is told apart from a failed read and from a defect, for each way that a file is cut", () => {
        const errorOf = (run: () => unknown) => {
            try {
                return run();
            } catch (error) {
                return error;
            }
        };

        for (const text of ["", "[1,", '{"a": tru', '{"a":"x', "\u0000\u0000", "{ not json", '{"a":1}}']) {
            expect(isJsonParseError(errorOf(() => SafeJSON.parse(text)))).toBe(true);
        }

        expect(isJsonParseError(Object.assign(new Error("EMFILE"), { code: "EMFILE" }))).toBe(false);
        expect(isJsonParseError(new TypeError("undefined is not a function"))).toBe(false);
    });

    it("parses // comments, /* */ comments, trailing commas", () => {
        expect(SafeJSON.parse('{ /* comment */ "a": 1, }') as Record<string, number>).toEqual({ a: 1 });
        expect(SafeJSON.parse('{ "a": 1, // trailing\n }') as Record<string, number>).toEqual({ a: 1 });
    });

    it("stringify produces standard JSON (quoted keys)", () => {
        expect(SafeJSON.stringify({ a: 1 })).toBe('{"a":1}');
    });

    it("preserves comments through stringify", () => {
        const input = '{\n  // greeting\n  "name": "world"\n}';
        const obj = SafeJSON.parse(input);
        (obj as Record<string, string>).name = "updated";
        const output = SafeJSON.stringify(obj, null, 2);
        expect(output).toContain("// greeting");
        expect(output).toContain('"updated"');
    });

    it("supports replacer in stringify", () => {
        expect(SafeJSON.stringify({ a: 1 }, ["a"])).toBe('{"a":1}');
    });

    it("uses native JSON.parse with { jsonl: true }", () => {
        const result = SafeJSON.parse('{"a":1}', { jsonl: true });
        expect(result).toEqual({ a: 1 });
    });

    it("rejects comments with { jsonl: true }", () => {
        expect(() => SafeJSON.parse('{ /* comment */ "a": 1 }', { jsonl: true })).toThrow();
    });

    it("strict mode uses native JSON.parse (same as jsonl)", () => {
        expect(SafeJSON.parse('{"a":1}', { strict: true })).toEqual({ a: 1 });
        expect(() => SafeJSON.parse("{ /* comment */ }", { strict: true })).toThrow();
    });

    it("uses native JSON.stringify with { jsonl: true }", () => {
        const result = SafeJSON.stringify({ a: 1 }, { jsonl: true });
        expect(result).toBe('{"a":1}');
    });

    it("uses native JSON.stringify with { strict: true }", () => {
        const result = SafeJSON.stringify({ a: 1 }, { strict: true });
        expect(result).toBe('{"a":1}');
    });

    it("supports reviver with { jsonl: false }", () => {
        const result = SafeJSON.parse('{"a":"1"}', {
            jsonl: false,
            reviver: (_key, value) => (typeof value === "string" ? Number.parseInt(value, 10) : value),
        });
        expect(result).toEqual({ a: 1 });
    });

    it("a reviver that throws runs once and its error reaches the caller", () => {
        let calls = 0;
        const reviver = (key: string | number, value: unknown) => {
            calls++;

            if (key === "a") {
                throw new Error("reviver refused a");
            }

            return value;
        };

        expect(() => SafeJSON.parse('{"a":1}', reviver)).toThrow("reviver refused a");
        expect(calls).toBe(1);
    });
});

describe("parseJSON", () => {
    it("parses valid JSON", () => {
        expect(parseJSON<Record<string, number>>('{"a":1}')).toEqual({ a: 1 });
        expect(Number(parseJSON<number>("123"))).toBe(123);
        expect(String(parseJSON<string>('"hello"'))).toBe("hello");
    });

    it("parses JSONC (comments, trailing commas)", () => {
        expect(parseJSON<Record<string, number>>('{ /* c */ "a": 1 }')).toEqual({ a: 1 });
    });

    it("returns null for invalid JSON", () => {
        expect(parseJSON("not json")).toBeNull();
        expect(parseJSON("{invalid}")).toBeNull();
    });

    it("returns fallback for invalid JSON when provided", () => {
        expect(parseJSON("not json", { default: true })).toEqual({ default: true });
    });

    it("returns parsed value even when fallback is provided", () => {
        const result = parseJSON<Record<string, number>>('{"a":1}', { b: 2 });
        expect(result).toEqual({ a: 1 });
    });
});

describe("SafeJSON.stringify — control character escaping (BUG 2 regression guard)", () => {
    it("escapes every C0 control char so output is strict-JSON-parseable", () => {
        let body = "";

        for (let i = 0; i <= 0x1f; i++) {
            body += `chunk${i}${String.fromCharCode(i)}`;
        }

        const value = { rowid: 769643, body, bodyHtml: body, bodyMarkdown: body, bodyRaw: body };
        const out = SafeJSON.stringify(value, null, 2);

        expect(() => SafeJSON.parse(out, { strict: true })).not.toThrow();

        for (let i = 0; i <= 0x1f; i++) {
            if (i === 0x09 || i === 0x0a || i === 0x0d) {
                continue;
            }

            expect(out.includes(String.fromCharCode(i))).toBe(false);
        }
    });
});

describe("parseConcatenatedJson", () => {
    it("reads nested documents and permits only JSON whitespace between pages", () => {
        const page = [{ message: 'brackets [] {} and escaped quote " and backslash \\', nested: { values: [1] } }];
        expect(parseConcatenatedJson(` \t${SafeJSON.stringify(page)}\r\n{} []\n`)).toEqual([page, {}, []]);
        expect(parseConcatenatedJson("[]{}[]")).toEqual([[], {}, []]);
    });

    it("preserves single JSON values", () => {
        for (const value of [null, true, false, 42, "hello", [], {}]) {
            expect(parseConcatenatedJson(SafeJSON.stringify(value))).toEqual([value]);
        }
    });

    it.each([
        "garbage[]",
        "[]garbage",
        "[]BROKEN[]",
        '[]"unterminated',
        '"unterminated[]',
        '[]"valid string"',
        "true[]",
        "[]false",
        "[]/* comment */[]",
        "[]\u00a0[]",
        "[]\u000b[]",
        "[]]",
        "[][",
        "[{]}",
        '[{"a":1,}]',
        "",
        " \t\r\n",
    ])("rejects malformed input %j", (input) => {
        expect(() => parseConcatenatedJson(input)).toThrow();
    });
});

describe("json spans", () => {
    it("a string prefix never splits a character or an escape, so it always parses", () => {
        const text = `ab\\"c\u00e9\n${"é".repeat(20)}${"😀".repeat(10)}`;
        const bytes = Buffer.from(SafeJSON.stringify(text));
        const whole = jsonStringPrefix({ bytes, span: { start: 0, end: bytes.length }, maxBytes: bytes.length });
        expect(whole?.toString()).toBe(bytes.toString());
        for (let maxBytes = 0; maxBytes < bytes.length - 2; maxBytes += 1) {
            const cut = jsonStringPrefix({ bytes, span: { start: 0, end: bytes.length }, maxBytes });
            const value: unknown = SafeJSON.parse(cut?.toString() ?? "", { strict: true });
            expect(typeof value).toBe("string");
            expect(text.startsWith(String(value).slice(0, -1))).toBe(true);
            expect(String(value).endsWith("…")).toBe(true);
        }
        expect(jsonStringPrefix({ bytes: Buffer.from("[1]"), span: { start: 0, end: 3 }, maxBytes: 1 })).toBeNull();
    });

    it("a cut never keeps one half of a character written as two escapes", () => {
        const bytes = Buffer.from('"ab\\ud83d\\ude00cd"');
        for (let maxBytes = 0; maxBytes < bytes.length - 2; maxBytes += 1) {
            const cut = jsonStringPrefix({ bytes, span: { start: 0, end: bytes.length }, maxBytes });
            const value = String(SafeJSON.parse(cut?.toString() ?? "", { strict: true }));
            const lone = [...value].some((char) => {
                const code = char.codePointAt(0) ?? 0;
                return code >= 0xd800 && code <= 0xdfff;
            });
            expect(lone).toBe(false);
            expect("ab😀cd".startsWith(value.slice(0, -1))).toBe(true);
        }
    });

    const text = `{"a": "q\\"}{[", "b":[1, {"c":"\\\\"}, true], "d" : null}`;
    const bytes = Buffer.from(text);

    it("finds each member's value, skipping brackets and escaped quotes inside strings", () => {
        const found = jsonMembers(bytes, 0);
        expect(found?.end).toBe(bytes.length);
        expect(found?.members.map(({ key, start, end }) => [key, bytes.toString("utf8", start, end)])).toEqual([
            ["a", `"q\\"}{["`],
            ["b", `[1, {"c":"\\\\"}, true]`],
            ["d", "null"],
        ]);
        const b = found?.members[1];
        expect(jsonItems(bytes, b?.start ?? 0)?.map(({ start, end }) => bytes.toString("utf8", start, end))).toEqual([
            "1",
            `{"c":"\\\\"}`,
            "true",
        ]);
    });

    it("replaces spans with null and stays valid JSON", () => {
        const members = jsonMembers(bytes, 0)?.members ?? [];
        const nulled = withJsonNulls(bytes, [members[1], members[0]]);
        expect(SafeJSON.parse(nulled.toString(), { strict: true })).toEqual({ a: null, b: null, d: null });
    });

    it("answers null for a repeated key, an escaped key, an unclosed value or a non-object", () => {
        expect(jsonMembers(Buffer.from(`{"a":1,"a":2}`), 0)).toBeNull();
        expect(jsonMembers(Buffer.from(`{"\\u0061":1}`), 0)).toBeNull();
        expect(jsonMembers(Buffer.from(`{"a":"open}`), 0)).toBeNull();
        expect(jsonMembers(Buffer.from("[1]"), 0)).toBeNull();
        expect(jsonValueEnd(Buffer.from(`"x\\\\"`), 0)).toBe(5);
    });
});
