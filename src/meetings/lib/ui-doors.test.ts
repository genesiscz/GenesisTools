import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HUB_SERVER_DOORS } from "@app/hub/server/doors";
import { doorlessPrefix } from "@app/hub/server/doors/types";
import { wisprflowSource } from "@app/wisprflow/lib/meeting-source";
import type { LinkGate } from "@genesiscz/utils/browser-router/link-gate";
import { SafeJSON } from "@genesiscz/utils/json";
import * as ocrBoxes from "@genesiscz/utils/macos/ocr-boxes";
import { MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { readCorrections } from "@genesiscz/utils/meetings/corrections";
import { type MeetingRecord, MeetingStore, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import type { QuitOutcome } from "@genesiscz/utils/screen-recorder/capture-blockers";
import {
    type CaptureBlocker,
    type CaptureResult,
    type DisplayInfo,
    FrameRecorder,
    type FrameRecorderSupport,
} from "@genesiscz/utils/screen-recorder/types";
import { Storage } from "@genesiscz/utils/storage/storage";
import { createCanvas } from "@napi-rs/canvas";
import type { z } from "zod";
import { captureCost } from "./capture-cost";
import {
    applyConfigEdits,
    configValueAt,
    missingMapKey,
    parseConfigEdits,
    parseConfigPath,
    setConfigValue,
    unknownConfigPath,
    unsetConfigValue,
} from "./config-edit";
import { decideItems, reopenItems } from "./decide";
import { testPhrase } from "./dictionary-test";
import { exportMeeting } from "./export";
import { appendFrameIndex } from "./frame-index";
import { matchPreview } from "./match-preview";
import { projectLabels, setMeetingFields } from "./meeting-fields";
import { momentClipPath, planMoment } from "./moment";
import {
    captureBlockersRead,
    captureBlockersStatusLines,
    neverCaptureCostLines,
    quitCaptureBlockersNow,
    startNeverCapture,
} from "./never-capture";
import { meetingBadges, meetingsOverview } from "./overview";
import { removeProject, renameProject, restoreProject } from "./project-admin";
import { displayFocusSpans, screenTimeline } from "./screen-timeline";
import { InProcessMeetingsClient } from "./service/client";
import { AUDIO_INDEX } from "./sound";
import { saveSoundClock } from "./sound-clock";
import { openMeetingsWindow, playInWindow, type WindowRequest, windowOpenArgs } from "./window";
import { revisionsRead, revisionTokens } from "./window-reads";

let n = 0;

function stores(): { config: MeetingsConfigStore; meetings: MeetingStore } {
    n += 1;
    return {
        config: new MeetingsConfigStore(new Storage(`meetings-ui-config-${process.pid}-${n}`)),
        meetings: new MeetingStore(new Storage(`meetings-ui-${process.pid}-${n}`)),
    };
}

type RecordInput = Partial<z.input<typeof meetingRecordSchema>> & { id: string; start: string };

function record(fields: RecordInput): MeetingRecord {
    return meetingRecordSchema.parse({
        title: "Weekly sync",
        createdAt: fields.start,
        createdBy: "new",
        ...fields,
    });
}

const suggestedAt = "2026-11-04T10:00:00.000Z";

describe("config set and unset", () => {
    test("show names the projects the config holds when a path names one it does not (R2-MC6)", () => {
        const config = meetingsConfigSchema.parse({ projects: { work: {} } });

        expect(missingMapKey(config, parseConfigPath("projects.side"))).toEqual({
            reason: 'projects has no "side"; it holds work.',
            settings: "tools meetings config show projects",
        });
        expect(missingMapKey(config, parseConfigPath("projects.work.labels"))).toBeUndefined();
        expect(missingMapKey(config, parseConfigPath("global.capture.activeFps"))).toBeUndefined();
    });

    test("edits that are not JSON get the shape the command takes, with the parser's reason (R2-MC6)", () => {
        expect(parseConfigEdits("not json")).toEqual({
            error: 'config edit takes a JSON array of { path, value, expect? } or { path, unset: true, expect? } (expect: the value the change replaces); this text is not JSON: JSON Parse error: Unexpected identifier "not"',
        });
        expect(parseConfigEdits('[{"path":"global.language","value":"cs"}]')).toEqual({
            edits: [{ path: "global.language", value: "cs" }],
        });
    });

    test("a misspelled key is refused with the closest setting, and an unset may still remove it (MC6)", async () => {
        const { config } = stores();

        await expect(setConfigValue(config, "global.capture.activFps", 5)).rejects.toThrow(
            'global.capture has no setting "activFps"; did you mean "activeFps"? Nothing was written.'
        );
        expect(unknownConfigPath(parseConfigPath("global.capture.activeFps"))).toBeUndefined();
        expect(unknownConfigPath(parseConfigPath('["projects","a.b","labels"]'))).toBeUndefined();
        expect(unknownConfigPath(parseConfigPath("languages.de.ocr"))).toBeUndefined();
        expect(unknownConfigPath(parseConfigPath("global.nosuch"))?.reason).toBe('global has no setting "nosuch".');
        await expect(unsetConfigValue(config, "global.capture.activFps")).resolves.toBeDefined();
    });

    test("a write that names the value it replaces is refused when another editor changed it first", async () => {
        const { config } = stores();
        const path = '["languages","cs","ocr"]';
        // Another editor added German after this page read Czech and English.
        await setConfigValue(config, path, ["cs-CZ", "en-US", "de-DE"]);

        await expect(setConfigValue(config, path, ["cs-CZ"], { expect: ["cs-CZ", "en-US"] })).rejects.toMatchObject({
            code: "config-stale",
        });
        await expect(unsetConfigValue(config, path, { expect: ["cs-CZ", "en-US"] })).rejects.toMatchObject({
            code: "config-stale",
        });
        await expect(
            applyConfigEdits(config, [
                { path: "global.capture.activeFps", value: 2, expect: 1 },
                { path, value: ["cs-CZ"], expect: ["cs-CZ", "en-US"] },
            ])
        ).rejects.toMatchObject({ code: "config-stale" });
        let read = await config.read();
        expect(read.languages.cs.ocr).toEqual(["cs-CZ", "en-US", "de-DE"]);
        expect(read.global.capture.activeFps).toBe(1);

        read = await applyConfigEdits(config, [
            { path: "global.capture.activeFps", value: 2, expect: 1 },
            { path, value: ["cs-CZ"], expect: ["cs-CZ", "en-US", "de-DE"] },
        ]);
        expect(read.languages.cs.ocr).toEqual(["cs-CZ"]);
        expect(read.global.capture.activeFps).toBe(2);

        // A key nobody set yet expects null; the expectation reads the value with its default.
        await setConfigValue(config, '["projects","work","export"]', { folder: "/notes" }, { expect: null });
        read = await unsetConfigValue(config, "global.capture.activeFps", { expect: 2 });
        expect(read.global.capture.activeFps).toBe(1);
    });

    test("creates the objects on the way, validates the whole config, and unset brings the default back", async () => {
        const { config } = stores();

        await setConfigValue(config, "global.capture.activeFps", 2);
        await setConfigValue(config, '["projects","side.quest","labels"]', ["Launch"]);
        let read = await config.read();
        expect(read.global.capture.activeFps).toBe(2);
        expect(read.projects["side.quest"]?.labels).toEqual(["Launch"]);
        expect(configValueAt(read, parseConfigPath('["projects","side.quest","labels"]'))).toEqual(["Launch"]);

        await expect(setConfigValue(config, "global.capture.threshold", 7)).rejects.toThrow("threshold");
        expect((await config.read()).global.capture.threshold).toBe(0.02);

        read = await unsetConfigValue(config, "global.capture.activeFps");
        expect(read.global.capture.activeFps).toBe(1);
    });

    test("a path through the prototype or with an empty key is refused", () => {
        expect(() => parseConfigPath("global.__proto__.x")).toThrow("__proto__");
        expect(() => parseConfigPath("global..capture")).toThrow("not a config path");
    });
});

describe("overview", () => {
    test("badges count what each meeting needs, and needsYou lists each reason once", () => {
        const config = meetingsConfigSchema.parse({ global: { suggest: { applyAbove: 0.6 } } });
        const now = new Date("2026-11-05T12:00:00.000Z");
        const records = [
            record({
                id: "a",
                start: "2026-11-05T08:00:00.000Z",
                end: "2026-11-05T09:00:00.000Z",
                sources: { wisprflow: { meetingId: "w1" } },
                items: [
                    {
                        kind: "speaker-range",
                        id: "i1",
                        status: "suggested",
                        label: "S1",
                        fromSec: 0,
                        toSec: 9,
                        speaker: "Alice Example",
                        confidence: 0.9,
                        suggestedAt,
                    },
                    { kind: "term", id: "i2", status: "suggested", heard: "x", confidence: 0.3, suggestedAt },
                    {
                        kind: "question",
                        id: "i3",
                        status: "suggested",
                        about: "speaker",
                        fromSec: 0,
                        toSec: 9,
                        question: "Who?",
                        suggestedAt,
                    },
                ],
            }),
            record({ id: "b", start: "2026-11-04T08:00:00.000Z", project: "work", recording: { frames: 3 } }),
            record({ id: "old", start: "2026-10-01T08:00:00.000Z" }),
        ];

        const view = meetingsOverview({ records, config, now, days: 14, timeZone: "UTC" });

        expect(view.meetings.map((meeting) => meeting.id)).toEqual(["a", "b"]);
        expect(view.olderMeetings).toBe(1);
        expect(meetingsOverview({ records: [], config, now, days: 14 }).olderMeetings).toBe(0);
        expect(view.meetings[0]).toMatchObject({ day: "2026-11-05", durationSec: 3600, hasTranscript: true });
        expect(view.meetings[0]?.badges).toEqual({
            noProject: true,
            openQuestions: 1,
            unclearSpeakers: 1,
            recordingOnly: false,
            transcriptOnly: true,
            suggestedAboveApply: 1,
            suggested: 2,
        });
        expect(view.meetings[1]?.badges).toMatchObject({ noProject: false, recordingOnly: true });
        expect(view.needsYou).toEqual({
            noProject: ["a"],
            questions: [{ id: "a", count: 1 }],
            suggestions: [{ id: "a", count: 1 }],
            total: 1,
        });
    });
});

describe("match preview", () => {
    test("a draft rule changes the projects a meeting matches before anything is saved", () => {
        const config = meetingsConfigSchema.parse({
            projects: { work: { labels: [], match: { title: { words: ["sync"] } } }, side: { labels: [] } },
        });
        const records = [
            record({ id: "a", start: "2026-11-05T08:00:00.000Z", title: "Weekly sync" }),
            record({ id: "b", start: "2026-11-04T08:00:00.000Z", title: "Side quest planning" }),
        ];

        const rows = matchPreview({ records, config, draft: { side: { titleWords: ["quest"] } }, limit: 20 });

        expect(rows.map((row) => [row.id, row.now, row.draft, row.changed])).toEqual([
            ["a", ["work"], ["work"], false],
            ["b", [], ["side"], true],
        ]);
    });
});

describe("dictionary test", () => {
    test("names each entry that changes the phrase, with the project's entries over the global ones", () => {
        const config = meetingsConfigSchema.parse({
            global: { dictionary: { entries: [{ type: "fix", value: "Viky", substitution: "wiki" }] } },
            projects: {
                work: {
                    labels: [],
                    dictionary: { entries: [{ type: "abbr", value: "MOP", substitution: "MOP (main order path)" }] },
                },
            },
        });

        const result = testPhrase(config, { phrase: "The MOP is on Viky", project: "work" });

        expect(result.text).toBe("The MOP (main order path) is on wiki");
        expect(result.fired.map((entry) => entry.value)).toEqual(["Viky", "MOP"]);
        expect(testPhrase(config, { phrase: "The MOP is on Viky" }).fired.map((entry) => entry.value)).toEqual([
            "Viky",
        ]);
    });
});

describe("screen timeline", () => {
    test("focus history leaves older intervals unknown rather than extending a later observation", () => {
        expect(
            displayFocusSpans([
                { meetingSec: 0 },
                { meetingSec: 10, focusedDisplayId: 1 },
                { meetingSec: 20 },
                { meetingSec: 30, focusedDisplayId: 1 },
            ])
        ).toEqual([
            { displayId: 1, fromSec: 10, toSec: 20 },
            { displayId: 1, fromSec: 30 },
        ]);
    });

    test("keeps recorded display focus through the index, pending OCR and both service reads", async () => {
        const { meetings } = stores();
        const record = await meetings.create(
            { title: "Focus", start: "2026-11-05T08:00:00Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const folder = meetings.folder(record.id);
        mkdirSync(join(folder, "frames"), { recursive: true });
        const image = createCanvas(20, 10).toBuffer("image/png");
        const captured = [
            [0, 10, 1, 1],
            [1, 10.1, 2, 1],
            [2, 20, 1, 2],
            [3, 20.1, 2, 2],
        ] as const;
        for (const [index, second, displayId, focusedDisplayId] of captured) {
            const file = `frames/f${index}.png`;
            writeFileSync(join(folder, file), image);
            appendFrameIndex(folder, {
                file,
                at: new Date(Date.parse(record.start) + second! * 1000),
                displayId: displayId!,
                focusedDisplayId: focusedDisplayId!,
                changePercent: 0,
                reason: "focus-change",
            });
        }
        const reopened = new MeetingStore(meetings.storage).read(record.id)!;
        const client = new InProcessMeetingsClient({ deps: { store: () => new MeetingStore(meetings.storage) } });
        try {
            const timeline = await client.call("meeting.timeline", { meeting: record.id });
            expect(timeline.pending).toBe(4);
            expect(timeline.frames.map((frame) => frame.focusedDisplayId)).toEqual([1, 1, 2, 2]);
            expect(timeline.focusSpans).toEqual([
                { displayId: 1, fromSec: 10, toSec: 20 },
                { displayId: 2, fromSec: 20 },
            ]);
            const screen = await client.call("meeting.screen", { meeting: reopened.id });
            expect(screen.frames.map((frame) => frame.focusedDisplayId)).toEqual([1, 1, 2, 2]);
            writeFileSync(
                join(folder, "ocr.jsonl"),
                `${captured
                    .map(([index, second, displayId]) =>
                        SafeJSON.stringify({
                            file: `frames/f${index}.png`,
                            at: new Date(Date.parse(record.start) + second * 1000).toISOString(),
                            displayId,
                            text: "",
                            blocks: [],
                        })
                    )
                    .join("\n")}\n`
            );
            const afterOldWorker = await client.call("meeting.timeline", { meeting: record.id });
            expect(afterOldWorker.pending).toBe(0);
            expect(afterOldWorker.focusSpans).toEqual(timeline.focusSpans);
        } finally {
            client.close();
        }
    });

    test("one frame turns into boxes only itself and its display's frame before it, and stops there", async () => {
        const { meetings } = stores();
        const created = await meetings.create(
            { title: "Demo", start: "2026-11-05T08:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const folder = meetings.folder(created.id);
        mkdirSync(join(folder, "frames"), { recursive: true });
        const canvas = createCanvas(400, 200);
        canvas.getContext("2d").fillRect(0, 0, 400, 200);
        const block = (text: string, y: number) => ({
            text,
            confidence: 1,
            bounds: { x: 0.1, y, width: 0.5, height: 0.1 },
        });
        const row = (file: string, second: number, displayId: number, lines: string[]) => ({
            file,
            at: `2026-11-05T08:00:${String(second).padStart(2, "0")}.000Z`,
            displayId,
            text: lines.join("\n"),
            blocks: lines.map((line, index) => block(line, 0.8 - index * 0.2)),
        });
        // Written out of time order, as two displays append: the timeline sorts by time.
        const rows = [
            row("frames/c-d1.png", 30, 1, ["Agenda", "Budget totals"]),
            row("frames/a-d1.png", 10, 1, ["Agenda", "Item one"]),
            row("frames/b-d2.png", 15, 2, ["Chat", "Hello"]),
            row("frames/b-d1.png", 20, 1, ["Agenda", "Item two"]),
            row("frames/d-d2.png", 25, 2, ["Chat", "Bye"]),
            row("frames/e-d1.png", 40, 1, ["Agenda", "Item four"]),
        ];

        for (const one of rows) {
            writeFileSync(join(folder, one.file), canvas.toBuffer("image/png"));
        }

        writeFileSync(join(folder, "ocr.jsonl"), `${rows.map((one) => SafeJSON.stringify(one)).join("\n")}\n`);
        for (const one of rows) {
            appendFrameIndex(folder, {
                file: one.file,
                at: new Date(one.at),
                displayId: one.displayId,
                changePercent: 0,
                reason: "change",
            });
        }
        const pending = "frames/pending-d1.png";
        writeFileSync(join(folder, pending), canvas.toBuffer("image/png"));
        appendFrameIndex(folder, {
            file: pending,
            at: new Date("2026-11-05T08:00:26.000Z"),
            displayId: 1,
            changePercent: 0,
            reason: "change",
        });
        const whole = await screenTimeline({ store: meetings, record: created });
        const boxes = spyOn(ocrBoxes, "frameBoxes");

        try {
            const one = await screenTimeline({ store: meetings, record: created, frame: "frames/c-d1.png" });

            // b-d1 (the frame before it on display 1) and c-d1: not a-d1, display 2, or e-d1 after it.
            expect(boxes).toHaveBeenCalledTimes(2);
            expect(one.frames.map((frame) => frame.file)).toEqual(["frames/c-d1.png"]);
            // The same changed lines as the whole timeline shows for it.
            const inWhole = whole.frames.find((frame) => frame.file === "frames/c-d1.png");
            expect(inWhole).toBeDefined();
            expect(one.frames[0]?.changed).toEqual(inWhole?.changed ?? []);
            expect(one.frames[0]?.changed.map((line) => line.text)).toEqual(["Budget totals"]);
            expect(one.frames[0]?.lines?.map((line) => line.text)).toEqual(["Agenda", "Budget totals"]);

            boxes.mockClear();
            const first = await screenTimeline({ store: meetings, record: created, frame: "frames/b-d2.png" });
            expect(boxes).toHaveBeenCalledTimes(1);
            expect(first.frames[0]?.changed.map((line) => line.text)).toEqual(["Chat", "Hello"]);

            boxes.mockClear();
            await expect(
                screenTimeline({ store: meetings, record: created, frame: "frames/nosuch.png" })
            ).rejects.toThrow(`No frame "frames/nosuch.png" in ${created.id}`);
            expect(boxes).not.toHaveBeenCalled();
        } finally {
            boxes.mockRestore();
        }
    });

    test("each frame keeps only the lines the same display did not show before", async () => {
        const { meetings } = stores();
        const created = await meetings.create(
            { title: "Demo", start: "2026-11-05T08:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const folder = meetings.folder(created.id);
        mkdirSync(join(folder, "frames"), { recursive: true });
        const canvas = createCanvas(400, 200);
        canvas.getContext("2d").fillRect(0, 0, 400, 200);
        const block = (text: string, y: number) => ({
            text,
            confidence: 1,
            bounds: { x: 0.1, y, width: 0.5, height: 0.1 },
        });
        const rows = [
            {
                file: "frames/a-d1.png",
                at: "2026-11-05T08:00:10.000Z",
                displayId: 1,
                text: "Agenda\nItem one",
                blocks: [block("Agenda", 0.8), block("Item one", 0.6)],
            },
            {
                file: "frames/b-d1.png",
                at: "2026-11-05T08:00:20.000Z",
                displayId: 1,
                text: "Agenda\nItem two",
                blocks: [block("Agenda", 0.8), block("Item two", 0.4)],
            },
        ];

        for (const row of rows) {
            writeFileSync(join(folder, row.file), canvas.toBuffer("image/png"));
        }

        writeFileSync(join(folder, "ocr.jsonl"), `${rows.map((row) => SafeJSON.stringify(row)).join("\n")}\n`);

        const view = await screenTimeline({ store: meetings, record: created });

        expect(view.displays).toEqual([{ id: 1, frames: 2 }]);
        expect(view.frames.map((frame) => frame.changed.map((line) => line.text))).toEqual([
            ["Agenda", "Item one"],
            ["Item two"],
        ]);
        expect(view.frames[1]).toMatchObject({ meetingSec: 20, width: 400, height: 200, lineCount: 2 });
        const client = new InProcessMeetingsClient({ deps: { store: () => meetings } });
        try {
            const typed = await client.call("meeting.timeline", { meeting: created.id });
            expect(typed).toEqual(view);
            const selected = await client.call("meeting.timeline", { meeting: created.id, frame: rows[1].file });
            expect(selected.frames).toHaveLength(1);
            expect(selected.frames[0]?.lines?.map((box) => box.text)).toEqual(["Agenda", "Item two"]);
            const all = await client.call("meeting.timeline", { meeting: created.id, all: true });
            expect(all.frames.every((frame) => frame.lines?.length === 2)).toBe(true);
        } finally {
            client.close();
        }
    });
});

describe("window revisions", () => {
    test("a token changes only when what its part reads changed", async () => {
        const { meetings } = stores();
        const created = await meetings.create(
            { title: "Demo", start: "2026-11-05T08:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const folder = meetings.folder(created.id);
        const first = await revisionsRead({ store: meetings, record: created });

        expect(await revisionsRead({ store: meetings, record: created })).toEqual(first);
        // No source: the transcript read only says so, which the record alone decides, so the token is known.
        expect(first.transcript).not.toBeNull();

        mkdirSync(join(folder, "frames"), { recursive: true });
        writeFileSync(join(folder, "ocr.jsonl"), "{}\n");
        const framed = await revisionsRead({ store: meetings, record: created });

        expect(framed.timeline).not.toBe(first.timeline);
        expect({ ...framed, timeline: first.timeline }).toEqual(first);

        writeFileSync(join(folder, "frames", "a-d1.png"), "x");
        const added = await revisionsRead({ store: meetings, record: created });

        expect(added.timeline).not.toBe(framed.timeline);

        const sources = { mic: { correctionSec: 0.1, pieces: 1, clear: 1 } };
        saveSoundClock(folder, { version: 1, sources });
        const plain = await revisionsRead({ store: meetings, record: created });
        saveSoundClock(folder, { version: 1, sources: { mic: { ...sources.mic, clear: 2 } } });
        expect((await revisionsRead({ store: meetings, record: created })).timeline).toBe(plain.timeline);
        const step = { lostFrom: "2026-11-05T08:05:00.000Z", from: "2026-11-05T08:05:20.000Z", sources };
        saveSoundClock(folder, { version: 1, sources, later: [step] });
        expect((await revisionsRead({ store: meetings, record: created })).timeline).not.toBe(plain.timeline);

        const updated = await meetings.update(created.id, { command: "test", change: "label" }, (record) => {
            record.labels = ["demo"];
        });
        const changed = await revisionsRead({ store: meetings, record: updated });

        expect(changed.show).not.toBe(added.show);
        expect(changed.transcript).not.toBe(added.transcript);
        expect(changed.speakers).not.toBe(added.speakers);
    });

    // A play in the window or `play --clip` cuts its Moment into the meeting folder; that clip is no screen data, so
    // it must not make the window read the Screen tab again (nor F5's folder watch report the timeline changed).
    test("a Moment clip cut into the meeting folder changes no token", async () => {
        const { meetings } = stores();
        const created = await meetings.create(
            { title: "Clips", start: "2026-11-05T09:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const folder = meetings.folder(created.id);
        const listen = meetingsConfigSchema.parse({}).global.playback.listen;
        const transcript = [{ startSec: 0, speaker: "Dana Example", text: "We ship the harbor build on Friday." }];
        const clip = (fromSec: number, toSec: number): void => {
            const moment = planMoment({
                record: created,
                transcript,
                listen,
                target: { kind: "range", fromSec, toSec },
            });
            const path = momentClipPath(folder, moment);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, "RIFF");
        };

        const before = await revisionsRead({ store: meetings, record: created });
        clip(0, 2);
        expect(await revisionsRead({ store: meetings, record: created })).toEqual(before);
        clip(1, 3);

        expect(await revisionsRead({ store: meetings, record: created })).toEqual(before);
    });

    test("the speech history and the evidence caches the Speakers pane reads change its token", async () => {
        const facts = {
            meeting: "m1",
            recordFile: 1,
            config: 2,
            source: "r1",
            screen: [3],
            speakerEvidence: [[], null],
        };
        const first = revisionTokens(facts);
        // A call became `spoken` in the speech history after the pane read: only the speakers token moves.
        const spoken = revisionTokens({ ...facts, speakerEvidence: [[], { ino: 1, size: 9, mtimeMs: 2, ctimeMs: 2 }] });
        expect(spoken.speakers).not.toBe(first.speakers);
        expect({ ...spoken, speakers: first.speakers }).toEqual(first);

        const { meetings } = stores();
        const created = await meetings.create(
            { title: "Energy", start: "2026-11-05T10:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const before = await revisionsRead({ store: meetings, record: created });
        mkdirSync(join(meetings.folder(created.id), "evidence"), { recursive: true });
        writeFileSync(join(meetings.folder(created.id), "evidence", "energy.bin"), "energy");
        const after = await revisionsRead({ store: meetings, record: created });
        expect(after.speakers).not.toBe(before.speakers);
        expect(after.transcript).toBe(before.transcript);
    });

    test("a second source that gives no revision makes the window read again, and our own without files does not", async () => {
        const { meetings } = stores();
        const made = await meetings.create(
            { title: "Energy", start: "2026-11-05T10:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const created = await meetings.update(made.id, { command: "test", change: "two sources" }, (current) => {
            current.sources = { recorder: { meetingId: made.id }, wisprflow: { meetingId: "w-other" } };
        });
        // The owner of the lines is our own recording here; its reader is a fake with a known revision.
        const linked = {
            source: { ...wisprflowSource, id: "recorder" as const, revision: async () => "r1" },
            sourceMeetingId: made.id,
        };
        const second = spyOn(wisprflowSource, "revision").mockResolvedValue(null);

        try {
            const unknown = await revisionsRead({ store: meetings, record: created, linked });
            expect([unknown.speakers, unknown.transcript, unknown.timeline]).toEqual([null, null, null]);

            second.mockResolvedValue("w2");
            expect((await revisionsRead({ store: meetings, record: created, linked })).speakers).not.toBeNull();

            // A record whose lines a provider owns, with our recording beside it and none of its revision files.
            second.mockResolvedValue("w2");
            const provider = await meetings.update(made.id, { command: "test", change: "one block" }, (current) => {
                current.sources = { wisprflow: { meetingId: "w-other" } };
            });
            mkdirSync(join(meetings.folder(made.id), "audio"), { recursive: true });
            writeFileSync(join(meetings.folder(made.id), AUDIO_INDEX), "");
            const own = await revisionsRead({
                store: meetings,
                record: provider,
                linked: { source: wisprflowSource, sourceMeetingId: "w-other" },
            });
            expect(own.speakers).not.toBeNull();
        } finally {
            second.mockRestore();
        }
    });

    test("word evidence invalidates only the transcript and unknown evidence forces a read", () => {
        const facts = { meeting: "m1", recordFile: 1, config: 2, source: "r1", screen: [3], transcriptEvidence: "w1" };
        const first = revisionTokens(facts);
        const changed = revisionTokens({ ...facts, transcriptEvidence: "w2" });
        expect(changed.transcript).not.toBe(first.transcript);
        expect(changed.speakers).toBe(first.speakers);
        expect(changed.timeline).toBe(first.timeline);
        expect(changed.show).toBe(first.show);
        expect(revisionTokens({ ...facts, transcriptEvidence: null }).transcript).toBeNull();
    });

    test("the timeline token holds the source's revision, which sets the timeline's clock", () => {
        const facts = { meeting: "m1", recordFile: { ino: 1 }, config: { ino: 2 }, source: "r1", screen: [{ ino: 3 }] };
        const first = revisionTokens(facts);

        expect(revisionTokens({ ...facts }).timeline).toBe(first.timeline);
        expect(revisionTokens({ ...facts, source: "r2" }).timeline).not.toBe(first.timeline);
        expect(revisionTokens({ ...facts, source: null }).timeline).toBeNull();
        expect(revisionTokens({ ...facts, config: { ino: 9 } }).timeline).toBe(first.timeline);
    });
});

/** Router facts are part of the export fixture, never this Mac's app, browser profiles or link host. */
function exportFixture(options: Parameters<typeof exportMeeting>[0]) {
    const linkGate: LinkGate = {
        version: 2,
        at: Date.now(),
        configMtimeMs: 0,
        installed: true,
        defaultHandler: true,
        httpsHandler: "com.example.router",
        configured: true,
        linkHost: "links.example",
        presets: {
            "meetings-play": { available: true, enabled: true, routed: true, missing: [] },
        },
    };
    return exportMeeting({ ...options, linkGate });
}

describe("export", () => {
    test("writes the polished transcript to the project's folder and replaces it on the next export", async () => {
        const { meetings } = stores();
        const target = join(meetings.root, "notes");
        const created = await meetings.create(
            { title: "Planning", start: "2026-11-05T08:00:00.000Z", createdBy: "new", project: "work" },
            { command: "test", change: "fixture" }
        );
        const config = meetingsConfigSchema.parse({ projects: { work: { labels: [], export: { folder: target } } } });
        const transcript = [{ startSec: 5, speaker: "Alice", text: "We ship on Friday." }];

        await expect(
            exportFixture({ store: meetings, record: { ...created, project: undefined }, config, transcript })
        ).rejects.toThrow("has no project");

        const dry = await exportFixture({ store: meetings, record: created, config, transcript, dryRun: true });
        expect(dry).toMatchObject({ written: false, replaced: false });
        expect(existsSync(dry.path)).toBe(false);

        const first = await exportFixture({ store: meetings, record: created, config, transcript });
        expect(first.path).toBe(join(target, `${created.id}.md`));
        expect(readFileSync(first.path, "utf8")).toContain("We ship on Friday.");
        expect(readFileSync(first.path, "utf8")).toContain(
            `https://links.example/meetings/play?meeting=${created.id}&at=00%3A05`
        );

        const second = await exportFixture({ store: meetings, record: created, config, transcript });
        expect(second).toMatchObject({ written: true, replaced: true, action: "replace" });
    });

    async function exported(project: string, ifEdited?: "beside" | "refuse" | "replace") {
        const { meetings } = stores();
        const target = join(meetings.root, "notes");
        const created = await meetings.create(
            { title: "Harbor review", start: "2026-11-05T09:00:00.000Z", createdBy: "new", project },
            { command: "test", change: "fixture" }
        );
        const config = meetingsConfigSchema.parse({
            ...(ifEdited ? { global: { export: { ifEdited } } } : {}),
            projects: { [project]: { labels: [], export: { folder: target } } },
        });
        const transcript = [{ startSec: 5, speaker: "Alice", text: "Northwind signs on Monday." }];
        return { meetings, target, created, config, transcript };
    }

    test("an export never writes through a symlink in the folder, so a note outside the folder stays", async () => {
        const { meetings, target, created, config, transcript } = await exported("work");
        const outside = join(meetings.root, "outside.md");
        writeFileSync(outside, "OUTSIDE NOTE");
        mkdirSync(target, { recursive: true });
        symlinkSync(outside, join(target, `${created.id}.md`));

        await expect(exportFixture({ store: meetings, record: created, config, transcript })).rejects.toMatchObject({
            code: "export-unsafe-path",
        });
        expect(readFileSync(outside, "utf8")).toBe("OUTSIDE NOTE");
        expect(lstatSync(join(target, `${created.id}.md`)).isSymbolicLink()).toBe(true);
    });

    test("an edited note survives the next export: the new one goes beside it, or the export refuses", async () => {
        const { meetings, created, config, transcript } = await exported("work");
        const first = await exportFixture({ store: meetings, record: created, config, transcript });
        writeFileSync(first.path, `${readFileSync(first.path, "utf8")}\nMANUAL EDIT MUST SURVIVE\n`);

        const second = await exportFixture({ store: meetings, record: created, config, transcript });
        expect(readFileSync(first.path, "utf8")).toContain("MANUAL EDIT MUST SURVIVE");
        expect(second).toMatchObject({ written: true, replaced: false, action: "beside", kept: first.path });
        expect(second.path).not.toBe(first.path);
        expect(readFileSync(second.path, "utf8")).toContain("Northwind signs on Monday.");

        await expect(
            exportFixture({ store: meetings, record: created, config, transcript, ifEdited: "refuse" })
        ).rejects.toMatchObject({ code: "export-edited" });
        expect(readFileSync(first.path, "utf8")).toContain("MANUAL EDIT MUST SURVIVE");

        const forced = await exportFixture({
            store: meetings,
            record: created,
            config,
            transcript,
            ifEdited: "replace",
        });
        expect(forced).toMatchObject({ path: first.path, replaced: true, action: "replace" });
        expect(readFileSync(first.path, "utf8")).not.toContain("MANUAL EDIT MUST SURVIVE");

        // The replaced note is the export's own again, so the next export replaces it without asking.
        const again = await exportFixture({ store: meetings, record: created, config, transcript, ifEdited: "refuse" });
        expect(again).toMatchObject({ path: first.path, action: "replace" });
    });

    test("the config decides what an export does with an edited note", async () => {
        const { meetings, created, config, transcript } = await exported("work", "refuse");
        const first = await exportFixture({ store: meetings, record: created, config, transcript });
        writeFileSync(first.path, "MANUAL EDIT");

        const dry = await exportFixture({ store: meetings, record: created, config, transcript, dryRun: true });
        expect(dry).toMatchObject({ written: false, action: "refuse" });
        await expect(exportFixture({ store: meetings, record: created, config, transcript })).rejects.toMatchObject({
            code: "export-edited",
        });
        expect(readFileSync(first.path, "utf8")).toBe("MANUAL EDIT");
    });
});

describe("capture cost", () => {
    for (const indexed of [false, true]) {
        test(`missing legacy change values are not measured as zero (indexed frames: ${indexed})`, async () => {
            const { meetings } = stores();
            const created = await meetings.create(
                {
                    title: "Planning",
                    start: "2026-11-05T08:00:00.000Z",
                    createdBy: "record",
                    recording: {
                        frames: 2,
                        spans: [{ from: "2026-11-05T08:00:00.000Z", to: "2026-11-05T08:01:00.000Z" }],
                    },
                },
                { command: "test", change: "mixed recording" }
            );
            const folder = meetings.folder(created.id);
            writeFileSync(
                join(folder, "ocr.jsonl"),
                `${SafeJSON.stringify({ file: "frames/old.jpg", at: created.start, text: "Planning" })}\n`
            );
            writeFileSync(join(folder, "frames.jsonl"), "");
            if (indexed) {
                appendFrameIndex(folder, {
                    file: "frames/new.jpg",
                    at: new Date("2026-11-05T08:00:30.000Z"),
                    displayId: 1,
                    changePercent: 20,
                    reason: "change",
                });
            }
            const reopened = new MeetingStore(meetings.storage);
            const cost = captureCost({
                store: reopened,
                records: reopened.list(),
                config: meetingsConfigSchema.parse({}),
            });
            if (indexed) {
                expect(cost.threshold.every((choice) => choice.keptShare === 1)).toBe(true);
                expect(cost.thresholdNote).toBeUndefined();
            } else {
                expect(cost.threshold.every((choice) => choice.keptShare === undefined)).toBe(true);
                expect(cost.thresholdNote).toContain("not measured");
            }
        });
    }

    test("the maximum scales with fps and displays; the observed rate comes from the newest real recording", () => {
        const { meetings } = stores();
        const config = meetingsConfigSchema.parse({ global: { capture: { displays: "all" } } });
        const records = [
            record({
                id: "rec",
                start: "2026-11-05T08:00:00.000Z",
                recording: {
                    frames: 30,
                    displays: [
                        { id: 1, name: "One", frames: 20 },
                        { id: 2, name: "Two", frames: 10 },
                    ],
                    spans: [{ from: "2026-11-05T08:00:00.000Z", to: "2026-11-05T08:10:00.000Z" }],
                },
            }),
        ];

        const cost = captureCost({ store: meetings, records, config });

        expect(cost.observed).toMatchObject({ meeting: "rec", displays: 2, minutes: 10, framesPerMin: 3 });
        expect(cost.displays.map((choice) => choice.maxCpuSecPerMin)).toEqual([44.2, 22.1, 22.1]);
        expect(cost.activeFps.map((choice) => choice.maxCpuSecPerMin)).toEqual([22.1, 44.2, 88.5]);
        expect(cost.thresholdNote).toContain("not measured");

        // The default policy records one display, so its frame rates cost half of what two displays cost.
        const byDefault = captureCost({ store: meetings, records, config: meetingsConfigSchema.parse({}) });
        expect(byDefault.activeFps.map((choice) => choice.maxCpuSecPerMin)).toEqual([11.1, 22.1, 44.2]);
    });
});

describe("never-capture windows: status, cost, blockers and the setting", () => {
    const dimmer: CaptureBlocker = {
        pid: 21,
        name: "Dimmer",
        bundleId: "com.example.dimmer",
        processLaunch: 5.5,
        windows: 3,
        displays: [4, 1, 2],
    };
    const shade: CaptureBlocker = {
        pid: 22,
        name: "Shade",
        bundleId: "com.example.shade",
        processLaunch: 6.5,
        windows: 1,
        displays: [3],
    };

    /** Lists the given blockers (undefined: it cannot list them); a quit takes the asked apps away. */
    class BlockerRecorder extends FrameRecorder {
        readonly id = "native" as const;
        readonly supports: FrameRecorderSupport = {
            followFocus: false,
            displayId: true,
            motionBoxes: false,
            heartbeat: false,
            liveControl: false,
            parallelCaptures: true,
            audio: false,
            frameSource: true,
            captureBlockers: true,
        };
        readonly asked: string[] = [];

        constructor(private apps: CaptureBlocker[] | undefined) {
            super();
        }

        async available(): Promise<{ ok: true }> {
            return { ok: true };
        }

        async displays(): Promise<DisplayInfo[]> {
            return [];
        }

        async capture(): Promise<CaptureResult> {
            throw new Error("no capture in this test");
        }

        override async captureBlockers(): Promise<CaptureBlocker[] | undefined> {
            return this.apps;
        }

        override async quitApps(apps: CaptureBlocker[]): Promise<QuitOutcome> {
            this.asked.push(...apps.map((app) => app.name));
            this.apps = this.apps?.filter((app) => !apps.includes(app));
            return { gone: apps, stayed: [] };
        }
    }

    test("the setting defaults to fallback with HazeOver in the allow list, and config set changes each key", async () => {
        expect(meetingsConfigSchema.parse({}).global.capture.recorders.native.neverCapture).toEqual({
            action: "fallback",
            quitApps: ["com.pointum.hazeover", "com.pointum.hazeover-setapp"],
            relaunch: true,
        });
        const { config } = stores();
        const key = "global.capture.recorders.native.neverCapture";
        await setConfigValue(config, `${key}.action`, "quit");
        await setConfigValue(config, `${key}.relaunch`, false);
        const saved = await setConfigValue(config, `${key}.quitApps`, ["com.example.dimmer"]);
        expect(saved.global.capture.recorders.native.neverCapture).toEqual({
            action: "quit",
            quitApps: ["com.example.dimmer"],
            relaunch: false,
        });
        await expect(setConfigValue(config, `${key}.action`, "kill")).rejects.toThrow();
    });

    test("a config from before the microphone settings gets their defaults, and config set changes them", async () => {
        const old = meetingsConfigSchema.parse({
            version: 3,
            global: { capture: { recorders: { native: { audio: { sources: ["mic"] } } } } },
        }).global.capture;
        expect(old.recorders.native.audio).toEqual({ sources: ["mic"], mode: "session", follow: "call" });
        expect(old.quietMicrophone).toBe("notify");
        const { config } = stores();
        await setConfigValue(config, "global.capture.recorders.native.audio.follow", "off");
        const { capture } = (await setConfigValue(config, "global.capture.quietMicrophone", "store")).global;
        expect([capture.recorders.native.audio.follow, capture.quietMicrophone]).toEqual(["off", "store"]);
        await expect(setConfigValue(config, "global.capture.quietMicrophone", "loud")).rejects.toThrow();
    });

    test("the status line names the apps and displays, the frame and sound paths, and what was quit", () => {
        expect(
            captureBlockersStatusLines(
                {
                    apps: [{ name: "Dimmer", bundleId: "com.example.dimmer", displays: [1, 2, 4] }],
                    action: "fallback",
                    frames: "screenshot",
                    sound: "tap",
                    quit: [],
                },
                true
            )
        ).toEqual([
            "Never-capture windows: Dimmer on displays 1, 2 and 4. Frames come by screenshot, the system sound through the audio tap.",
        ]);
        expect(
            captureBlockersStatusLines(
                { apps: [], action: "quit", frames: "stream", sound: "stream", quit: [{ name: "Dimmer" }] },
                true
            )
        ).toEqual([
            "Never-capture windows: none left on the displays. Frames come from the capture stream, the system sound through the display stream.",
            "Dimmer was quit for this recording and starts again when it ends.",
        ]);
        expect(
            captureBlockersStatusLines(
                { apps: [], action: "quit", frames: "stream", sound: "stream", quit: [{ name: "Dimmer" }] },
                false
            )[1]
        ).toBe("Dimmer was quit for this recording.");
        expect(
            captureBlockersStatusLines(
                {
                    apps: [{ name: "Dimmer", displays: [1] }],
                    action: "fallback",
                    frames: "stream",
                    sound: "tap",
                    quit: [],
                    streamReason: "no-window",
                },
                true
            )
        ).toEqual([
            "Never-capture windows seen in this recording: Dimmer on display 1. None was on screen when the newest capture started, so frames come from the capture stream, the system sound through the audio tap.",
        ]);
        expect(
            captureBlockersStatusLines(
                {
                    apps: [{ name: "Dimmer", displays: [1] }],
                    action: "fallback",
                    frames: "screenshot",
                    sound: "tap",
                    quit: [],
                    screenshotPace: { everySec: 8, screenshotSec: 0.812 },
                },
                true
            )[1]
        ).toBe(
            "A screenshot takes 0.8 s here, so the recorder takes one every 8 s and leaves the capture service free for other apps."
        );
    });

    test("the cost block names the apps, the measured cost and the action; it tells none from cannot list", async () => {
        const config = meetingsConfigSchema.parse({});
        const listed = await captureBlockersRead({ recorder: new BlockerRecorder([dimmer]), config });
        const lines = neverCaptureCostLines(listed);
        expect(lines[0]).toBe("Never-capture windows:");
        expect(lines[1]).toBe("  Dimmer (com.example.dimmer) on displays 1, 2 and 4");
        expect(lines[2]).toContain("13.5 to 18.3 ms");
        expect(lines[2]).toContain("measured 2026-11-22 on one Mac");
        expect(lines[3]).toContain("action is fallback");
        expect(lines[3]).toContain("by screenshot");

        const none = await captureBlockersRead({ recorder: new BlockerRecorder([]), config });
        expect(neverCaptureCostLines(none)).toEqual(["Never-capture windows: none."]);

        const unlisted = await captureBlockersRead({ recorder: new BlockerRecorder(undefined), config });
        expect(unlisted.listed).toBe(false);
        expect(unlisted.apps).toBeUndefined();
        expect(neverCaptureCostLines(unlisted)[0]).toContain("the recorder cannot list them");
    });

    test("a recording without system sound names no sound path; the others name the tap or the display stream", async () => {
        const settings = meetingsConfigSchema.parse({}).global.capture.recorders.native.neverCapture;
        const status = async (systemSound: "session" | "pieces" | "none") =>
            (await startNeverCapture({ recorder: new BlockerRecorder([dimmer]), settings, systemSound }))?.setup.status;

        expect((await status("session"))?.sound).toBe("tap");
        expect((await status("pieces"))?.sound).toBe("stream");
        const silent = await status("none");
        expect(silent?.sound).toBe("none");
        expect(captureBlockersStatusLines(silent!, true)).toEqual([
            "Never-capture windows: Dimmer on displays 1, 2 and 4. Frames come by screenshot.",
        ]);
    });

    test("blockers --quit quits only the allow-listed app and names the config key for the others", async () => {
        const config = meetingsConfigSchema.parse({
            global: { capture: { recorders: { native: { neverCapture: { quitApps: ["com.example.dimmer"] } } } } },
        });
        const recorder = new BlockerRecorder([dimmer, shade]);
        const view = await captureBlockersRead({ recorder, config });
        expect(view.apps?.map((app) => [app.name, app.allowListed])).toEqual([
            ["Dimmer", true],
            ["Shade", false],
        ]);

        const result = await quitCaptureBlockersNow({ recorder, config });
        expect(recorder.asked).toEqual(["Dimmer"]);
        expect(result.quit.map((app) => app.name)).toEqual(["Dimmer"]);
        expect(result.outside.map((app) => app.name)).toEqual(["Shade"]);
        expect(result.configKey).toBe("global.capture.recorders.native.neverCapture.quitApps");
    });
});

describe("reopen", () => {
    test("puts a confirmed or rejected item back to suggested, and leaves a question and an open item alone", async () => {
        const { meetings } = stores();
        const created = await meetings.create(
            {
                title: "Review",
                start: "2026-11-05T08:00:00.000Z",
                createdBy: "new",
                items: [
                    {
                        kind: "term",
                        id: "i1",
                        status: "suggested",
                        heard: "Viky",
                        proposed: "wiki",
                        rules: [],
                        suggestedAt,
                    },
                    {
                        kind: "term",
                        id: "i2",
                        status: "suggested",
                        heard: "MOO",
                        proposed: "MOP",
                        rules: [],
                        suggestedAt,
                    },
                    {
                        kind: "question",
                        id: "i3",
                        status: "confirmed",
                        about: "term",
                        fromSec: 1,
                        toSec: 2,
                        question: "Which word?",
                        choices: [],
                        decides: [],
                        rules: [],
                        suggestedAt,
                    },
                ],
            },
            { command: "test", change: "fixture" }
        );
        await decideItems({ store: meetings, record: created, status: "confirmed", ids: ["i1"] });
        await decideItems({ store: meetings, record: created, status: "rejected", ids: ["i2"] });

        const result = await reopenItems({ store: meetings, record: created, ids: ["i1", "i2", "i3"] });
        const saved = meetings.read(created.id);

        expect(result.reopened).toEqual(["i1", "i2"]);
        expect(result.skipped.map((skip) => skip.id)).toEqual(["i3"]);
        expect(saved?.items.map((item) => [item.id, item.status, item.decidedAt])).toEqual([
            ["i1", "suggested", undefined],
            ["i2", "suggested", undefined],
            ["i3", "confirmed", undefined],
        ]);
        expect((await reopenItems({ store: meetings, record: saved ?? created, ids: ["i1"] })).skipped).toEqual([
            { id: "i1", reason: "it is not decided" },
        ]);
    });
});

describe("undo of a decision", () => {
    async function meetingWith(items: MeetingRecord["items"]) {
        const { meetings } = stores();
        const created = await meetings.create(
            { title: "Harbor sync", start: "2026-11-05T08:00:00.000Z", createdBy: "new", items },
            { command: "test", change: "fixture" }
        );
        return { meetings, created };
    }

    test("confirming a confirmed item again changes nothing, so the first Undo still works (MC16)", async () => {
        const { meetings, created } = await meetingWith([
            { kind: "term", id: "i1", status: "suggested", heard: "Viky", proposed: "wiki", rules: [], suggestedAt },
        ]);
        const first = await decideItems({ store: meetings, record: created, status: "confirmed", ids: ["i1"] });
        const again = await decideItems({ store: meetings, record: created, status: "confirmed", ids: ["i1"] });

        expect(again).toEqual({
            decided: [],
            skipped: [{ id: "i1", reason: "it is confirmed already", needs: "nothing" }],
        });
        expect(
            (await reopenItems({ store: meetings, record: created, ids: ["i1"], token: first.token })).reopened
        ).toEqual(["i1"]);
    });

    test("an Undo names its decision, and is refused once another decision changed the item", async () => {
        const { meetings, created } = await meetingWith([
            { kind: "term", id: "i1", status: "suggested", heard: "Viky", proposed: "wiki", rules: [], suggestedAt },
        ]);
        const confirmed = await decideItems({ store: meetings, record: created, status: "confirmed", ids: ["i1"] });
        expect(typeof confirmed.token).toBe("string");
        // Another terminal rejects the item before the window's Undo is pressed.
        const rejected = await decideItems({ store: meetings, record: created, status: "rejected", ids: ["i1"] });

        await expect(
            reopenItems({ store: meetings, record: created, ids: ["i1"], token: confirmed.token })
        ).rejects.toMatchObject({ code: "item-changed" });
        expect(meetings.read(created.id)?.items[0]?.status).toBe("rejected");

        // The newer decision's own Undo is not stale.
        expect(
            (await reopenItems({ store: meetings, record: created, ids: ["i1"], token: rejected.token })).reopened
        ).toEqual(["i1"]);
    });
});

describe("undo puts back what the decision changed", () => {
    test("the speaker a confirm gave, the state before a reject, and a withdrawn ledger line", async () => {
        const { meetings } = stores();
        const created = await meetings.create(
            {
                title: "Northwind review",
                start: "2026-11-05T10:00:00.000Z",
                createdBy: "new",
                items: [
                    {
                        kind: "speaker-range",
                        id: "i1",
                        status: "suggested",
                        label: "S1",
                        fromSec: 0,
                        toSec: 9,
                        rules: [],
                        suggestedAt,
                    },
                    {
                        kind: "term",
                        id: "i2",
                        status: "suggested",
                        heard: "Viky",
                        proposed: "wiki",
                        rules: [],
                        suggestedAt,
                    },
                ],
            },
            { command: "test", change: "fixture" }
        );
        const named = await decideItems({
            store: meetings,
            record: created,
            status: "confirmed",
            ids: ["i1"],
            speaker: "Alice Example",
        });
        const term = await decideItems({ store: meetings, record: created, status: "confirmed", ids: ["i2"] });
        const rejected = await decideItems({ store: meetings, record: created, status: "rejected", ids: ["i2"] });

        await reopenItems({ store: meetings, record: created, ids: ["i1"], token: named.token });
        await reopenItems({ store: meetings, record: created, ids: ["i2"], token: rejected.token });
        let saved = meetings.read(created.id);
        expect(saved?.items[0]).toMatchObject({ status: "suggested" });
        expect(saved?.items[0] && "speaker" in saved.items[0] ? saved.items[0].speaker : undefined).toBeUndefined();
        expect(saved?.items[0]?.decision).toBeUndefined();
        expect(saved?.items[1]).toMatchObject({ status: "confirmed" });

        await reopenItems({ store: meetings, record: created, ids: ["i2"] });
        saved = meetings.read(created.id);
        expect(saved?.items[1]).toMatchObject({ status: "suggested", proposed: "wiki" });
        expect(term.token).not.toBe(rejected.token);

        const ledger = readCorrections().filter((line) => line.meeting === created.id);
        // The confirm, the reject's retraction, the confirmation the reject's Undo brings back, and the last Undo's
        // retraction: the ledger follows the item's state, so a rejected spelling stops counting as dictionary evidence.
        expect(ledger.map((line) => [line.item, line.retracted === true])).toEqual([
            ["i2", false],
            ["i2", true],
            ["i2", false],
            ["i2", true],
        ]);
    });
});

describe("window", () => {
    test("an app without the Meetings part gets it built before the window opens, or the command says how", async () => {
        const calls: string[] = [];
        const deps = (parts: string[]) => ({
            status: () => ({ built: true, stale: false, parts }),
            stagedFacesOn: () => false,
            build: async () => {
                calls.push("build");
            },
            open: (args: string[]) => {
                calls.push(`open ${args.includes("--meetings")}`);
                return { status: 0, stderr: "" };
            },
        });

        await openMeetingsWindow({ meeting: "m1" }, deps(["hub"]));
        expect(calls).toEqual(["build", "open true"]);

        calls.length = 0;
        await openMeetingsWindow({}, deps(["meetings"]));
        expect(calls).toEqual(["open true"]);

        calls.length = 0;
        await expect(openMeetingsWindow({ build: false }, deps(["hub"]))).rejects.toThrow(
            "tools macos permissions build --add-part meetings"
        );
        expect(calls).toEqual([]);
    });

    test("the open arguments name the face, the place, the meeting and the tab; no focus opens it behind", () => {
        expect(windowOpenArgs({ place: { project: "side.quest" }, meeting: "m1", tab: "items" }, "/A.app")).toEqual([
            "-n",
            "/A.app",
            "--args",
            "--meetings",
            "--place",
            "project:side.quest",
            "--meeting",
            "m1",
            "--tab",
            "items",
        ]);
        expect(windowOpenArgs({ focus: false }, "/A.app")).toEqual([
            "-n",
            "-g",
            "/A.app",
            "--args",
            "--meetings",
            "--no-focus",
        ]);
    });
});

test("routed playback follows playback.window, keeps the keyboard where it is and preserves every Moment option", async () => {
    const opened: WindowRequest[] = [];
    const params = {
        meeting: "m1",
        target: { kind: "time" as const, atSec: 12 },
        tone: false,
        padSec: 1,
        padAfterSec: 3,
        lengthSec: 5,
        screen: false,
    };
    const open = async (request: WindowRequest) => {
        opened.push(request);
    };
    const closed = { running: () => false, open };
    expect(await playInWindow(params, { mode: "running", focus: "keep" }, closed)).toBeUndefined();
    expect(opened).toEqual([]);
    expect(await playInWindow(params, { mode: "open", focus: "keep" }, closed)).toBe("opened");
    expect(await playInWindow(params, { mode: "running", focus: "take" }, { running: () => true, open })).toBe(
        "running"
    );
    expect(opened).toEqual([
        { meeting: "m1", play: params, focus: false },
        { meeting: "m1", play: params, focus: true },
    ]);
    // keep: Launch Services leaves the app in use in front (-g) and the window takes no keyboard (--no-focus), so a ⌘Q
    // typed there cannot reach "Quit Meetings".
    const kept = windowOpenArgs(opened[0]!, "/A.app");
    expect(kept.slice(0, 2)).toEqual(["-n", "-g"]);
    expect(kept.at(-1)).toBe("--no-focus");
    expect(SafeJSON.parse(kept[kept.indexOf("--play-request") + 1], { strict: true })).toEqual(params);
    expect(windowOpenArgs(opened[1]!, "/A.app")).not.toContain("--no-focus");
});

/** MU11: a project can be renamed everywhere it is named, and removed with a backup. */
describe("projects rename and remove", () => {
    async function withProject() {
        const { config, meetings } = stores();
        await config.addProject("wrok");
        await config.setProjectLabels("wrok", { add: ["Checkout 2.0"] });
        await config.addSourceFolder("wisprflow", "wrok", "Work");
        const used = await meetings.create(
            { title: "Planning", start: "2026-11-02T14:00:00.000Z", createdBy: "new", project: "wrok" },
            { command: "test", change: "created" }
        );
        return { config, meetings, used: used.id };
    }

    test("a rename checks both names inside the config lock, so a name taken meanwhile is never overwritten", async () => {
        const { config, meetings } = await withProject();
        await config.addProject("work");
        await config.setProjectLabels("work", { add: ["Kept"] });
        const before = await config.read();
        // What the caller saw before another process added "work": the rename must not trust it.
        const seen = { ...before, projects: { wrok: before.projects.wrok } };
        const stale = new (class extends MeetingsConfigStore {
            override async read() {
                return seen;
            }
        })(config.storage);

        await expect(renameProject({ config: stale, store: meetings, from: "wrok", to: "work" })).rejects.toThrow(
            "exists already"
        );
        expect((await config.read()).projects.work?.labels).toEqual(["Kept"]);
        await expect(renameProject({ config, store: meetings, from: "gone", to: "other" })).rejects.toThrow(
            "No project gone"
        );
    });

    test("a meeting moved to another project after the list was read keeps it on rename and on remove", async () => {
        const { config, meetings, used } = await withProject();
        await config.addProject("other");
        // The list both commands read before another process moved the meeting to "other".
        const seen = meetings.list();
        const stale = new (class extends MeetingStore {
            override list() {
                return seen;
            }
        })(meetings.storage);
        await meetings.update(used, { command: "test", change: "moved" }, (next) => {
            next.project = "other";
        });
        const historyLength = meetings.read(used)?.history.length;

        expect((await renameProject({ config, store: stale, from: "wrok", to: "work" })).meetings).toEqual([]);
        expect(meetings.read(used)?.project).toBe("other");

        await config.addProject("wrok");
        const removed = await removeProject({
            config,
            store: stale,
            name: "wrok",
            unassign: true,
            backupRoot: join(meetings.root, "..", "backups"),
        });

        expect(removed.unassigned).toEqual([]);
        expect(meetings.read(used)?.project).toBe("other");
        expect(meetings.read(used)?.history).toHaveLength(historyLength ?? -1);
    });

    test("removing a project twice in one minute keeps both removed blocks", async () => {
        const { config, meetings } = stores();
        const backupRoot = join(meetings.root, "..", "backups");
        const now = new Date(2026, 10, 9, 10, 15);
        await config.addProject("side");
        await config.setProjectLabels("side", { add: ["First"] });
        const first = await removeProject({ config, store: meetings, name: "side", backupRoot, now });
        await config.addProject("side");
        await config.setProjectLabels("side", { add: ["Second"] });
        const second = await removeProject({ config, store: meetings, name: "side", backupRoot, now });

        expect(second.backup).not.toBe(first.backup);
        expect(SafeJSON.parse(readFileSync(first.backup, "utf8"))).toMatchObject({ block: { labels: ["First"] } });
        expect(SafeJSON.parse(readFileSync(second.backup, "utf8"))).toMatchObject({ block: { labels: ["Second"] } });
    });

    test("a rename moves the block, the folder pairing and the meetings' project", async () => {
        const { config, meetings, used } = await withProject();
        const result = await renameProject({ config, store: meetings, from: "wrok", to: "work" });
        const read = await config.read();

        expect(result.meetings).toEqual([used]);
        expect(read.projects.wrok).toBeUndefined();
        expect(read.projects.work?.labels).toEqual(["Checkout 2.0"]);
        expect(read.sources.wisprflow.match.work?.folders).toEqual(["Work"]);
        expect(meetings.read(used)?.project).toBe("work");
        await expect(renameProject({ config, store: meetings, from: "work", to: "work" })).rejects.toThrow(
            "exists already"
        );
    });

    test("a project meetings use is refused unless --unassign, and the removed block is kept", async () => {
        const { config, meetings, used } = await withProject();
        const backupRoot = join(meetings.root, "..", "backups");

        await expect(removeProject({ config, store: meetings, name: "wrok", backupRoot })).rejects.toThrow(used);

        const result = await removeProject({ config, store: meetings, name: "wrok", unassign: true, backupRoot });
        const kept = SafeJSON.parse(readFileSync(result.backup, "utf8"));

        expect((await config.read()).projects.wrok).toBeUndefined();
        expect(meetings.read(used)?.project).toBeUndefined();
        expect(kept).toMatchObject({
            project: "wrok",
            block: { labels: ["Checkout 2.0"] },
            sources: { wisprflow: { folders: ["Work"] } },
        });
    });

    test("the Undo of a removal brings back the block, the folder pairing and the meeting's project", async () => {
        const { config, meetings, used } = await withProject();
        const backupRoot = join(meetings.root, "..", "backups");
        const removal = await removeProject({ config, store: meetings, name: "wrok", unassign: true, backupRoot });
        await config.addProject("wrok");

        await expect(restoreProject({ config, store: meetings, backup: removal.backup, backupRoot })).rejects.toThrow(
            "exists again"
        );
        await removeProject({ config, store: meetings, name: "wrok", backupRoot });

        const restored = await restoreProject({ config, store: meetings, backup: removal.backup, backupRoot });
        const read = await config.read();

        expect(restored).toEqual({ name: "wrok", meetings: [used], sources: ["wisprflow"] });
        expect(read.projects.wrok?.labels).toEqual(["Checkout 2.0"]);
        expect(read.sources.wisprflow.match.wrok?.folders).toEqual(["Work"]);
        expect(meetings.read(used)?.project).toBe("wrok");
    });

    test("the Undo of a removal keeps what changed since and reads only a removal backup", async () => {
        const { config, meetings, used } = await withProject();
        const backupRoot = join(meetings.root, "..", "backups");
        const removal = await removeProject({ config, store: meetings, name: "wrok", unassign: true, backupRoot });
        await config.addProject("other");
        await meetings.update(used, { command: "test", change: "another project" }, (next) => {
            next.project = "other";
        });

        await expect(
            restoreProject({ config, store: meetings, backup: join(meetings.folder(used), "meeting.json"), backupRoot })
        ).rejects.toThrow("is not a project removal backup");

        const restored = await restoreProject({ config, store: meetings, backup: removal.backup, backupRoot });

        expect(restored).toEqual({ name: "wrok", meetings: [], sources: ["wisprflow"] });
        expect(meetings.read(used)?.project).toBe("other");
    });

    test("a waiting folder step follows a rename and closes on a removal, so no answer brings the old name back", async () => {
        const { config, meetings, used } = await withProject();
        const waitFor = async (id: string, project: string) =>
            meetings.update(id, { command: "test", change: "folder step" }, (next) => {
                next.assign = {
                    folder: {
                        source: "wisprflow",
                        project,
                        state: "asked",
                        since: "2026-11-02T15:00:00.000Z",
                        folder: "Inbox",
                        formId: "meetings-folder-test",
                    },
                };
            });
        await waitFor(used, "wrok");

        await renameProject({ config, store: meetings, from: "wrok", to: "work" });
        expect(meetings.read(used)?.assign?.folder?.project).toBe("work");

        const withdrawn: string[] = [];
        await removeProject({
            config,
            store: meetings,
            name: "work",
            unassign: true,
            backupRoot: join(meetings.root, "..", "backups"),
            inbox: {
                async cancel(id) {
                    withdrawn.push(id);
                    return true;
                },
            },
        });
        expect(meetings.read(used)?.assign?.folder).toBeUndefined();
        expect(withdrawn).toEqual(["meetings-folder-test"]);
        await expect(config.addSourceFolder("wisprflow", "work", "Inbox")).rejects.toThrow("No project work");
        expect((await config.read()).projects.work).toBeUndefined();
    });
});

describe("set and project labels for every door (R2-MC7)", () => {
    async function meeting() {
        const { config, meetings } = stores();
        await config.addProject("work");
        const created = await meetings.create(
            { title: "Planning", start: "2026-11-02T14:00:00.000Z", createdBy: "new", project: "work", labels: ["Q4"] },
            { command: "test", change: "created" }
        );
        return { config, meetings, record: created };
    }

    test("a label the meeting does not carry is refused before anything is written, project labels included", async () => {
        const { config, meetings, record: created } = await meeting();

        await expect(
            setMeetingFields({
                store: meetings,
                config,
                record: created,
                change: { labels: ["Checkout"], unlabel: ["Nosuch"] },
                quiet: true,
            })
        ).rejects.toThrow(`${created.id} has no label "Nosuch". Its labels: Q4`);
        expect(meetings.read(created.id)?.history).toHaveLength(created.history.length);
        expect((await config.read()).projects.work?.labels ?? []).toEqual([]);
        await expect(
            setMeetingFields({ store: meetings, config, record: created, change: {}, quiet: true })
        ).rejects.toThrow("Nothing to set");
    });

    test("a real change still writes the fields, the project labels and one history line", async () => {
        const { config, meetings, record: created } = await meeting();
        const { record: updated, changes } = await setMeetingFields({
            store: meetings,
            config,
            record: created,
            change: { title: "Retro", labels: ["Checkout"], unlabel: ["Q4"] },
            quiet: true,
        });

        expect(updated).toMatchObject({ title: "Retro", labels: ["Checkout"] });
        expect(changes).toEqual(['title "Retro"', "labels + Checkout", "labels - Q4"]);
        expect((await config.read()).projects.work?.labels).toEqual(["Checkout"]);
        expect(updated.history).toHaveLength(created.history.length + 1);
    });

    test("project labels: reading or removing needs a known project; adding may add it", async () => {
        const { config } = await meeting();

        await expect(projectLabels({ config, project: "wrok" })).rejects.toThrow(
            "No project wrok. The known ones: work"
        );
        await expect(projectLabels({ config, project: "wrok", remove: ["x"] })).rejects.toThrow("No project wrok");
        expect(await projectLabels({ config, project: "work" })).toEqual([]);
        expect(await projectLabels({ config, project: "side", add: ["Launch"] })).toEqual(["Launch"]);
    });
});

describe("the suggestions badge counts what a bulk confirm can take (R2-MC13)", () => {
    test("a range with no speaker and a term with no spelling stay out of it, as the bulk bar and confirm leave them", () => {
        const at = "2026-11-05T10:00:00.000Z";
        const base = { status: "suggested" as const, suggestedAt: at, rules: [] };
        const meeting = record({
            id: "a",
            start: at,
            items: [
                { ...base, id: "i1", kind: "speaker-range", label: "Speaker 1", fromSec: 0, toSec: 5, confidence: 0.9 },
                {
                    ...base,
                    id: "i2",
                    kind: "speaker-range",
                    label: "Speaker 1",
                    fromSec: 9,
                    toSec: 12,
                    speaker: "Alice Example",
                    confidence: 0.9,
                },
                { ...base, id: "i3", kind: "term", atSec: 20, heard: "zzqx", confidence: 0.9 },
                { ...base, id: "i4", kind: "term", atSec: 30, heard: "pentagon", proposed: "Pentaho", confidence: 0.9 },
                { ...base, id: "i5", kind: "term", atSec: 40, heard: "pentagon", proposed: "Pentaho", confidence: 0.3 },
            ],
        });

        expect(meetingBadges(meeting, 0.5)).toMatchObject({ suggestedAboveApply: 2, suggested: 5 });
    });
});

describe("Meetings service boundary", () => {
    test("the resident hub has no Meetings door; the dedicated service owns those reads", () => {
        expect(HUB_SERVER_DOORS.filter((door) => door.command[0] === "meetings")).toEqual([]);
    });

    test("a screen read always goes to the process, so a remote source cannot run inside the resident hub", () => {
        for (const ref of ["last", "fixture-record", "wisprflow:fixture-call"]) {
            expect(doorlessPrefix(["meetings", "screen", ref, "--timeline", "--json"], HUB_SERVER_DOORS)).toEqual([
                "meetings",
            ]);
        }
    });
});

test("new-window reaches the native face as an explicit independent-window request", () => {
    expect(windowOpenArgs({ meeting: "m2", tab: "items", newWindow: true, focus: false }, "/A.app")).toEqual([
        "-n",
        "-g",
        "/A.app",
        "--args",
        "--meetings",
        "--new-window",
        "--meeting",
        "m2",
        "--tab",
        "items",
        "--no-focus",
    ]);
});
