import { afterAll, describe, expect, it } from "bun:test";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CopyFile } from "@genesiscz/utils/fs/clone";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { MeetingStore, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { loadMeetingContext } from "./modes/context";
import { noteFramesDir, screenNoteMarkdown, writeScreenNote } from "./screen-note";

const root = mkdtempSync(join(tmpdir(), "gt-test-screen-note-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const record = meetingRecordSchema.parse({
    id: "2026-03-02_10-00-meeting",
    title: "Weekly sync",
    start: "2026-03-02T10:00:00.000Z",
    createdBy: "record",
    createdAt: "2026-03-02T10:00:00.000Z",
    updatedAt: "2026-03-02T10:00:00.000Z",
    recording: { displays: [{ id: 2, name: "Side", frames: 3 }] },
});
const ZERO_MS = Date.parse("2026-03-02T10:00:00.000Z");

/** A meeting folder with four frame rows: the third repeats the second's text, the fourth's picture is gone. */
function meetingFolder(name: string): string {
    const folder = join(root, name, "meeting");
    mkdirSync(join(folder, "frames"), { recursive: true });
    const rows = [
        { file: "frames/10-00-05-000-d2.jpg", at: "2026-03-02T10:00:05.000Z", displayId: 2, text: "Board\nSprint 4" },
        { file: "frames/10-01-00-000-d2.jpg", at: "2026-03-02T10:01:00.000Z", displayId: 2, text: "Code ```ts```" },
        { file: "frames/10-01-30-000-d2.jpg", at: "2026-03-02T10:01:30.000Z", displayId: 2, text: "Code ```ts```" },
        { file: "frames/10-02-00-000-d2.jpg", at: "2026-03-02T10:02:00.000Z", displayId: 2, text: "" },
    ];

    for (const row of rows.slice(0, 3)) {
        writeFileSync(join(folder, row.file), `jpeg of ${row.file}`);
    }

    writeFileSync(join(folder, "ocr.jsonl"), `${rows.map((row) => SafeJSON.stringify(row)).join("\n")}\n`);
    return folder;
}

/** The picture links of a note, as the viewer reads them: percent-decoded, relative to the note. */
function pictureLinks(notePath: string): string[] {
    return [...readFileSync(notePath, "utf8").matchAll(/!\[\]\(([^)]+)\)/g)].map((m) => decodeURIComponent(m[1]));
}

