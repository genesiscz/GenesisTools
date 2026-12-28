import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importedStoreRoot } from "@app/wisprflow/lib/imported";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { channelEnergy } from "@genesiscz/utils/meetings/energy";
import { type MeetingItem, type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { Storage } from "@genesiscz/utils/storage/storage";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { finishMeeting } from "./finish";
import { LineMoves, NO_ITEMS_MOVED } from "./line-moves";
import { ffmpegPlacer, type PlacedSoundEncoder, repairLines as repair } from "./line-repair";
import { ndjsonText, readNdjson } from "./ndjson-lines";
import { hasLinesElsewhere, readSourceCopy, saveSourceCopy } from "./source-copy";
import { meetingSources } from "./source-report-read";
import { linkedSource, localMeetingTranscript } from "./sources";
import { GUEST, HOST, LOSS, shortFile } from "./testing/short-file";

const START = "2026-02-02T10:00:00.000Z";
const { asSaid, refined, live } = shortFile();
/** The copy that the engine kept before it knew this fault: the live lines after the last final one stand there again. */
const lastFinal = refined.at(-1)!.startSec;
const kept: TranscriptEntry[] = [
    ...refined,
    ...live
        .filter((line) => line.startRecordingMs! / 1000 > lastFinal + 1)
        .map((line) => ({
            id: line.id,
            startSec: Math.floor(line.startRecordingMs! / 1000),
            speakerId: 1,
            speaker: "Me",
            text: line.text!,
        })),
];
const at = (transcript: readonly TranscriptEntry[], id: string) => transcript.findIndex((line) => line.id === id);

/** A meeting that the source app of another Mac recorded: the same reader, without an account. */
function importMeeting(id: string, transcript: TranscriptEntry[], liveLines = live): void {
    const folder = join(importedStoreRoot(), id);
    mkdirSync(folder, { recursive: true });
    const meeting = {
        id,
        title: "Planning",
        start: START,
        end: "2026-02-02T10:15:00.000Z",
        hasTranscript: true,
        folders: [],
        summary: "",
        notes: "",
        participants: [
            { speakerId: 1, name: HOST, origin: "self", isSelf: true },
            { speakerId: 2, name: GUEST, origin: "llm" },
        ],
        transcript,
    };
    writeFileSync(join(folder, "meeting.json"), SafeJSON.stringify({ source: "local", meeting, calendar: null }));
    writeFileSync(join(folder, "live.ndjson"), ndjsonText(liveLines));
}

let count = 0;

/** Each test has a meeting of the same name and minute, so each gets backups of its own. */
const repairLines = (options: Parameters<typeof repair>[0]) =>
    repair({ backupRoot: join(options.store.root, "..", `backups-${count}`), ...options });

async function savedMeeting(options: { items?: MeetingItem[]; transcript?: TranscriptEntry[] } = {}) {
    const store = new MeetingStore(new Storage(`line-repair-${process.pid}-${count++}`));
    const sourceMeetingId = `short-file-${count}`;
    importMeeting(sourceMeetingId, options.transcript ?? refined);
    const record = await store.create(
        {
            title: "Planning",
            start: START,
            end: "2026-02-02T10:15:00.000Z",
            createdBy: "new",
            sources: { wisprflow: { meetingId: sourceMeetingId } },
        },
        { command: "new", change: "created" }
    );
    const ref = { sourceId: "wisprflow", sourceMeetingId };
    saveSourceCopy(store.folder(record.id), "meeting", ref, {
        sourceMeetingId,
        title: "Planning",
        start: START,
        participants: [],
        speakers: [],
        folders: [],
        transcript: options.transcript ?? kept,
    });
    const saved = await store.update(record.id, { command: "test", change: "items" }, (current) => {
        current.items = options.items ?? [];
    });
    return { store, record: saved, ref, folder: store.folder(record.id) };
}

const range = (id: string, label: string, fromSec: number, toSec: number, more: object = {}): MeetingItem => ({
    kind: "speaker-range",
    id,
    label,
    fromSec,
    toSec,
    speaker: "Kim Vale",
    status: "confirmed",
    rules: [],
    suggestedAt: START,
    ...more,
});

/** The ids of the lines that a range names. */
function named(item: MeetingItem | undefined, transcript: readonly TranscriptEntry[]): string[] {
    if (item?.kind !== "speaker-range") {
        return [];
    }

    return transcript.flatMap(({ id, startSec, speaker }) =>
        speaker === item.label && startSec! >= item.fromSec && startSec! <= item.toSec ? [id!] : []
    );
}

const fakeEncoder: PlacedSoundEncoder = async ({ outPath, ...asked }) => {
    writeFileSync(outPath, SafeJSON.stringify(asked));
};

describe("a source that wrote the lines of one side on the clock of a file with lost sound", () => {
    test("an answer stays on its words: the item, its line number, the journal and the hand-made assignment move", async () => {
        const owner = range("i1", HOST, 400, 400, { evidence: { transcriptLine: at(kept, "mic-600") } });
        const guest = range("i2", GUEST, 505, 505, { evidence: { transcriptLine: at(kept, "call-505") } });
        const word: MeetingItem = {
            kind: "term",
            id: "i3",
            atSec: 410,
            heard: asSaid[at(asSaid, "mic-610")]!.text.split(" ")[2]!,
            proposed: "Harbor",
            scope: "line",
            status: "confirmed",
            rules: [],
            suggestedAt: START,
        };
        const { store, record, ref, folder } = await savedMeeting({ items: [owner, guest, word] });
        const entry = {
            token: "t1",
            at: START,
            meeting: record.id,
            actor: { kind: "person" },
            action: { kind: "confirm" },
            decided: ["i1"],
            changes: [{ id: "i1", before: { ...owner, status: "suggested" }, after: owner }],
        };
        writeFileSync(join(folder, "decisions.ndjson"), ndjsonText([entry]));
        await store.update(record.id, { command: "test", change: "assign" }, (current) => {
            current.speakers.assignments = [
                { id: "a1", label: HOST, fromSec: 420, toSec: 420, person: "Kim Vale", at: START },
            ];
        });

        // Until both move, every reader has the lines that the items name.
        const current = store.read(record.id)!;
        const before = await (await linkedSource(current, store)).source.load(ref.sourceMeetingId);
        expect(before.transcript).toEqual(kept);
        expect(before.heldLineShifts).toEqual([
            { channel: "mic", fromSec: LOSS.fromSec, toSec: 690, shiftSec: LOSS.shiftSec, lines: 40 },
        ]);
        expect(await localMeetingTranscript(current, store)).toEqual(kept);

        const preview = await repairLines({ store, records: [current] });
        expect(preview.meetings[0]).toMatchObject({
            lines: true,
            sound: false,
            repeated: kept.length - refined.length,
        });
        expect(store.read(record.id)).toEqual(current);

        const { meetings, skipped } = await repairLines({ store, records: [current], apply: true });
        expect(skipped).toEqual([]);
        expect(meetings[0]!.items).toEqual({ moved: 4, split: 0, dropped: 0, unplaced: 0 });
        const after = store.read(record.id)!;
        const lines = await localMeetingTranscript(after, store);
        expect(lines).toEqual(asSaid);
        expect(after.items[0]).toMatchObject({
            fromSec: 600,
            toSec: 600,
            evidence: { transcriptLine: at(asSaid, "mic-600") },
        });
        // The guest's line kept its time, and other lines moved past it.
        expect(after.items[1]).toMatchObject({
            fromSec: 505,
            evidence: { transcriptLine: at(asSaid, "call-505") },
        });
        expect(after.items[2]).toMatchObject({ atSec: 610 });
        expect(after.speakers.assignments).toMatchObject([{ id: "a1", fromSec: 620, toSec: 620 }]);
        expect(readNdjson(join(folder, "decisions.ndjson"))).toMatchObject([
            { changes: [{ before: { fromSec: 600 }, after: after.items[0] }] },
        ]);
        expect(existsSync(join(meetings[0]!.backup!, "meeting.json"))).toBe(true);

        // Without its live lines the source gives the old times again. The lines of the record stay where they are.
        const { source } = await linkedSource(after, store);
        importMeeting(ref.sourceMeetingId, [...refined, { id: "new", startSec: 899, speaker: GUEST, text: "bye" }], []);
        expect((await source.load(ref.sourceMeetingId)).transcript).toEqual(asSaid);
        expect(await localMeetingTranscript(after, store)).toEqual(asSaid);
        expect(await repairLines({ store, records: [after], apply: true })).toMatchObject({ meetings: [], checked: 1 });
    });

    test("a range that named lines on both sides of the loss names the same lines, one item for each", async () => {
        const both = range("i1", HOST, 280, 320);
        const { store, record } = await savedMeeting({ items: [both] });
        expect(named(both, kept)).toEqual(["mic-280", "mic-290", "mic-500", "mic-510", "mic-520"]);

        await repairLines({ store, records: [record], apply: true });
        const { items } = store.read(record.id)!;
        expect(items.flatMap((item) => named(item, asSaid)).sort()).toEqual(named(both, kept).sort());
        expect(new Set(items.map(({ id }) => id)).size).toBe(5);
    });

    test("an answer on the second copy of a line goes to the line, and a guess there goes away", async () => {
        const items = [range("i1", "Me", 800, 800), range("i2", "Me", 810, 810, { status: "suggested" })];
        const { store, record } = await savedMeeting({ items });
        const { meetings } = await repairLines({ store, records: [record], apply: true });
        expect(meetings[0]!.items).toEqual({ moved: 1, split: 0, dropped: 1, unplaced: 0 });
        expect(store.read(record.id)!.items.map((item) => named(item, asSaid))).toEqual([["mic-800"]]);
    });

    test("the sound of the lost side goes with its lines, and the source's own file stays", async () => {
        const { store, record, folder, ref } = await savedMeeting();
        const first = "a".repeat(64);
        const path = join(folder, "source-audio", `${first}.ogg`);
        mkdirSync(join(folder, "source-audio"), { recursive: true });
        writeFileSync(path, "sound");
        mkdirSync(join(folder, "evidence"), { recursive: true });
        writeFileSync(join(folder, "evidence", "echo.json"), "{}");
        const withSound: MeetingRecord = await store.update(
            record.id,
            { command: "test", change: "sound" },
            (current) => {
                current.audio = {
                    sources: {
                        wisprflow: {
                            sourceMeetingId: ref.sourceMeetingId,
                            path,
                            sha256: first,
                            bytes: 5,
                            savedAt: START,
                        },
                    },
                };
            }
        );
        await repairLines({
            store,
            records: [withSound],
            apply: true,
            encode: fakeEncoder,
            probe: async () => ({ durationSec: 890 }),
        });
        const audio = store.read(record.id)!.audio!.sources.wisprflow!;
        expect(audio.placed).toMatchObject({ fromSha256: first, shifts: [{ channel: "mic", shiftSec: 200 }] });
        expect(SafeJSON.parse(readFileSync(audio.path, "utf8"))).toEqual({
            inPath: path,
            shifts: [{ channel: 0, cutSec: LOSS.fromSec - 1, shiftSec: 200 }],
            lengthSec: 895,
        });
        expect(existsSync(path)).toBe(true);
        expect(existsSync(join(folder, "evidence", "echo.json"))).toBe(false);
    });

    test("a retry of a finish answers from its receipt and moves no line", async () => {
        const { store, record } = await savedMeeting({ items: [range("i1", HOST, 400, 400)] });
        const intent = randomUUID();
        const receipts = join(store.root, ".finish");
        mkdirSync(receipts, { recursive: true });
        writeFileSync(join(receipts, `${sha256Json(intent)}.json`), "{}");

        await finishMeeting({ ref: record.id, intent }, { store }).catch(() => undefined);

        expect(store.read(record.id)!.items).toEqual(record.items);
    });

    test("the report says that the lines stand early, then that they moved", async () => {
        const { store, record } = await savedMeeting();
        const words = async () => {
            const report = await meetingSources({
                store,
                record: store.read(record.id)!,
                config: await new MeetingsConfigStore(store.storage).read(),
            });
            return report.sources[0]!.facts.find(({ fact }) => fact === "words");
        };
        expect(await words()).toMatchObject({
            state: "part",
            text: expect.stringContaining("40 lines of the microphone stand 3 minutes before they were said"),
        });
        await repairLines({ store, records: [record], apply: true });
        expect(await words()).toMatchObject({
            state: "whole",
            text: expect.stringContaining("stand where they were said"),
        });
    });

    test("a meeting on the right clock is not touched", async () => {
        const { store, record, folder, ref } = await savedMeeting({ transcript: asSaid });
        const before = readFileSync(join(folder, "meeting.json"), "utf8");
        const result = await repairLines({ store, records: [record], apply: true });
        expect(result).toEqual({ checked: 1, meetings: [], skipped: [], applied: false });
        expect(readFileSync(join(folder, "meeting.json"), "utf8")).toBe(before);
        expect(readSourceCopy(folder, "meeting", ref)!.value.transcript).toEqual(asSaid);
    });
});

const entry = (id: string | undefined, startSec: number, speaker: string, text: string): TranscriptEntry => ({
    ...(id ? { id } : {}),
    startSec,
    speakerId: speaker === HOST ? 1 : 2,
    speaker,
    text,
});

describe("the way from the old lines to the new ones", () => {
    test("a range that the move would split keeps its place in the journal, and counts as unplaced only", () => {
        const before = [entry("a", 100, HOST, "one"), entry("b", 110, HOST, "two")];
        const moves = new LineMoves(before, [before[0]!, entry("b", 300, HOST, "two")]);
        const counts = { ...NO_ITEMS_MOVED };
        const assignment = { id: "a1", label: HOST, fromSec: 100, toSec: 110, person: "Kim Vale", at: START };
        const change = { id: "a1", before: assignment, after: assignment };

        expect(moves.journalEntry({ assignments: [change] }, counts)).toMatchObject({ assignments: [change] });
        expect(counts).toEqual({ ...NO_ITEMS_MOVED, unplaced: 2 });
    });

    test("a term without a time of its own moves the lines that it names", () => {
        const before = [entry("a", 400, HOST, "one")];
        const moves = new LineMoves(before, [entry("a", 600, HOST, "one")]);
        const term: MeetingItem = {
            kind: "term",
            id: "i1",
            heard: "one",
            proposed: "won",
            scope: "everywhere",
            status: "confirmed",
            rules: [],
            suggestedAt: START,
            reach: { lines: [{ atSec: 400, line: 0 }] },
            evidence: { examples: [{ atSec: 400 }] },
        };

        expect(moves.items([term]).items[0]).toMatchObject({
            reach: { lines: [{ atSec: 600, line: 0 }] },
            evidence: { examples: [{ atSec: 600 }] },
        });
    });

    test("a label item on a repeated line takes the label of the final line that holds its words", () => {
        const moves = new LineMoves(
            [entry("live", 800, "Me", "see you then")],
            [entry("final", 800, HOST, "see you then")]
        );
        const marked: MeetingItem = {
            kind: "label",
            id: "i1",
            label: "Me",
            fromSec: 800,
            toSec: 800,
            meaningless: true,
            status: "confirmed",
            rules: [],
            suggestedAt: START,
        };

        expect(moves.items([marked]).items[0]).toMatchObject({ label: HOST });
    });

    test("a repeated short line goes to the nearest final line, not to the first one with its words", () => {
        const moves = new LineMoves(
            [entry("live", 800, "Me", "yes")],
            [entry("other", 795, GUEST, "yes"), entry("own", 800, HOST, "yes")]
        );

        expect(moves.items([range("i1", "Me", 800, 800)]).items[0]).toMatchObject({ label: HOST, fromSec: 800 });
    });

    test("a question holds its clip when the two move by different amounts", () => {
        const before = [entry("a", 400, HOST, "one"), entry("b", 405, HOST, "two")];
        const moves = new LineMoves(before, [entry("b", 405, HOST, "two"), entry("a", 600, HOST, "one")]);
        const question: MeetingItem = {
            kind: "question",
            id: "i1",
            about: "speaker",
            choices: [],
            fromSec: 400,
            toSec: 405,
            question: "Who says this?",
            decides: [],
            status: "suggested",
            rules: [],
            suggestedAt: START,
            clip: { fromSec: 400, toSec: 405 },
        };
        const [next] = moves.items([question]).items;

        expect(next).toMatchObject({ clip: { fromSec: 600, toSec: 605 }, fromSec: 405, toSec: 605 });
    });

    test("lines without an id are known by their speaker and words", () => {
        const before = [entry(undefined, 400, HOST, "the plan"), entry(undefined, 505, GUEST, "fine")];
        const after = [entry(undefined, 505, GUEST, "fine"), entry(undefined, 600, HOST, "the plan")];

        expect(hasLinesElsewhere(before, after)).toBe(true);
        expect(hasLinesElsewhere(before, before)).toBe(false);
        expect(new LineMoves(before, after).items([range("i1", HOST, 400, 400)]).items[0]).toMatchObject({
            fromSec: 600,
        });
    });
});

describe.skipIf(!Bun.which("ffmpeg"))("the sound file with the lost side in its place", () => {
    const folder = join(importedStoreRoot(), "placed-sound");
    const inPath = join(folder, "in.wav");
    const outPath = join(folder, "out.ogg");

    beforeAll(async () => {
        mkdirSync(folder, { recursive: true });
        const tone = (hz: number, from: number, to: number) => `sin(2*PI*${hz}*t)*0.5*between(t,${from},${to})`;
        // Left: a tone at 2 s and one at 6 s, after the loss. Right: one tone at 8 s.
        const left = `${tone(440, 2, 3)}+${tone(440, 6, 7)}`;
        await Bun.$`ffmpeg -y -v error -f lavfi -i ${`aevalsrc='${left}|${tone(600, 8, 9)}':s=48000:d=12`} ${inPath}`.quiet();
    });

    test("one channel moves after the cut, with silence before it, and the other stays", async () => {
        await ffmpegPlacer({ inPath, outPath, shifts: [{ channel: 0, cutSec: 5, shiftSec: 4 }], lengthSec: 12 });
        const energy = (await channelEnergy(outPath, join(folder, "energy.bin")))!;
        const loud = (channel: Float32Array) =>
            [...channel].flatMap((level, block) => (level > 1000 && block % 10 === 5 ? [Math.floor(block / 10)] : []));
        expect(loud(energy.left)).toEqual([2, 10]);
        expect(loud(energy.right)).toEqual([8]);
        expect(Math.round(energy.left.length / 10)).toBe(12);
    });

    test("an encoder that does not finish in time is stopped", async () => {
        await expect(
            ffmpegPlacer({
                inPath,
                outPath,
                shifts: [{ channel: 0, cutSec: 5, shiftSec: 4 }],
                lengthSec: 3_600,
                deadlineMs: 1,
            })
        ).rejects.toThrow("did not put the sound in its place");
    });
});
