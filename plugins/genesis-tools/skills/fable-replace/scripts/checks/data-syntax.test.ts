import { describe, expect, test } from "bun:test";
import { dataSyntaxError } from "./data-syntax";

const BOM = "\uFEFF";

describe("dataSyntaxError: json", () => {
    test("accepts JSON, with BOM, CRLF and no final newline", () => {
        expect(dataSyntaxError("a.json", '{"a":1}')).toBeNull();
        expect(dataSyntaxError("a.json", `${BOM}{\r\n  "a": 1\r\n}\r\n`)).toBeNull();
        expect(dataSyntaxError("dir with space/žába.json", "[1, 2]")).toBeNull();
    });

    test("names what is broken", () => {
        expect(dataSyntaxError("package.json", '{"a": 1,,}')).toContain("package.json");
        expect(dataSyntaxError("a.json", '{"a":1')).not.toBeNull();
        expect(dataSyntaxError("a.json", "")).not.toBeNull();
    });

    test("strict JSON refuses comments and trailing commas", () => {
        expect(dataSyntaxError("package.json", '{"a": 1,}')).not.toBeNull();
        expect(dataSyntaxError("a.json", '// x\n{"a": 1}')).not.toBeNull();
    });

    test("JSONC files accept comments and trailing commas", () => {
        const jsonc = '// x\n{ /* y */ "a": ["b", ],\n}\n';
        for (const file of ["a.jsonc", "tsconfig.json", "tsconfig.build.json", ".vscode/settings.json", "biome.json"]) {
            expect(dataSyntaxError(file, jsonc)).toBeNull();
        }
    });

    test("a JSONC file that is broken stays broken", () => {
        expect(dataSyntaxError("a.jsonc", '{"a": 1')).not.toBeNull();
        expect(dataSyntaxError("a.jsonc", '{"a": 1} /* never closed')).not.toBeNull();
        expect(dataSyntaxError("a.jsonc", '{"a": "/* not a comment"}')).toBeNull();
    });
});

describe("dataSyntaxError: yaml", () => {
    test("accepts documents, several documents, CRLF, BOM and an empty file", () => {
        expect(dataSyntaxError("a.yaml", "a: 1\n---\nb: 2\n")).toBeNull();
        expect(dataSyntaxError("a.yml", `${BOM}a: 1\r\nb: 2\r\n`)).toBeNull();
        expect(dataSyntaxError("a.yml", "")).toBeNull();
    });

    test("names what is broken", () => {
        expect(dataSyntaxError("a.yaml", "a: [1\n")).toContain("a.yaml");
        expect(dataSyntaxError("a.yml", "a:\n\tb: 1\n")).not.toBeNull();
        expect(dataSyntaxError("a.yml", "key: 'x\n")).not.toBeNull();
    });
});

describe("dataSyntaxError: css", () => {
    test("accepts braces inside strings, comments, url() and escapes", () => {
        const css = [
            "/* } */",
            '.a::before { content: "}{"; }',
            ".b\\{c { color: red; }",
            ".c { background: url(data:text/plain,}{'); }",
            '.d { content: "line \\\r\ncontinued"; }',
            "@media (min-width: 1px) { .e { color: red } }",
        ].join("\r\n");
        expect(dataSyntaxError("a.css", BOM + css)).toBeNull();
        expect(dataSyntaxError("a.css", "")).toBeNull();
    });

    test("names unbalanced braces, strings and comments", () => {
        expect(dataSyntaxError("a.css", ".a { color: red;")).toContain("a.css:1");
        expect(dataSyntaxError("a.css", ".a {}\n}\n")).toContain("a.css:2");
        expect(dataSyntaxError("a.css", '.a { content: "x; }\n')).not.toBeNull();
        expect(dataSyntaxError("a.css", ".a {} /* open")).not.toBeNull();
    });
});

test("a block comment does not glue the values around it into one", () => {
    expect(dataSyntaxError("a.jsonc", '{"n":1/*note*/2}')).not.toBeNull();
    expect(dataSyntaxError("tsconfig.json", '{"n":1/*note*/}')).toBeNull();
});

test("TOML is read: broken is named, valid and empty pass", () => {
    expect(dataSyntaxError("a.toml", "count = [\n")).toContain("a.toml");
    expect(dataSyntaxError("a.toml", 'count = 1\n[t]\nname = "x"\n')).toBeNull();
    expect(dataSyntaxError("a.toml", "")).toBeNull();
});

test("other file types are not judged", () => {
    expect(dataSyntaxError("a.ts", "{{{")).toBeNull();
    expect(dataSyntaxError("a.scss", "{")).toBeNull();
    expect(dataSyntaxError("README.md", "{")).toBeNull();
});