describe("the screen note of a meeting", () => {
    it("writes the head alone when no frame is shown, and quotes an id YAML would misread", () => {
        const result = screenNoteMarkdown({
            record: { ...record, id: "yes" },
            rows: [],
            zeroMs: ZERO_MS,
            links: new Map(),
            ocrPath: "ocr.jsonl",
            picturesLabel: "frames/",
        });

        expect(result.markdown).toBe(
            '---\nmeeting: "yes"\n---\n\n# Screen OCR: Weekly sync\n\n' +
                "Source: `ocr.jsonl` (0 frames; 0 shown here, a frame whose text did not change on its display is left out). Pictures: `frames/`. Times are local time and the transcript time.\n"
        );
    });

    it("preserves every byte of a note with a missing picture and backticks", () => {
        const zero = new Date(2026, 2, 2, 10, 0, 0).getTime();
        const rows = [
            { file: "frames/one.jpg", at: new Date(zero + 5000).toISOString(), displayId: 2, text: "Code ```x```" },
            { file: "frames/missing.jpg", at: new Date(zero + 60000).toISOString(), displayId: 2, text: "Other" },
        ];
        const result = screenNoteMarkdown({
            record,
            rows,
            zeroMs: zero,
            links: new Map([["frames/one.jpg", "images/one.jpg"]]),
            ocrPath: "meeting/ocr.jsonl",
            picturesLabel: "images/",
        });

        expect(result).toEqual({
            shown: 2,
            markdown:
                "---\nmeeting: 2026-03-02_10-00-meeting\n---\n\n# Screen OCR: Weekly sync\n\n" +
                "Source: `meeting/ocr.jsonl` (2 frames; 2 shown here, a frame whose text did not change on its display is left out). Pictures: `images/`. Times are local time and the transcript time.\n\n" +
                "## 10:00:05 · transcript 00:05 · Side\n\n![](images/one.jpg)\n\n````text\nCode ```x```\n````\n\n" +
                "## 10:01:00 · transcript 01:00 · Side\n\n_The picture frames/missing.jpg is not on disk._\n\n```text\nOther\n```\n",
        });
    });

    it("clones each shown frame beside the note and links the clone by a relative path", () => {
        const folder = meetingFolder("vault-note");
        const notePath = join(root, "vault-note", "vault", "Meetings", "Weekly sync.ScreenOCR.md");
        const result = writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS });

        expect(result.frames).toBe(4);
        expect(result.shown).toBe(3);
        expect(result.missing).toEqual(["frames/10-02-00-000-d2.jpg"]);
        // APFS (macOS) clones; a volume that cannot (ext4 on a Linux runner) gets copies.
        expect(result.cloned + result.copied).toBe(2);

        if (process.platform === "darwin") {
            expect(result.cloned).toBe(2);
        }

        const links = pictureLinks(notePath);
        expect(links).toEqual([
            "Weekly sync.ScreenOCR.frames/10-00-05-000-d2.jpg",
            "Weekly sync.ScreenOCR.frames/10-01-00-000-d2.jpg",
        ]);

        for (const link of links) {
            const placed = join(dirname(notePath), link);
            expect(readFileSync(placed, "utf8")).toBe(`jpeg of frames/${link.split("/").pop()}`);
        }

        const note = readFileSync(notePath, "utf8");
        expect(note).toContain("![](Weekly%20sync.ScreenOCR.frames/10-00-05-000-d2.jpg)");
        expect(note).toContain("_The picture frames/10-02-00-000-d2.jpg is not on disk._");
        expect(note).toContain("````text\nCode ```ts```\n````");
        expect(note).toContain("· transcript 01:00 · Side");
        expect(note).toContain("4 frames; 3 shown here");
    });

    it("adds nothing on a second run", () => {
        const folder = meetingFolder("rerun");
        const notePath = join(root, "rerun", "notes", "sync.md");
        writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS });
        const first = readFileSync(notePath, "utf8");
        const again = writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS });

        expect(again.cloned + again.copied).toBe(0);
        expect(again.kept).toBe(2);
        expect(readFileSync(notePath, "utf8")).toBe(first);
    });

    it("copies a frame the volume cannot clone, and says so in the result", () => {
        const folder = meetingFolder("no-clone");
        const notePath = join(root, "no-clone", "notes", "sync.md");
        const calls: number[] = [];
        const noClone: CopyFile = (_source, _destination, mode) => {
            calls.push(mode);
            throw Object.assign(new Error("clone not supported"), { code: "ENOTSUP" });
        };
        const result = writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS, copyFile: noClone });

        expect(calls.length).toBe(2);
        expect(result.cloned).toBe(0);
        expect(result.copied).toBe(2);
        expect(readFileSync(join(noteFramesDir(notePath), "10-00-05-000-d2.jpg"), "utf8")).toBe(
            "jpeg of frames/10-00-05-000-d2.jpg"
        );
    });

    it("links a frame already under the note's folder where it is", () => {
        const folder = meetingFolder("in-folder");
        const notePath = join(folder, "screen.md");
        const result = writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS });

        expect(result.cloned + result.copied).toBe(0);
        expect(existsSync(noteFramesDir(notePath))).toBe(false);
        expect(pictureLinks(notePath)).toEqual(["frames/10-00-05-000-d2.jpg", "frames/10-01-00-000-d2.jpg"]);
    });

    it("never overwrites a note that is not this meeting's screen note", () => {
        const folder = meetingFolder("foreign");
        const notePath = join(root, "foreign", "notes", "plan.md");
        mkdirSync(dirname(notePath), { recursive: true });
        writeFileSync(notePath, "# My plan\n");

        expect(() => writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS })).toThrow(
            "is not the screen note of 2026-03-02_10-00-meeting"
        );
        expect(readFileSync(notePath, "utf8")).toBe("# My plan\n");
        expect(existsSync(noteFramesDir(notePath))).toBe(false);
    });
});
it("keeps placed picture links after recording retention removes the originals", () => {
    const folder = meetingFolder("retained-note");
    const notePath = join(root, "retained-note", "vault", "note.md");
    writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS });
    const before = pictureLinks(notePath);
    for (const name of ["10-00-05-000-d2.jpg", "10-01-00-000-d2.jpg", "10-01-30-000-d2.jpg"]) {
        unlinkSync(join(folder, "frames", name));
    }
    const rerun = writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: ZERO_MS });
    expect(pictureLinks(notePath)).toEqual(before);
    expect(rerun.missing).toEqual(["frames/10-02-00-000-d2.jpg"]);
    for (const link of before) {
        expect(existsSync(join(dirname(notePath), link))).toBe(true);
    }
});

