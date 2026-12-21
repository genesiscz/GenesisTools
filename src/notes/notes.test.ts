import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { encodeWire, wireBytes, wireVarint } from "@genesiscz/utils/protobuf/wire";
import { composeNote } from "./lib/compose";
import { parseDateOption } from "./lib/dates";
import { parseNoteBody } from "./lib/note-body";
import { NoteStore } from "./lib/note-store";
import { exportNote, readNote } from "./lib/read-note";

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

interface MediaFixture {
    pk: number;
    mediaPk: number;
    identifier: string;
    created: number;
    name: string;
    /** Default: note 1. */
    note?: number;
    /** Folder under the container that holds the media folders. Default: "Media". */
    root?: string;
    /** false leaves the media row without a file on disk. */
    onDisk?: boolean;
}

function addMedia(db: Database, options: MediaFixture) {
    const generation = "1_GEN";
    db.run(
        "INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZNOTE, ZMEDIA, ZTYPEUTI, ZCREATIONDATE) VALUES (?, ?, ?, ?, 'public.png', ?)",
        [options.pk, options.identifier, options.note ?? 1, options.mediaPk, options.created]
    );
    db.run("INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZFILENAME, ZGENERATION1) VALUES (?, ?, ?, ?)", [
        options.mediaPk,
        `media-${options.identifier}`,
        options.name,
        generation,
    ]);

    if (options.onDisk === false) {
        return;
    }

    const folder = join(container, options.root ?? "Media", `media-${options.identifier}`, generation);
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

    // Note 4: one original under an account's Media folder, one with no file on disk.
    db.run(
        "INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZTITLE1, ZFOLDER, ZNOTEDATA, ZMODIFICATIONDATE1) VALUES (4, 'N4', 'Account Note', 100, 4, ?)",
        [DAY_ONE]
    );
    addMedia(db, {
        pk: 21,
        mediaPk: 22,
        identifier: "att-acct",
        created: DAY_TWO,
        name: "acct.png",
        note: 4,
        root: join("Accounts", "ACCT-1", "Media"),
    });
    addMedia(db, {
        pk: 23,
        mediaPk: 24,
        identifier: "att-gone",
        created: DAY_TWO,
        name: "gone.png",
        note: 4,
        onDisk: false,
    });
    const accountBody = buildBody([
        { text: "Account Note\n" },
        { text: FFFC, attachment: { identifier: "att-acct", uti: "public.png" } },
        { text: "\n" },
        { text: FFFC, attachment: { identifier: "att-gone", uti: "public.png" } },
        { text: "\nend" },
    ]);
    db.run("INSERT INTO ZICNOTEDATA (Z_PK, ZNOTE, ZDATA) VALUES (4, 4, ?)", [accountBody]);

    // Note 5: new, old, new in body order, so an older image sits inside the --since part.
    db.run(
        "INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, ZIDENTIFIER, ZTITLE1, ZFOLDER, ZNOTEDATA, ZMODIFICATIONDATE1) VALUES (5, 'N5', 'Mixed Note', 100, 5, ?)",
        [DAY_ONE]
    );
    addMedia(db, { pk: 31, mediaPk: 32, identifier: "mix-new-1", created: DAY_TWO, name: "a.png", note: 5 });
    addMedia(db, { pk: 33, mediaPk: 34, identifier: "mix-old", created: DAY_ONE, name: "b.png", note: 5 });
    addMedia(db, { pk: 35, mediaPk: 36, identifier: "mix-new-2", created: DAY_TWO, name: "c.png", note: 5 });
    const mixedBody = buildBody([
        { text: "Mixed Note\n" },
        { text: FFFC, attachment: { identifier: "mix-new-1", uti: "public.png" } },
        { text: "\nbetween\n" },
        { text: FFFC, attachment: { identifier: "mix-old", uti: "public.png" } },
        { text: "\nlater\n" },
        { text: FFFC, attachment: { identifier: "mix-new-2", uti: "public.png" } },
        { text: "\nend" },
    ]);
    db.run("INSERT INTO ZICNOTEDATA (Z_PK, ZNOTE, ZDATA) VALUES (5, 5, ?)", [mixedBody]);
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
    test("show writes nothing and its markers name the original files", () => {
        const before = readdirSync(container).sort();
        const store = new NoteStore(container);
        const result = readNote(store, { ref: "sample note" });
        store.close();

        expect(readdirSync(container).sort()).toEqual(before);
        expect(result.composed.items.every((item) => item.exportPath === null)).toBe(true);
        expect(result.composed.text).toContain(
            `[image 1: ${join(container, "Media", "media-att-old", "1_GEN", "Pasted Graphic.png")}]`
        );
        expect(result.missing).toBe(0);
    });

    test("export replaces each placeholder with a marker in body order and copies the originals", () => {
        const store = new NoteStore(container);
        const out = join(container, "export-all");
        const result = exportNote(store, { ref: "sample note", outDir: out });
        store.close();

        expect(result.composed.text).not.toContain(FFFC);
        const markers = result.composed.text.match(/\[image (\d+): ([^\]]+)\]/g) ?? [];
        expect(markers).toHaveLength(3);
        expect(result.composed.text).toContain(`[image 1: ${join(out, "image-01.png")}]`);
        expect(readFileSync(join(out, "image-01.png"), "utf8")).toBe("bytes of att-old");
        expect(readFileSync(join(out, "image-02.png"), "utf8")).toBe("bytes of att-new");
        expect(result.exported).toBe(3);
    });

    test("export into a folder that holds the name keeps the old file and names the new copy", () => {
        const store = new NoteStore(container);
        const out = join(container, "export-reused");
        mkdirSync(out);
        writeFileSync(join(out, "image-01.png"), "from another note");
        const result = exportNote(store, { ref: "sample note", outDir: out });
        store.close();

        expect(readFileSync(join(out, "image-01.png"), "utf8")).toBe("from another note");
        expect(readFileSync(join(out, "image-01-2.png"), "utf8")).toBe("bytes of att-old");
        expect(result.composed.text).toContain(`[image 1: ${join(out, "image-01-2.png")}]`);
        expect(result.renamed).toBe(1);
    });

    test("--since keeps the text after the last older attachment and lists only newer images", () => {
        const store = new NoteStore(container);
        const result = exportNote(store, {
            ref: "1",
            outDir: join(container, "export-since"),
            window: { since: new Date(Date.UTC(2026, 0, 11)) },
        });
        store.close();

        expect(result.composed.text.startsWith("middle")).toBe(true);
        expect(result.composed.items.map((item) => item.index)).toEqual([2, 3]);
        expect(result.exported).toBe(2);
    });

    test("--since does not list or copy an older image that sits after a newer one", () => {
        const store = new NoteStore(container);
        const out = join(container, "export-mixed");
        const result = exportNote(store, {
            ref: "Mixed Note",
            outDir: out,
            window: { since: new Date(Date.UTC(2026, 0, 11)) },
        });
        store.close();

        expect(result.composed.text.startsWith("Mixed Note")).toBe(true);
        expect(result.composed.text).toContain("[image 2: created before ");
        expect(result.composed.items.map((item) => item.index)).toEqual([1, 3]);
        expect(result.exported).toBe(2);
        expect(existsSync(join(out, "image-02.png"))).toBe(false);
        expect(readFileSync(join(out, "image-03.png"), "utf8")).toBe("bytes of mix-new-2");
    });

    test("resolves the files of the listed attachments only", () => {
        const store = new NoteStore(container);
        const data = store.readBody(1);

        if (!data) {
            throw new Error("the fixture note has no body");
        }

        const body = parseNoteBody(data);
        const attachments = store.readAttachments(body.runs.map((run) => run.identifier));
        store.close();
        const resolved: string[] = [];
        composeNote({
            body,
            attachments,
            window: { since: new Date(Date.UTC(2026, 0, 11)) },
            resolveSource: (attachment) => {
                resolved.push(attachment.identifier);
                return null;
            },
        });

        expect(resolved).toEqual(["att-new", "att-late"]);
    });

    test("finds an original under an account's Media folder, and counts a missing one without copying it", () => {
        const store = new NoteStore(container);
        const result = exportNote(store, { ref: "Account Note", outDir: join(container, "export-account") });
        store.close();

        expect(result.composed.items[0].sourcePath).toBe(
            join(container, "Accounts", "ACCT-1", "Media", "media-att-acct", "1_GEN", "acct.png")
        );
        expect(result.composed.text).toContain("[image 2: file missing on disk]");
        expect(result.exported).toBe(1);
        expect(result.missing).toBe(1);
    });

    test("--from-line starts at that line of the full text", () => {
        const store = new NoteStore(container);
        const result = readNote(store, { ref: "1", window: { fromLine: 3 } });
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

    test("a limit keeps the newest notes with their counts, and a note with no attachments counts 0", () => {
        const store = new NoteStore(container);
        const newest = store.listNotes({ limit: 1 });
        const twins = store.findNotes("twin");
        store.close();

        expect(newest).toHaveLength(1);
        expect(newest[0]).toMatchObject({ id: 1, attachmentCount: 3 });
        expect(twins.map((note) => note.attachmentCount)).toEqual([0, 0]);
    });
});
