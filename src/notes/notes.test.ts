import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { encodeWire, wireBytes, wireVarint } from "@genesiscz/utils/protobuf/wire";
import { parseDateOption } from "./lib/dates";
import { parseNoteBody } from "./lib/note-body";
import { NoteStore } from "./lib/note-store";
import { readNote } from "./lib/read-note";

const APPLE_EPOCH_OFFSET = 978307200;
const FFFC = "\uFFFC";
const DAY_ONE = Date.UTC(2026, 0, 10, 12) / 1000 - APPLE_EPOCH_OFFSET;
const DAY_TWO = Date.UTC(2026, 0, 11, 12) / 1000 - APPLE_EPOCH_OFFSET;

interface Piece {
    text: string;
    attachment?: { identifier: string; uti: string };
}

function buildBody(pieces: Piece[]): Uint8Array {
    const text = pieces.map((piece) => piece.text).join("");
    const runs = pieces.map((piece) => {
        const fields = [wireVarint(1, piece.text.length)];

        if (piece.attachment) {
            const info = encodeWire([wireBytes(1, piece.attachment.identifier), wireBytes(2, piece.attachment.uti)]);
            fields.push(wireBytes(12, info));
        }

        return wireBytes(5, encodeWire(fields));
    });
    const note = encodeWire([wireVarint(1, 0), wireBytes(2, text), ...runs]);
    return gzipSync(encodeWire([wireBytes(2, encodeWire([wireVarint(2, 0), wireBytes(3, note)]))]));
}

let container: string;

function addMedia(
    db: Database,
    options: { pk: number; mediaPk: number; identifier: string; created: number; name: string }
) {
    const generation = "1_GEN";
    db.run(
        "INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZNOTE, ZMEDIA, ZTYPEUTI, ZCREATIONDATE) VALUES (?, ?, 1, ?, 'public.png', ?)",
        [options.pk, options.identifier, options.mediaPk, options.created]
    );
    db.run("INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZFILENAME, ZGENERATION1) VALUES (?, ?, ?, ?)", [
        options.mediaPk,
        `media-${options.identifier}`,
        options.name,
        generation,
    ]);
    const folder = join(container, "Media", `media-${options.identifier}`, generation);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, options.name), `bytes of ${options.identifier}`);
}

beforeAll(() => {
    container = mkdtempSync(join(tmpdir(), "notes-fixture-"));
    const db = new Database(join(container, "NoteStore.sqlite"));
    db.run(`CREATE TABLE ZICCLOUDSYNCINGOBJECT (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZTITLE1 TEXT, ZTITLE2 TEXT,
        ZSNIPPET TEXT, ZFOLDER INTEGER, ZFOLDERTYPE INTEGER, ZNOTEDATA INTEGER, ZMODIFICATIONDATE1 REAL,
        ZISPASSWORDPROTECTED INTEGER, ZMARKEDFORDELETION INTEGER, ZNOTE INTEGER, ZMEDIA INTEGER, ZTYPEUTI TEXT,
        ZCREATIONDATE REAL, ZALTTEXT TEXT, ZFILENAME TEXT, ZGENERATION1 TEXT)`);
    db.run("CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, ZNOTE INTEGER, ZDATA BLOB)");
    db.run("INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZTITLE2, ZFOLDERTYPE) VALUES (100, 'Work', 0)");
    db.run(
        "INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZTITLE1, ZFOLDER, ZNOTEDATA, ZMODIFICATIONDATE1) VALUES (1, 'N1', 'Sample Note', 100, 1, ?)",
        [DAY_TWO]
    );
    db.run(
        "INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZTITLE1, ZFOLDER, ZNOTEDATA, ZMODIFICATIONDATE1) VALUES (2, 'N2', 'Twin', 100, 2, ?)",
        [DAY_ONE]
    );
    db.run(
        "INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZTITLE1, ZFOLDER, ZNOTEDATA, ZMODIFICATIONDATE1) VALUES (3, 'N3', 'Twin', 100, 3, ?)",
        [DAY_ONE]
    );

    // The body lists "new" first and "old" second, so body order and creation order disagree.
    addMedia(db, { pk: 11, mediaPk: 12, identifier: "att-new", created: DAY_TWO, name: "Pasted Graphic.png" });
    addMedia(db, { pk: 13, mediaPk: 14, identifier: "att-old", created: DAY_ONE, name: "Pasted Graphic.png" });
    addMedia(db, { pk: 15, mediaPk: 16, identifier: "att-late", created: DAY_TWO, name: "late.png" });

    const body = buildBody([
        { text: "Sample Note \u{1F600}\nintro\n" },
        { text: FFFC, attachment: { identifier: "att-old", uti: "public.png" } },
        { text: "\nmiddle\n" },
        { text: FFFC, attachment: { identifier: "att-new", uti: "public.png" } },
        { text: "\nafter new\n" },
        { text: FFFC, attachment: { identifier: "att-late", uti: "public.png" } },
        { text: "\nend" },
    ]);
    db.run("INSERT INTO ZICNOTEDATA (Z_PK, ZNOTE, ZDATA) VALUES (1, 1, ?)", [body]);
    db.close();
});