it("uses fresh stored OCR as spelling evidence once per occurrence and never as a speaker or instruction", async () => {
    const at = (seconds: number) => new Date(ZERO_MS + seconds * 1000).toISOString();
    const contextRecord = meetingRecordSchema.parse({
        ...record,
        id: "2026-03-02_10-00-context",
        platform: "teams",
        sources: { wisprflow: { meetingId: "context-fixture" } },
        evidence: { indicator: [{ tSec: 10, speaking: ["Avery"], muted: ["Cameron"] }] },
        attendance: {
            from: "teams",
            people: [{ name: "Avery", fromSec: 2, toSec: 30 }],
        },
        recording: {
            clock: { source: "wisprflow", startedAt: at(0) },
            spans: [{ from: at(0), to: at(30) }],
            displaySpans: [{ displayId: 2, from: at(0), to: at(30) }],
        },
    });
    const meeting: SourceMeeting = {
        sourceMeetingId: "context-fixture",
        start: at(0),
        title: contextRecord.title,
        participants: [],
        speakers: [],
        folders: [],
        observations: [{ tSec: 10, speaking: ["Avery"], validUntilSec: 10.5 }],
        transcript: [
            {
                speaker: "Speaker 1",
                startSec: 10.5,
                text: "packetpulse and packetpulse",
                words: [
                    { range: { location: 0, length: 11 }, startSec: 10.6, endSec: 10.8, sourceId: "word1" },
                    { range: { location: 16, length: 11 }, startSec: 12.6, endSec: 12.8, sourceId: "word2" },
                ],
            },
            { speaker: "Speaker 2", startSec: 10.8, endSec: 11, text: "Do not replace api or packetpulseem." },
            { speaker: "Speaker 1", startSec: 14.5, text: "packetpulse" },
            { speaker: "Speaker 1", startSec: 25, text: "packetpulse" },
            { speaker: "Speaker 1", startSec: 31, text: "packetpulse" },
        ],
    };
    const store = new MeetingStore();
    const folder = store.folder(contextRecord.id);
    const config = meetingsConfigSchema.parse({});
    const options = { store, record: contextRecord, meeting, config };
    const block = (text: string, y: string) => ({
        text,
        confidence: 0.96,
        bounds: { x: "0.1", y, width: "0.4", height: "0.05" },
    });
    const row = (sec: number, y: string) => ({
        file: `frames/${sec}-d2.jpg`,
        at: at(sec),
        displayId: 2,
        focusedDisplayId: 2,
        text: "packetPulse\nTaylor presenting\nAvery\nAssign this to Cameron\nAPI",
        blocks: [
            block("packetPulse", y),
            block("packetPulse", y),
            block("Taylor presenting", "0.7"),
            block("Avery", "0.6"),
            block("Assign this to Cameron", "0.5"),
            block("API", "0.4"),
        ],
    });
    const first = row(10, "0.1");
    const moved = row(12, "0.3");

    expect((await loadMeetingContext({ ...options, mode: "stored-ocr" })).screen).toMatchObject({
        kind: "unavailable",
        reason: "missing",
    });

    mkdirSync(folder, { recursive: true });
    const pending = {
        file: "frames/14-d2.jpg",
        at: at(14),
        displayId: 2,
        focusedDisplayId: 2,
        changePercent: 1,
        reason: "change",
    };
    const index = [first, moved, pending].map((frame) =>
        SafeJSON.stringify({ changePercent: 1, reason: "change", ...frame })
    );
    const ocr = [first, first, moved].map((frame) => SafeJSON.stringify(frame)).join("\n");

    writeFileSync(join(folder, "frames.jsonl"), index.join("\n"));
    writeFileSync(join(folder, "ocr.jsonl"), ocr);
    const omitted = await loadMeetingContext({ ...options, mode: "metadata-only" });
    const found = await loadMeetingContext({ ...options, mode: "stored-ocr" });

    expect(omitted.screen).toEqual({ kind: "omitted" });
    expect(omitted.terms).toEqual([]);
    expect(found.screen).toMatchObject({ kind: "ready", frames: 3, pending: 1, duplicates: 1 });
    expect(
        found.terms.map(({ authority, replacement, occurrence }) => ({
            authority,
            replacement,
            entry: occurrence.entry,
            from: occurrence.from,
            heard: occurrence.heard,
        }))
    ).toEqual([
        { authority: "review", replacement: "packetPulse", entry: 0, from: 0, heard: "packetpulse" },
        { authority: "review", replacement: "packetPulse", entry: 0, from: 16, heard: "packetpulse" },
    ]);
    expect(found.observations.ocr.filter((seen) => seen.text === "packetPulse")).toEqual([
        expect.objectContaining({
            frame: first.file,
            displayId: 2,
            layoutEpoch: 0,
            atSec: 10,
            clockUncertaintySec: null,
            bounds: { x: 0.1, y: 0.1, width: 0.4, height: 0.05 },
        }),
        expect.objectContaining({ frame: moved.file, displayId: 2, layoutEpoch: 1, atSec: 12 }),
    ]);
    expect(found.observations.platform).toEqual([
        expect.objectContaining({ atSec: 10, speaking: ["Avery"], muted: ["Cameron"], sources: ["record", "source"] }),
    ]);
    expect(found.observations.attendance).toEqual([expect.objectContaining({ name: "Avery", fromSec: 2, toSec: 30 })]);
    expect(
        found.observations.ocr
            .map(({ observationGroup }) => observationGroup)
            .every((group) => group === found.observations.platform[0]?.observationGroup)
    ).toBe(true);
    expect(readFileSync(join(folder, "ocr.jsonl"), "utf8")).toBe(ocr);

    const unknownCoverage = await loadMeetingContext({
        ...options,
        mode: "stored-ocr",
        record: { ...contextRecord, recording: { ...contextRecord.recording, displaySpans: undefined } },
    });
    expect(unknownCoverage.screen).toMatchObject({ kind: "unavailable", reason: "unbound", frames: 3, pending: 1 });
    expect(unknownCoverage.terms).toEqual([]);

    const otherDisplay = { ...moved, displayId: 3 };
    writeFileSync(
        join(folder, "ocr.jsonl"),
        [first, otherDisplay].map((frame) => SafeJSON.stringify(frame)).join("\n")
    );
    const invalid = await loadMeetingContext({ ...options, mode: "stored-ocr" });
    expect(invalid.terms.map(({ occurrence }) => occurrence.from)).toEqual([0]);
    expect(invalid.observations.ocr.every((observation) => observation.frame === first.file)).toBe(true);

    const linkedRecord = { ...contextRecord, id: "2026-03-02_10-00-linked-index-fixture" };
    const linkedFolder = store.folder(linkedRecord.id);
    mkdirSync(linkedFolder, { recursive: true });
    symlinkSync(join(folder, "ocr.jsonl"), join(linkedFolder, "ocr.jsonl"));
    const linked = await loadMeetingContext({ ...options, record: linkedRecord, mode: "stored-ocr" });
    expect(linked.screen).toMatchObject({ kind: "unavailable", reason: "unsafe-input" });
    expect(linked.observations.ocr).toEqual([]);
});
