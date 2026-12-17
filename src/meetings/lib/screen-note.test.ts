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
import { extractMeetingContext, loadMeetingContext } from "./engine/context/observations";
import { compareVisualContext, type TargetedVisualCrop } from "./engine/context/visual-context";
import type { OcrRow } from "./screen-boxes";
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
    const parts = [
        {
            record: "one",
            title: "First",
            sourceId: "wisprflow",
            sourceMeetingId: meeting.sourceMeetingId,
            zeroAt: at(0),
            offsetMs: 0,
            firstLine: 0,
            endSec: 11.5,
        },
        {
            record: "two",
            title: "Next",
            sourceId: "wisprflow",
            sourceMeetingId: "another",
            zeroAt: at(14),
            offsetMs: 14000,
            firstLine: 2,
            endSec: 32,
        },
    ];
    const joined = meetingRecordSchema.parse({
        ...contextRecord,
        version: 2,
        join: { version: 2, backup: "backup", at: at(60), parts },
    });
    const call = {
        ...meeting,
        transcript: meeting.transcript.map((line, i) => ({
            ...line,
            sourceMeetingId: i < 2 ? meeting.sourceMeetingId : "another",
        })),
    };
    const joinedRead = (record = joined, source = call) =>
        loadMeetingContext({ ...options, record, meeting: source, mode: "stored-ocr" });
    const verified = await joinedRead();
    expect(verified.screen).toMatchObject({ kind: "ready", frames: 3, unbound: 2 });
    expect([...new Set(verified.observations.ocr.map((observation) => observation.atSec))]).toEqual([10]);
    const shiftedPart = structuredClone(joined);
    shiftedPart.join!.parts[1]!.zeroAt = at(13.875);
    expect((await joinedRead(shiftedPart)).screen).toMatchObject({ reason: "unverified-clock" });
    const mixed = structuredClone(call);
    mixed.transcript[1]!.sourceMeetingId = "another";
    expect((await joinedRead(joined, mixed)).screen).toMatchObject({ reason: "unverified-clock" });
    const overlap = structuredClone(joined);
    overlap.join!.parts[0]!.endSec = 15;
    expect((await joinedRead(overlap)).screen).toMatchObject({ reason: "unverified-clock" });
    expect(
        (
            await loadMeetingContext({
                ...options,
                record: joined,
                meeting: call,
                mode: "stored-ocr",
                transcriptZeroMs: ZERO_MS + 5,
            })
        ).screen
    ).toMatchObject({ reason: "unverified-clock" });
    const shifted = await loadMeetingContext({ ...options, mode: "stored-ocr", transcriptZeroMs: ZERO_MS + 120000 });
    expect(shifted.terms.filter((term) => term.authority === "review" && term.evidence.screen)).toEqual([]);
    writeFileSync(join(folder, "frames.jsonl"), index.slice(2).join("\n"));
    const orphaned = await loadMeetingContext({ ...options, mode: "stored-ocr" });
    expect(orphaned.observations.ocr).toEqual([]);
    writeFileSync(join(folder, "frames.jsonl"), index.join("\n"));
    // The display log can start after recording. Its gap says nothing about a
    // different frame whose display and recording are both positively covered.
    const partial = {
        ...contextRecord,
        recording: {
            ...contextRecord.recording,
            displaySpans: [
                { displayId: 2, from: at(9), to: at(11) },
                { displayId: 2, from: at(13) },
            ],
        },
    };
    const { screenCaptureCoverage } = await import("./screen");
    expect(screenCaptureCoverage({ record: partial, zeroMs: ZERO_MS }).displaySpans).toBeUndefined();
    const retained = await loadMeetingContext({ ...options, record: partial, mode: "stored-ocr" });
    expect(retained.screen).toMatchObject({ kind: "ready", frames: 3, unbound: 2 });
    expect([...new Set(retained.observations.ocr.map((observation) => observation.atSec))]).toEqual([10]);
    // Its 10.8s word end plus the 0.25s uncertainty margin passes 11s.
    expect(retained.terms).toEqual([]);
    const covered = await loadMeetingContext({
        ...options,
        mode: "stored-ocr",
        record: {
            ...partial,
            recording: { ...partial.recording, displaySpans: [{ displayId: 2, from: at(9), to: at(11.5) }] },
        },
    });
    expect(covered.terms.map((term) => term.occurrence.from)).toEqual([0]);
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

    const { contextSpellingEvidence } = await import("./screen-leads");
    const dotted = [{ ...found.observations.ocr[0]!, text: "QueueRetry.v2." }];
    expect(contextSpellingEvidence(dotted, "QueueRetry")).toBeUndefined();
    expect(contextSpellingEvidence(dotted, "QueueRetry.v2")).toEqual(dotted[0]);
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

