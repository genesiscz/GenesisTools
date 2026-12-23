import { describe, expect, test } from "bun:test";
import {
    docIdentifiers,
    docLines,
    findReadAloud,
    findSpokenIdentifiers,
    restatesSpokenWords,
    WrittenWords,
} from "./doc-match";
import { keepsHeardWords } from "./terms";

const doc = [
    "# Proposals",
    "",
    "## 3. Hidden sections: `hiddenOnly` in `ShelfData.sections[]`",
    "",
    "**Where:** chapter 2 „EntityData“, `ShelfData.sections[]`; chapter 4, `ShelfListDto.sections[]`.",
    "",
    "````diff",
    "- **Where:** chapter 2 „EntityData“, `ShelfData.sections[]`; chapter 4, `ShelfListDto.sections[]`.",
    " ```",
    " inner block",
    " ```",
    "````",
    "",
    "| GET | `/admin/cms/{type}/{key}/preview` | preview of a document |",
    "",
    "**Today:** the list is flat, so every nested section needs one more request to the server.",
].join("\n");

const entry = (text: string, startSec = 0) => ({ speaker: "Ann", startSec, text });

describe("docLines", () => {
    test("headings and paragraphs without markup; fenced blocks and table rows are left out", () => {
        const lines = docLines("proposals.md", doc);

        expect(lines.map((line) => line.line)).toEqual([3, 5, 16]);
        expect(lines[1]!.text.startsWith("Where: chapter 2")).toBe(true);
    });
});

describe("findReadAloud", () => {
    const lines = docLines("proposals.md", doc);

    test("a passage read aloud matches its line even when the reader skips the code and shortens words", () => {
        const found = findReadAloud({
            entries: [
                entry("So, where, chapter 2, entity data, shelf data sections, chap 4, shelf list sections, right."),
            ],
            lines,
        });

        expect(found).toHaveLength(1);
        expect(found[0]).toMatchObject({ doc: "proposals.md", line: 5 });
        expect(found[0]!.heard.startsWith("where, chapter 2")).toBe(true);
    });

    test("a discussion of the same topic, with its words scattered, is no reading", () => {
        const found = findReadAloud({
            entries: [
                entry("I think the server could flatten it, but every section of the list, nested or not, is fine."),
            ],
            lines,
        });

        expect(found).toEqual([]);
    });
});

describe("findSpokenIdentifiers", () => {
    const identifiers = docIdentifiers(doc);

    test("identifiers come from code spans and hump or snake names", () => {
        expect(identifiers).toEqual(
            expect.arrayContaining(["hiddenOnly", "ShelfListDto.sections[]", "/admin/cms/{type}/{key}/preview"])
        );
    });

    test("words of an identifier said in order name it; a path segment after a cue or a slash is enough", () => {
        const found = findSpokenIdentifiers({
            entries: [
                entry("The hidden only flag stays, and the admin cms type key preview call too.", 0),
                entry("It ends with lomeno type, then a/preview.", 10),
            ],
            identifiers,
        });

        expect(found.map((match) => [match.heard, match.identifier])).toEqual([
            ["hidden only", "hiddenOnly"],
            ["admin cms type key preview", "/admin/cms/{type}/{key}/preview"],
            ["lomeno type", "/{type}"],
            ["preview", "/preview"],
        ]);
    });

    test("a list is no path, and a repeated mention is marked again only after a while", () => {
        const found = findSpokenIdentifiers({
            entries: [
                entry("We have hidden, only some.", 0),
                entry("hidden only", 10),
                entry("hidden only", 20),
                entry("hidden only", 200),
            ],
            identifiers,
        });

        expect(found.map((match) => match.entry)).toEqual([1, 3]);
    });
});

describe("findReadAloud with no minimum", () => {
    test("an entry with no spoken word, or no shared one, matches nothing", () => {
        const entries = [{ text: "!!!" }, { text: "something else entirely" }] as Parameters<
            typeof findReadAloud
        >[0]["entries"];

        expect(findReadAloud({ entries, lines: [], minShared: 0 })).toEqual([]);
        const lines = docLines("a.md", "one two three four five six");
        expect(lines).toHaveLength(1);
        expect(findReadAloud({ entries, lines, minShared: 0 })).toEqual([]);
    });
});

describe("WrittenWords", () => {
    test("keeps only as many rows as its byte bound holds, and answers the same after a row was dropped", () => {
        const words = new WrittenWords(8);
        words.idsOf(["alpha", "bravo", "carol", "delta"].map((norm) => ({ norm, start: 0, end: 0, code: false })));
        const first = [...words.same("alpha")];

        for (const spoken of ["bravo", "carol", "delta"]) {
            words.same(spoken);
        }

        expect(words.cachedRows).toBe(2);
        expect([...words.same("alpha")]).toEqual(first);
        expect(first).toEqual([1, 0, 0, 0]);
    });
});

describe("restatesSpokenWords", () => {
    test("a plain code name made of the said words only restates them", () => {
        expect(restatesSpokenWords("entity data", "EntityData")).toBe(true);
        expect(restatesSpokenWords("lead template", "leadTemplate")).toBe(true);
        expect(restatesSpokenWords("tile DTO", "TileDto")).toBe(true);
    });

    test("a path, a member chain, a constant code or an unsaid word adds something", () => {
        expect(restatesSpokenWords("lomeno type", "/{type}")).toBe(false);
        expect(restatesSpokenWords("product data offer section", "ProductData.offerSection")).toBe(false);
        expect(restatesSpokenWords("no projection", "NO_PROJECTION")).toBe(false);
        expect(restatesSpokenWords("list DTO", "ProductListDto")).toBe(false);
    });
});

describe("keepsHeardWords", () => {
    const doc = (term: string) => ({ term, source: "context" });

    test("a code name or another case of the same word keeps the heard words", () => {
        expect(keepsHeardWords("employee only", doc("employeesOnly"))).toBe(true);
        expect(keepsHeardWords("document list item", doc("DocumentListItemDto"))).toBe(true);
        expect(keepsHeardWords("referenci", doc("Reference"))).toBe(true);
        expect(keepsHeardWords("sekcí", doc("Sekce"))).toBe(true);
    });

    test("a cut word, a casing fix and a misheard word are still replacements", () => {
        expect(keepsHeardWords("katal", doc("Katalog"))).toBe(false);
        expect(keepsHeardWords("jdz", { term: "JDZ", source: "dictionary" })).toBe(false);
        expect(keepsHeardWords("chess benefit", { term: "čez benefit", source: "dictionary" })).toBe(false);
        expect(keepsHeardWords("jako skripty", { term: "JavaScript", source: "glossary" })).toBe(false);
    });
});