afterAll(() => {
    // The fixture lives in the OS temp folder and is not user data.
});

describe("parseNoteBody", () => {
    test("finds each placeholder by its UTF-16 offset after an emoji", () => {
        const body = parseNoteBody(
            buildBody([
                { text: "\u{1F600}a\n" },
                { text: FFFC, attachment: { identifier: "x", uti: "public.jpeg" } },
                { text: "z" },
            ])
        );

        expect(body.text).toBe(`\u{1F600}a\n${FFFC}z`);
        expect(body.runs).toEqual([{ offset: 4, identifier: "x", typeUti: "public.jpeg" }]);
    });
});

describe("parseDateOption", () => {
    test("a date-only value is local midnight", () => {
        const date = parseDateOption("2026-02-28");

        expect([date.getFullYear(), date.getMonth(), date.getDate(), date.getHours()]).toEqual([2026, 1, 28, 0]);
    });

    test("a day the month does not have is refused, with or without a time", () => {
        expect(() => parseDateOption("2026-02-30")).toThrow("not a calendar date");
        expect(() => parseDateOption("2026-02-30T10:00")).toThrow("not a calendar date");
        expect(() => parseDateOption("2026-13-01")).toThrow("not a calendar date");
        expect(parseDateOption("2028-02-29").getDate()).toBe(29);
    });
});

describe("notes reader", () => {
    test("replaces each placeholder with a marker in body order and exports the originals", () => {
        const store = new NoteStore(container);
        const out = join(container, "export-all");
        const result = readNote(store, { ref: "sample note", outDir: out });
        store.close();

        expect(result.composed.text).not.toContain(FFFC);
        const markers = result.composed.text.match(/\[image (\d+): ([^\]]+)\]/g) ?? [];
        expect(markers).toHaveLength(3);
        expect(result.composed.text).toContain(`[image 1: ${join(out, "image-01.png")}]`);
        expect(readFileSync(join(out, "image-01.png"), "utf8")).toBe("bytes of att-old");
        expect(readFileSync(join(out, "image-02.png"), "utf8")).toBe("bytes of att-new");
        expect(result.exported).toBe(3);
    });

    test("--since keeps the text after the last older attachment and only newer images", () => {
        const store = new NoteStore(container);
        const result = readNote(store, {
            ref: "1",
            outDir: join(container, "export-since"),
            window: { since: new Date(Date.UTC(2026, 0, 11)) },
        });
        store.close();

        expect(result.composed.text.startsWith("middle")).toBe(true);
        expect(result.composed.items.map((item) => item.index)).toEqual([2, 3]);
        expect(result.exported).toBe(2);
    });

    test("--from-line starts at that line of the full text", () => {
        const store = new NoteStore(container);
        const result = readNote(store, { ref: "1", outDir: join(container, "export-line"), window: { fromLine: 3 } });
        store.close();

        expect(result.composed.text.startsWith("[image 1:")).toBe(true);
    });

    test("an ambiguous title asks for an id, and a missing note says so", () => {
        const store = new NoteStore(container);

        expect(() => readNote(store, { ref: "Twin" })).toThrow("Pass one id");
        expect(() => readNote(store, { ref: "Nothing here" })).toThrow("No note matches");
        store.close();
    });

    test("list finds a note by query with its attachment count", () => {
        const store = new NoteStore(container);
        const notes = store.listNotes({ query: "sample" });
        store.close();

        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ id: 1, title: "Sample Note", folder: "Work", attachmentCount: 3 });
    });
});