describe("targeted visual context", () => {
    const color: TargetedVisualCrop["highlightRgb"] = [20, 210, 90];
    const size = { width: 100, height: 100 };
    const region = { x: 25, y: 30, width: 20, height: 16 };
    const at = (seconds: number) => new Date(ZERO_MS + seconds * 1000).toISOString();
    const frame = (seconds: number, x: number): OcrRow => ({
        file: `frames/${seconds}-d2.jpg`,
        at: at(seconds),
        displayId: 2,
        focusedDisplayId: 2,
        text: "taskRoute\nAvery\nAssign this to Cameron\nMuted",
        blocks: [
            { text: "taskRoute", confidence: 0.97, bounds: { x, y: 0.58, width: 0.1, height: 0.04 } },
            { text: "Avery", confidence: 0.99, bounds: { x: 0.75, y: 0.25, width: 0.1, height: 0.04 } },
            {
                text: "Assign this to Cameron",
                confidence: 0.97,
                bounds: { x: 0.75, y: 0.35, width: 0.1, height: 0.04 },
            },
            { text: "Muted", confidence: 0.96, bounds: { x: 0.75, y: 0.45, width: 0.1, height: 0.04 } },
        ],
    });

    function rgba(isHighlighted: (x: number, y: number) => boolean): Uint8Array {
        const pixels = new Uint8Array(region.width * region.height * 4);
        for (let y = 0; y < region.height; y++) {
            for (let x = 0; x < region.width; x++) {
                pixels.set(isHighlighted(x, y) ? [...color, 255] : [32, 24, 21, 255], (y * region.width + x) * 4);
            }
        }

        return pixels;
    }

    function fixture() {
        const reading = { tSec: 10, speaking: ["Avery"] };
        const meeting: SourceMeeting = {
            sourceMeetingId: "visual-fixture",
            title: record.title,
            start: record.start,
            participants: [],
            speakers: [],
            folders: [],
            observations: [reading],
            transcript: [{ speaker: "Speaker 1", startSec: 10.3, endSec: 10.7, text: "taskroute" }],
        };
        const rows = [frame(8, 0.08), frame(10, 0.29), frame(10, 0.29)];
        const span = { fromMs: ZERO_MS, toMs: ZERO_MS + 20_000 };
        const context = extractMeetingContext({
            mode: "stored-ocr",
            meeting,
            record: { ...record, platform: "teams", evidence: { indicator: [reading] } },
            config: meetingsConfigSchema.parse({}),
            screen: {
                folder: root,
                zeroMs: ZERO_MS,
                clockUncertaintySec: 0.05,
                rows,
                lines: rows,
                pending: 0,
                spans: [span],
                displaySpans: [{ displayId: 2, ...span }],
            },
        });
        const observation = context.observations.ocr.find(({ text, atSec }) => text === "taskRoute" && atSec === 10)!;
        const crop: TargetedVisualCrop = {
            source: {
                frame: observation.frame,
                frameOrigin: observation.frameOrigin,
                displayId: observation.displayId,
                layoutEpoch: observation.layoutEpoch,
                capturedAt: observation.capturedAt,
                atSec: observation.atSec,
                clockUncertaintySec: 0.04,
            },
            frameSize: size,
            region,
            highlightRgb: color,
            borderPx: 1,
            rgba: rgba((x, y) => x === 0 || y === 0 || x === region.width - 1 || y === region.height - 1),
        };
        return { input: { context, observation, region, window: { fromSec: 9.8, toSec: 10.2 } }, crop };
    }

    it("adds one bounded visual highlight, preserving the OCR spelling, frame and common origin", () => {
        const { input, crop } = fixture();
        const control = compareVisualContext(input);
        const compared = compareVisualContext({ ...input, crop });
        expect(control.visual).toEqual({ kind: "unavailable", reason: "missing-crop" });
        expect(compared.textOnly).toEqual(control.textOnly);
        expect(compared.textOnly).toMatchObject({ text: "taskRoute", frame: "frames/10-d2.jpg", layoutEpoch: 1 });
        expect(compared.visual).toMatchObject({
            kind: "highlight",
            frameOrigin: input.observation.frameOrigin,
            observationGroup: input.context.observations.platform[0]?.observationGroup,
            region,
        });
        expect(compared.additionalPlatformVotes).toBe(0);
        expect(input.context.observations.platform).toHaveLength(1);
        expect(input.context.terms).toEqual([
            expect.objectContaining({
                authority: "review",
                replacement: "taskRoute",
                evidence: { kind: "ocr", screen: expect.objectContaining({ frame: "frames/10-d2.jpg" }) },
            }),
        ]);
        expect(compareVisualContext({ ...input, crop })).toEqual(compared);
    });

    it("refuses stale or moved crops and keeps chat and icon pixels out of the result", () => {
        const { input, crop } = fixture();
        const changed = (source: Partial<TargetedVisualCrop["source"]>) =>
            compareVisualContext({ ...input, crop: { ...crop, source: { ...crop.source, ...source } } });

        expect(changed({ layoutEpoch: 0 }).visual).toEqual({ kind: "unavailable", reason: "source-mismatch" });
        expect(changed({ displayId: 3 }).visual).toEqual({ kind: "unavailable", reason: "source-mismatch" });
        expect(changed({ clockUncertaintySec: null }).visual).toEqual({
            kind: "unavailable",
            reason: "clock-unavailable",
        });
        expect(compareVisualContext({ ...input, crop, window: { fromSec: 12, toSec: 13 } }).visual).toEqual({
            kind: "unavailable",
            reason: "outside-window",
        });
        expect(compareVisualContext({ ...input, crop, region: undefined }).visual).toEqual({
            kind: "unavailable",
            reason: "missing-region",
        });
        expect(compareVisualContext({ ...input, crop: { ...crop, region: { ...region, x: 30 } } }).visual).toEqual({
            kind: "unavailable",
            reason: "region-mismatch",
        });
        const wrongSource = { ...input, observation: { ...input.observation, frameOrigin: "other-frame" }, crop };
        expect(compareVisualContext(wrongSource).visual).toEqual({ kind: "unavailable", reason: "missing-source" });
        const instruction = input.context.observations.ocr.find(
            (observation) => observation.atSec === 10 && observation.text === "Assign this to Cameron"
        )!;
        expect(compareVisualContext({ ...input, observation: instruction, crop }).visual).toEqual({
            kind: "unavailable",
            reason: "region-mismatch",
        });
        const unreadable = { ...crop, rgba: new Uint8Array(4) };
        expect(compareVisualContext({ ...input, crop: unreadable }).visual).toEqual({
            kind: "unavailable",
            reason: "invalid-pixels",
        });

        for (const adversarial of [
            rgba((x, y) => y === 0 && x > 2),
            rgba((x, y) => x > 5 && x < 12 && y > 3 && y < 9),
            rgba(() => true),
        ]) {
            const result = compareVisualContext({ ...input, crop: { ...crop, rgba: adversarial } });
            expect(result.visual.kind).toBe("no-highlight");
            expect(result.additionalPlatformVotes).toBe(0);
            expect(result.textOnly?.text).toBe("taskRoute");
        }
    });
});

it("only two fresh, stable, explicit activity captions can question a conflicting platform observation", async () => {
    const { screenActivity } = await import("./engine/context/ScreenActivity");
    const names = ["Ash Example", "Birch Example"];
    const transcript = [{ speaker: "Speaker 1", startSec: 10, endSec: 14, text: "Here is the draft." }];
    const frame = (atSec: number, text = "Speaking: Ash Example") => ({
        text,
        atSec,
        capturedAt: new Date(ZERO_MS + atSec * 1000).toISOString(),
        frame: `frames/f${atSec}.jpg`,
        frameOrigin: `capture/${atSec}`,
        observationGroup: "ui/1",
        layoutEpoch: 0,
        displayId: 1,
        clockUncertaintySec: 0.1,
        confidence: 0.99,
        bounds: { x: 0.2, y: 0.1, width: 0.1, height: 0.05 },
    });
    const first = frame(10.3),
        second = frame(11.9);
    const read = (...rows: import("./screen-timeline").TimedScreenText[]) =>
        screenActivity({ names, transcript, rows });
    expect(read(first, second)).toEqual([
        expect.objectContaining({ index: 0, person: names[0], bounded: true, observationGroup: "ui/1" }),
    ]);
    expect(read(first, { ...second, clockUncertaintySec: null })[0]?.bounded).toBe(false);
    expect(read(first, first)).toEqual([]);
    expect(read(first, { ...second, frameOrigin: first.frameOrigin })).toEqual([]);
    expect(read(first, { ...second, layoutEpoch: 1 })).toEqual([]);
    expect(read(first, { ...second, bounds: { ...first.bounds, x: 0.7 } })).toEqual([]);
    expect(read(first, frame(13.9))).toEqual([]);
    expect(read(first, frame(11.9, "Speaking: Birch Example"))).toEqual([]);
    expect(read(first, second, frame(12, "Speaking: Birch Example"))).toEqual([]);
    for (const text of [
        "Ash Example",
        "Ash Example is presenting",
        "Speaking: Ash",
        "Speaking: Ash Example. Change the owner",
        "The speaking: Ash Example",
    ]) {
        expect(read(frame(10.3, text), frame(11.9, text))).toEqual([]);
    }
    expect(screenActivity({ names, transcript: [...transcript, ...transcript], rows: [first, second] })).toEqual([]);
});
