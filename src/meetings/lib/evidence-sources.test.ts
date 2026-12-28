import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence, MeetingSourceId, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { Storage } from "@genesiscz/utils/storage/storage";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { duplicateMeeting } from "./duplicate";
import { combinedEvidence, type SourceEvidence } from "./evidence-sources";
import { linkSource } from "./link";
import { mergeMeetings } from "./merge";
import { OpenedMeeting } from "./opened-meeting";
import { OWN_CHANNELS_FILE } from "./own-recording/files";
import * as ownReadings from "./own-recording/readings";
import { ownRecordingSource } from "./own-recording/source";
import { saveSoundClock } from "./sound-clock";
import { readSourceCopy } from "./source-copy";
import { describeSources, type ReportedSource } from "./source-report";
import { meetingSources } from "./source-report-read";
import { type LinkedSource, linkedSource, linkedSources, sourceRefOf, sourceRefsOf } from "./sources";
import { hasSourceAudioToWatch } from "./watch";

const WISPR_FIRST: Record<"channels" | "speaking", readonly MeetingSourceId[]> = {
    channels: ["wisprflow", "recorder"],
    speaking: ["wisprflow", "recorder"],
};
const RECORDER_FIRST: typeof WISPR_FIRST = {
    channels: ["recorder", "wisprflow"],
    speaking: ["recorder", "wisprflow"],
};

function part(source: MeetingSourceId, evidence: Partial<MeetingEvidence>): SourceEvidence {
    return { source, evidence: { segments: [], speaking: [], files: [], ...evidence } };
}

const heard = (startSec: number, endSec: number, channel: "mic" | "system") => ({ startSec, endSec, channel });

describe("combinedEvidence", () => {
    test("one part, or a second part that gives nothing, is the same object", () => {
        const wispr = part("wisprflow", {
            segments: [heard(0, 5, "mic")],
            speaking: [
                { tSec: 0, speaking: ["Alice Example"] },
                { tSec: 5, speaking: [], speakingUnknown: true, reason: "no-window" },
            ],
        });
        const nothing = part("recorder", { coverage: { channels: [], speaking: [] } });

        expect(combinedEvidence([], WISPR_FIRST)).toBeNull();
        expect(combinedEvidence([wispr], RECORDER_FIRST)).toBe(wispr.evidence);
        expect(combinedEvidence([wispr, nothing], WISPR_FIRST)).toBe(wispr.evidence);
        expect(combinedEvidence([wispr, nothing], RECORDER_FIRST)).toBe(wispr.evidence);
    });

    test("a source that covers the whole meeting is never added to, so no moment counts twice", () => {
        const speaking = [0, 5, 10, 15].map((tSec) => ({ tSec, speaking: ["Bob Example"] }));
        const wispr = part("wisprflow", { segments: [heard(0, 20, "system")], speaking });
        const own = part("recorder", {
            segments: [heard(0, 20, "system")],
            speaking,
            coverage: { channels: [{ fromSec: 0, toSec: 20 }], speaking: [{ fromSec: 0, toSec: 20 }] },
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);

        expect(both).toBe(wispr.evidence);
        const [line] = lineEvidence([{ speaker: "Speaker 1", startSec: 2, endSec: 18, text: "Hello." }], both!);
        expect(line?.speaking).toEqual({ "Bob Example": 4 });
    });

    test("the preferred source answers inside its spans and the next one fills both sides of each gap", () => {
        const own = part("recorder", {
            segments: [heard(10, 20, "mic"), heard(40, 45, "system")],
            coverage: {
                channels: [
                    { fromSec: 10, toSec: 30 },
                    { fromSec: 40, toSec: 50 },
                ],
            },
        });
        const wispr = part("wisprflow", { segments: [heard(5, 12, "system"), heard(25, 42, "mic")] });
        const both = combinedEvidence([wispr, own], RECORDER_FIRST);

        expect(both?.segments).toEqual([
            heard(5, 10, "system"),
            heard(10, 20, "mic"),
            heard(30, 40, "mic"),
            heard(40, 45, "system"),
        ]);
        expect(both?.origins?.channels).toEqual([
            { fromSec: 0, toSec: 10, source: "wisprflow" },
            { fromSec: 10, toSec: 30, source: "recorder" },
            { fromSec: 30, toSec: 40, source: "wisprflow" },
            { fromSec: 40, toSec: 50, source: "recorder" },
        ]);
        expect(both?.coverage?.channels).toBeUndefined();
    });

    test("a failed reading is a gap: the other source answers it, from the state it saw before", () => {
        const wispr = part("wisprflow", {
            speaking: [
                { tSec: 0, speaking: ["Alice Example"], validUntilSec: 10 },
                { tSec: 10, speaking: [], speakingUnknown: true, reason: "covered", validUntilSec: 14 },
                { tSec: 14, speaking: [], speakingUnknown: true, reason: "covered", validUntilSec: 20 },
                { tSec: 20, speaking: ["Alice Example"], validUntilSec: 30 },
            ],
        });
        const own = part("recorder", {
            speaking: [
                { tSec: 8, speaking: ["Bob Example"], validUntilSec: 16 },
                { tSec: 16, speaking: ["Carol Example"], validUntilSec: 26 },
                { tSec: 24, speaking: ["Carol Example"], validUntilSec: 34 },
            ],
            coverage: { speaking: [{ fromSec: 0, toSec: 60 }] },
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);

        expect(both?.speaking).toEqual([
            { tSec: 0, speaking: ["Alice Example"], validUntilSec: 10 },
            { tSec: 10, speaking: ["Bob Example"], validUntilSec: 16 },
            { tSec: 16, speaking: ["Carol Example"], validUntilSec: 20 },
            { tSec: 20, speaking: ["Alice Example"], validUntilSec: 30 },
        ]);
        expect(both?.origins?.speaking?.map(({ source }) => source)).toEqual(["wisprflow", "recorder", "wisprflow"]);
    });

    test("ten minutes without a new mark are a gap: the other source answers them, and a shorter silence stays", () => {
        const wispr = part("wisprflow", {
            speaking: [0, 300, 1000].map((tSec) => ({ tSec, speaking: ["Alice Example"] })),
        });
        const own = part("recorder", {
            speaking: [100, 500, 1005].map((tSec) => ({ tSec, speaking: ["Bob Example"] })),
            coverage: { speaking: [{ fromSec: 0, toSec: 1200 }] },
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);

        expect(both?.speaking.map(({ tSec, speaking }) => [tSec, ...speaking])).toEqual([
            [0, "Alice Example"],
            [300, "Alice Example"],
            [500, "Bob Example"],
            [1000, "Alice Example"],
        ]);
        expect(both?.origins?.speaking).toEqual([
            { fromSec: 0, toSec: 310, source: "wisprflow" },
            { fromSec: 310, toSec: 1000, source: "recorder" },
            { fromSec: 1000, toSec: 1200, source: "wisprflow" },
        ]);
    });

    test("where no source read the call, the failed reading and its reason stay", () => {
        const wispr = part("wisprflow", {
            speaking: [
                { tSec: 0, speaking: ["Alice Example"], validUntilSec: 10 },
                { tSec: 10, speaking: [], speakingUnknown: true, reason: "no-window", validUntilSec: 20 },
                { tSec: 30, speaking: ["Alice Example"], validUntilSec: 40 },
            ],
        });
        const own = part("recorder", {
            speaking: [{ tSec: 12, speaking: ["Bob Example"], validUntilSec: 22 }],
            coverage: { speaking: [{ fromSec: 12, toSec: 18 }] },
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);

        expect(both?.speaking).toEqual([
            { tSec: 0, speaking: ["Alice Example"], validUntilSec: 10 },
            { tSec: 10, speaking: [], speakingUnknown: true, reason: "no-window", validUntilSec: 12 },
            { tSec: 12, speaking: ["Bob Example"], validUntilSec: 18 },
            { tSec: 18, speaking: [], speakingUnknown: true, reason: "no-window", validUntilSec: 20 },
            { tSec: 30, speaking: ["Alice Example"], validUntilSec: 40 },
        ]);
        const lines = lineEvidence([{ speaker: "Speaker 1", startSec: 14, endSec: 17, text: "Hello." }], both!);
        expect(lines[0]).toMatchObject({ speaking: { "Bob Example": 1 }, speakingUnknown: false });
    });

    test("a mute list that a failed reading still read stays when another source says who speaks", () => {
        const wispr = part("wisprflow", {
            speaking: [
                { tSec: 0, speaking: [], muted: [] },
                { tSec: 10, speaking: [], speakingUnknown: true, reason: "covered", muted: ["Dana Example"] },
            ],
        });
        const own = part("recorder", {
            speaking: [
                { tSec: 12, speaking: ["Bob Example"] },
                { tSec: 18, speaking: [] },
            ],
            coverage: { speaking: [{ fromSec: 0, toSec: 60 }] },
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);

        expect(both?.speaking.filter((reading) => reading.muted?.length)).toEqual([
            {
                tSec: 10,
                speaking: [],
                speakingUnknown: true,
                reason: "covered",
                validUntilSec: 10,
                muted: ["Dana Example"],
            },
        ]);
        const lines = lineEvidence([{ speaker: "Speaker 1", startSec: 13, endSec: 17, text: "Hello." }], both!);
        expect(lines[0]?.muted).toEqual(["Dana Example"]);
    });

    test("a mute list keeps its own time: the reading that holds then is split, and a line counts it once", () => {
        const wispr = part("wisprflow", {
            speaking: [
                { tSec: 0, speaking: [], muted: [] },
                { tSec: 10, speaking: [], speakingUnknown: true, reason: "covered" },
                { tSec: 16, speaking: [], speakingUnknown: true, reason: "covered", muted: ["Dana Example"] },
            ],
        });
        const own = part("recorder", {
            speaking: [{ tSec: 12, speaking: ["Bob Example"], validUntilSec: 22 }],
            coverage: { speaking: [{ fromSec: 0, toSec: 60 }] },
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);

        expect(both?.speaking.filter((reading) => reading.tSec >= 12)).toEqual([
            { tSec: 12, speaking: ["Bob Example"], validUntilSec: 16 },
            { tSec: 16, speaking: ["Bob Example"], validUntilSec: 22, muted: ["Dana Example"], continuesSec: 12 },
        ]);
        const lines = lineEvidence(
            [
                { speaker: "Speaker 1", startSec: 12, endSec: 20, text: "Hello." },
                { speaker: "Speaker 1", startSec: 17, endSec: 20, text: "Again." },
            ],
            both!
        );
        expect(lines.map((line) => line.speaking)).toEqual([{ "Bob Example": 1 }, { "Bob Example": 1 }]);
        expect(lines[1]?.muted).toEqual(["Dana Example"]);
    });

    test("a mute list of a reading that goes on into another source's gap keeps its own time", () => {
        const wispr = part("wisprflow", {
            speaking: [
                { tSec: 0, speaking: ["Alice Example"], validUntilSec: 12 },
                { tSec: 12, speaking: [], speakingUnknown: true, reason: "covered", validUntilSec: 60 },
            ],
        });
        const own = part("recorder", {
            speaking: [{ tSec: 5, speaking: ["Bob Example"], validUntilSec: 60, muted: ["Dana Example"] }],
            coverage: { speaking: [{ fromSec: 0, toSec: 60 }] },
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);
        const lines = lineEvidence([{ speaker: "Speaker 1", startSec: 18, endSec: 20, text: "Hello." }], {
            ...both!,
            mutedCarrySec: 10,
        });

        expect(both?.speaking.find((reading) => reading.muted?.length)?.tSec).toBe(5);
        expect(lines[0]?.muted ?? []).toEqual([]);
    });

    test("without an end a meeting is as long as the last thing that any source holds, not its last line", async () => {
        const { store, record } = await meeting({ wisprflow: { meetingId: "abc" } });
        const evidence = async () => ({ segments: [heard(0, 600, "mic")], speaking: [], files: [] });
        const report = await meetingSources({
            store,
            record,
            config: await new MeetingsConfigStore(store.storage).read(),
            linked: { source: fake({ id: "wisprflow", startedAt: null, evidence }), sourceMeetingId: "abc" },
        });

        expect(report.lengthSec).toBe(600);
    });
    test("people and the platform come from the owner of the lines, else from the next source", () => {
        const wispr = part("wisprflow", {
            platform: "teams",
            segments: [heard(0, 5, "mic")],
            files: [{ name: "a", bytes: 1 }],
        });
        const own = part("recorder", {
            platform: "google_meet",
            participants: [{ name: "Bob Example", from: ["platform-roster"] }],
            files: [{ name: "b", bytes: 2 }],
        });
        const both = combinedEvidence([wispr, own], WISPR_FIRST);

        expect(both?.platform).toBe("teams");
        expect(both?.participants?.map(({ name }) => name)).toEqual(["Bob Example"]);
        expect(both?.origins?.participants).toEqual([{ fromSec: 0, toSec: 5, source: "recorder" }]);
        expect(both?.files).toHaveLength(2);
    });
});

describe("what each source of a meeting gave", () => {
    const MINUTE = 60;
    const LENGTH = 58 * MINUTE;
    const reported = (options: Partial<ReportedSource> & { id: string; label: string }): ReportedSource => ({
        source: {
            id: options.id,
            label: options.label,
            facts: ["words", "channels", "speaking", "participants", "sound"],
        },
        ownsWords: false,
        evidence: null,
        tracks: [],
        ...options,
    });
    const describeOf = (sources: ReportedSource[], noCallWindow?: string) =>
        describeSources({
            meeting: "m",
            lengthSec: LENGTH,
            lines: { count: 412, fromSec: 3, toSec: 3460 },
            sources,
            ...(noCallWindow ? { noCallWindow } : {}),
        });
    const textsOf = (sources: ReportedSource[], index = 0) =>
        Object.fromEntries(describeOf(sources).sources[index]!.facts.map(({ fact, text }) => [fact, text]));

    test("a source this code never heard of is told by its own label and facts", () => {
        const orchard = reported({
            id: "orchard-notes",
            label: "Orchard Notes",
            ownsWords: true,
            source: { id: "orchard-notes", label: "Orchard Notes", facts: ["words", "speaking"] },
            evidence: part("wisprflow", {
                speaking: [
                    { tSec: 0, speaking: ["Alice"], validUntilSec: 30 * MINUTE },
                    { tSec: 30 * MINUTE, speaking: [], speakingUnknown: true, reason: "orchard-frost" },
                ],
                coverage: { speaking: [{ fromSec: 0, toSec: 30 * MINUTE }] },
            }).evidence,
        });
        const report = describeOf([orchard]);

        expect(report.sources[0]).toMatchObject({ id: "orchard-notes", label: "Orchard Notes", ownsWords: true });
        expect(report.summary).toStartWith("Words from Orchard Notes.");
        expect(textsOf([orchard])).toEqual({
            words: "412 lines, from 00:03 to 57:40.",
            channels: "Orchard Notes cannot tell this.",
            // The code of another source reads as a read that failed; after its last row nobody looked.
            speaking: "Read for 30 of 58 minutes. Nobody looked at the call window for 28 minutes.",
            participants: "Orchard Notes cannot tell this.",
            sound: "Orchard Notes cannot tell this.",
        });
    });

    test("the speaking marks say how long they were read and what kept the rest from it", () => {
        const speaking = [
            ...Array.from({ length: 41 }, (_, minute) => ({ tSec: minute * MINUTE, speaking: ["Bob"] })),
            { tSec: 41 * MINUTE, speaking: [], speakingUnknown: true, reason: "source_occluded" },
            { tSec: 50 * MINUTE, speaking: [], speakingUnknown: true, reason: "covered" },
            { tSec: 52 * MINUTE, speaking: [], speakingUnknown: true, reason: "made-up" },
            { tSec: 57 * MINUTE, speaking: [], speakingUnknown: true },
        ];
        const wispr = reported({
            id: "wisprflow",
            label: "Wispr Flow",
            ownsWords: true,
            evidence: part("wisprflow", { speaking }).evidence,
        });

        expect(textsOf([wispr]).speaking).toBe(
            "Read for 41 of 58 minutes. The call window was covered for 11 minutes. The read of the call window failed for 5 minutes. Nothing was read for 1 minute."
        );
    });

    test("a source that saves only changes and saved none for ten minutes did not read them", () => {
        const speaking = [0, 5, 10, 12, 30, 35, 40, 45, 50, 55].map((minute) => ({
            tSec: minute * MINUTE,
            speaking: ["Bob"],
        }));
        const wispr = reported({
            id: "wisprflow",
            label: "Wispr Flow",
            evidence: part("wisprflow", { speaking }).evidence,
        });

        expect(textsOf([wispr]).speaking).toBe("Read for 40 of 58 minutes. No new mark was saved for 18 minutes.");
    });

    const soundOf = (fromSec: number, toSec: number, seats: Array<"mic" | "call">) =>
        seats.map((seat) => ({
            kind: seat === "mic" ? ("source-mic" as const) : ("system" as const),
            seat,
            processing: "raw" as const,
            from: { kind: "recorder" as const },
            pieces: [{ path: "a.m4a", zeroSec: fromSec, durationSec: toSec - fromSec }],
            clock: "stamp" as const,
        }));

    test("halves of the sound in two sources are complete, and only when each side is", () => {
        const half = (id: string, fromSec: number, toSec: number, seats: Array<"mic" | "call">) =>
            reported({ id, label: id, tracks: soundOf(fromSec, toSec, seats) });
        const first = half("first", 0, LENGTH / 2, ["mic", "call"]);

        expect(describeOf([first, half("second", LENGTH / 2, LENGTH, ["mic", "call"])]).incomplete).not.toContain(
            "sound"
        );
        expect(describeOf([first, half("second", LENGTH / 2, LENGTH, ["mic"])]).incomplete).toContain("sound");
    });

    test("a meeting of a few seconds with nothing from any source lacks every fact", () => {
        const nothing = describeSources({
            meeting: "m",
            lengthSec: 4,
            lines: { missing: "Nobody wrote this meeting down." },
            sources: [reported({ id: "empty", label: "empty" })],
        });

        expect(nothing.incomplete).toContain("sound");
        expect(nothing.incomplete).toContain("speaking");
    });
    test("a side that its file lacks is said with its times, although the file is as long as the meeting", () => {
        const report = describeOf([
            reported({
                id: "wisprflow",
                label: "Wispr Flow",
                ownsWords: true,
                tracks: soundOf(0, LENGTH, ["mic", "call"]),
                soundGaps: { mic: [{ fromSec: 40 * MINUTE, toSec: LENGTH }], call: [] },
            }),
        ]);
        expect(report.sources[0]!.facts.find(({ fact }) => fact === "sound")).toMatchObject({
            state: "part",
            text: "The microphone for 40 of 58 minutes, the call for all 58 minutes. The file has no sound of the microphone from 40:00 to 58:00.",
        });
        expect(report.incomplete).toContain("sound");
    });

    test("sides that their file lacks over the whole meeting are said with their times too", () => {
        const all = [{ fromSec: 0, toSec: LENGTH }];
        const report = describeOf([
            reported({
                id: "wisprflow",
                label: "Wispr Flow",
                ownsWords: true,
                tracks: soundOf(0, LENGTH, ["mic", "call"]),
                soundGaps: { mic: all, call: all },
            }),
        ]);

        expect(report.sources[0]!.facts.find(({ fact }) => fact === "sound")).toMatchObject({
            state: "none",
            text: "None on this Mac. The file has no sound of the microphone from 00:00 to 58:00. The file has no sound of the call from 00:00 to 58:00.",
        });
    });

    test("a source whose evidence failed still tells its words and its sound", () => {
        const texts = textsOf([
            reported({
                id: "a",
                label: "First",
                ownsWords: true,
                failure: "unreadable",
                tracks: soundOf(0, LENGTH, ["mic", "call"]),
            }),
        ]);

        expect(texts.words).toStartWith("412 lines");
        expect(texts.sound).toBe("The microphone and the call, for all 58 minutes.");
        expect(texts.speaking).toBe("Not read: unreadable.");
    });

    test("two sources that fill each other's holes leave nothing incomplete, and a failed one says why", () => {
        const span = (fromMin: number, toMin: number) => ({
            channels: [{ fromSec: fromMin * MINUTE, toSec: toMin * MINUTE }],
        });
        const first = reported({
            id: "a",
            label: "First",
            ownsWords: true,
            evidence: part("wisprflow", { segments: [heard(0, 5, "mic")], coverage: span(0, 30) }).evidence,
        });
        const second = reported({
            id: "b",
            label: "Second",
            evidence: part("recorder", { segments: [heard(1800, 1805, "mic")], coverage: span(30, 58) }).evidence,
        });
        const broken = reported({ id: "c", label: "Third", failure: "unreadable" });

        expect(textsOf([first, second]).channels).toBe("Known for 30 of 58 minutes.");
        expect(describeOf([first, second]).incomplete).toEqual(["speaking", "participants", "sound"]);
        expect(describeOf([first]).incomplete).toContain("channels");
        expect(textsOf([first, broken], 1).channels).toBe("Not read: unreadable.");
        // Without a call window nobody can be read from it, so that is no hole.
        expect(describeOf([first, second], "No call app is known for this meeting.").incomplete).toEqual(["sound"]);
    });

    test("a recording that nobody wrote down has its source and no owner, and the read writes nothing", async () => {
        const { store, record } = await meeting({}, { recorded: true });
        const folder = store.folder(record.id);
        const filesIn = () => readdirSync(folder, { recursive: true, encoding: "utf8" }).toSorted();
        const before = filesIn();
        const config = await new MeetingsConfigStore(store.storage).read();
        writeFileSync(join(folder, ownReadings.CALL_READINGS_FILE), "{}\n");
        const read = spyOn(ownReadings, "readOwnReadings").mockReturnValue({
            speaking: [{ tSec: 0, speaking: ["Bob Example"], validUntilSec: 20 }],
            coverage: [{ fromSec: 0, toSec: 20 }],
            people: ["Bob Example"],
        });

        try {
            const zeroMs = Date.parse(record.start);
            const at = (sec: number) => new Date(zeroMs + sec * 1000).toISOString();
            const recording = {
                ...record.recording,
                microphones: [
                    { at: at(0), id: "mac", name: "Mac Microphone", transport: "built-in", reason: "default" },
                    { at: at(8), id: "pods", name: "Headphones", transport: "bluetooth", reason: "call" },
                ],
                quietSpans: [{ from: at(10), to: at(15), dropDb: 24 }],
            };
            const report = await meetingSources({ store, record: { ...record, recording, platform: "teams" }, config });
            expect(report.sources[0]?.facts.find(({ fact }) => fact === "sound")?.text).toEndWith(
                "Recorded with Mac Microphone (the default input of this Mac). From 00:08 with Headphones (the call app uses it). From 00:10 to 00:15 the microphone heard the voice very quietly, 24 dB under its usual level."
            );

            expect(report.sources).toMatchObject([{ id: "recorder", ownsWords: false }]);
            expect(report.sources[0]?.facts.find(({ fact }) => fact === "words")?.text).toContain("has no words yet");
            expect(report.sources[0]?.facts.find(({ fact }) => fact === "speaking")?.text).toBe(
                "Read for all 20 seconds."
            );
            expect(report.summary).toStartWith("No words yet. There is: Our own recording.");
        } finally {
            read.mockRestore();
        }

        expect(filesIn()).toEqual([...before, ownReadings.CALL_READINGS_FILE].toSorted());
    });
});

let stores = 0;

async function meeting(sources: Record<string, { meetingId: string }>, options: { recorded?: boolean } = {}) {
    stores += 1;
    const store = new MeetingStore(new Storage(`meetings-evidence-sources-${process.pid}-${stores}`));
    const record = await store.create(
        {
            title: "Planning",
            start: "2026-11-02T15:00:00.000Z",
            createdBy: "new",
            participants: [{ name: "Alice Example", self: true, from: ["fake"] }],
            sources,
        },
        { command: "new", change: "test" }
    );

    if (options.recorded) {
        mkdirSync(store.folder(record.id), { recursive: true });
        writeFileSync(join(store.folder(record.id), "audio.jsonl"), "");
    }

    return { store, record };
}

function fake(options: {
    id: MeetingSourceId;
    startedAt: string | null;
    evidence: () => Promise<MeetingEvidence | null>;
}): TranscriptSource {
    return {
        ...ownRecordingSource(new MeetingStore()),
        id: options.id,
        label: "Fake",
        load: async () => ({
            sourceMeetingId: "abc",
            title: "Planning",
            start: "2026-11-02T14:59:00.000Z",
            participants: [],
            observations: [{ tSec: 1, speaking: ["Bob Example"] }],
            speakers: [],
            transcript: [{ speaker: "Speaker 1", startSec: 0, endSec: 20, text: "Hello." }],
            folders: [],
        }),
        describe: () => ({ meetingId: "abc" }),
        recordingClock: async () => (options.startedAt ? { startedAt: options.startedAt } : null),
        evidence: options.evidence,
    };
}

describe("the sources of a meeting", () => {
    test("the first block owns the lines, and our recording is known by its files", async () => {
        const { store, record } = await meeting({ wisprflow: { meetingId: "abc" } }, { recorded: true });

        expect(sourceRefsOf(record, { ownRecording: false })).toEqual([
            { sourceId: "wisprflow", sourceMeetingId: "abc" },
        ]);
        expect(sourceRefsOf(record, { ownRecording: true })).toEqual([
            { sourceId: "wisprflow", sourceMeetingId: "abc" },
            { sourceId: "recorder", sourceMeetingId: record.id },
        ]);
        expect((await linkedSources(record, store)).map(({ source }) => source.id)).toEqual(["wisprflow", "recorder"]);
        const ownWords = {
            ...record,
            sources: { recorder: { meetingId: record.id }, wisprflow: { meetingId: "abc" } },
        };
        expect(sourceRefsOf(ownWords, { ownRecording: true }).map(({ sourceId }) => sourceId)).toEqual([
            "recorder",
            "wisprflow",
        ]);
    });

    test("a recording without words is a source, and the meeting still has no lines", async () => {
        const { store, record } = await meeting({}, { recorded: true });

        expect((await linkedSources(record, store)).map(({ source }) => source.id)).toEqual(["recorder"]);
        await expect(linkedSource(record, store)).rejects.toThrow("has no source with a transcript");
        await expect(OpenedMeeting.of(store, record).evidence()).rejects.toThrow("has no source with a transcript");
    });

    test("another source's evidence moves by the difference of the two clocks", async () => {
        const { store, record } = await meeting({ wisprflow: { meetingId: "abc" } });
        const owner: LinkedSource = {
            source: fake({
                id: "wisprflow",
                startedAt: "2026-11-02T15:00:10.000Z",
                evidence: async () => part("wisprflow", { segments: [heard(0, 20, "mic")] }).evidence,
            }),
            sourceMeetingId: "abc",
        };
        const own: LinkedSource = {
            source: fake({
                id: "recorder",
                startedAt: "2026-11-02T15:00:00.000Z",
                evidence: async () =>
                    part("recorder", {
                        speaking: [{ tSec: 12, speaking: ["Bob Example"], validUntilSec: 22 }],
                        coverage: { speaking: [{ fromSec: 10, toSec: 30 }] },
                    }).evidence,
            }),
            sourceMeetingId: record.id,
        };
        const evidence = await OpenedMeeting.of(store, record, [owner, own]).sourceEvidence();

        expect(evidence?.speaking).toEqual([{ tSec: 2, speaking: ["Bob Example"], validUntilSec: 12 }]);
        expect(evidence?.coverage).toEqual({ speaking: [{ fromSec: 0, toSec: 20 }] });
        expect(evidence?.segments).toEqual([heard(0, 20, "mic")]);
    });

    test("a second source that fails, or has no clock, is left out and says why", async () => {
        const { store, record } = await meeting({ wisprflow: { meetingId: "abc" } });
        const ownerEvidence = part("wisprflow", { segments: [heard(0, 20, "mic")] }).evidence;
        const owner = {
            source: fake({
                id: "wisprflow",
                startedAt: "2026-11-02T15:00:00.000Z",
                evidence: async () => ownerEvidence,
            }),
            sourceMeetingId: "abc",
        };
        const broken = [
            fake({
                id: "recorder",
                startedAt: null,
                evidence: async () => part("recorder", { segments: [heard(0, 1, "mic")] }).evidence,
            }),
            fake({ id: "recorder", startedAt: null, evidence: () => Promise.reject(new Error("unreadable")) }),
        ];
        const opened = OpenedMeeting.of(store, record, [
            owner,
            ...broken.map((source) => ({ source, sourceMeetingId: record.id })),
        ]);

        expect(await opened.sourceEvidence()).toBe(ownerEvidence);
        expect((await opened.evidenceParts()).map(({ failure }) => failure)).toEqual([
            undefined,
            "Fake keeps no clock, so its evidence has no place on the transcript.",
            "unreadable",
        ]);
    });

    test("our own readings reach the evidence of a meeting whose lines another source owns", async () => {
        const { store, record } = await meeting({ wisprflow: { meetingId: "abc" } }, { recorded: true });
        writeFileSync(join(store.folder(record.id), ownReadings.CALL_READINGS_FILE), "{}\n");
        const read = spyOn(ownReadings, "readOwnReadings").mockReturnValue({
            speaking: [{ tSec: 3, speaking: ["Bob Example"] }],
            coverage: [{ fromSec: 0, toSec: 20 }],
            platform: "google-meet",
            people: ["Bob Example"],
        });

        try {
            const evidence = await OpenedMeeting.of(store, record, {
                source: fake({
                    id: "wisprflow",
                    startedAt: "2026-11-02T15:00:00.000Z",
                    evidence: async () => null,
                }),
                sourceMeetingId: "abc",
            }).sourceEvidence();

            expect(read).toHaveBeenCalledWith(store.folder(record.id), Date.parse(record.start));
            expect(evidence).toMatchObject({
                platform: "google_meet",
                speaking: [{ tSec: 3, speaking: ["Bob Example"] }],
                participants: [{ name: "Bob Example" }],
            });
        } finally {
            read.mockRestore();
        }
    });

    test("a source linked to a record with our own words changes neither the lines' owner, clock nor saved copy", async () => {
        const { store, record } = await meeting({}, { recorded: true });
        const own = await store.update(record.id, { command: "test", change: "own words" }, (next) => {
            next.sources.recorder = { meetingId: next.id };
            next.speakers.labels = { "Speaker 2": "Bob Example" };
            next.items = [
                {
                    id: "i1",
                    kind: "speaker-range",
                    status: "confirmed",
                    label: "Speaker 2",
                    fromSec: 3,
                    toSec: 3,
                    speaker: "Bob Example",
                    rules: [],
                    suggestedAt: next.start,
                },
            ];
        });
        const words = [{ id: "own-1", startSec: 3, speakerId: 2, speaker: "Speaker 2", text: "Our own line." }];
        writeFileSync(
            join(store.folder(record.id), "own-transcript.json"),
            SafeJSON.stringify({
                version: 1,
                provider: "local-hf",
                model: "fake",
                language: "cs",
                madeAt: record.start,
                transcript: words,
            })
        );
        const { record: linked } = await linkSource({
            store,
            config: new MeetingsConfigStore(store.storage),
            sourceRef: "wisprflow:abc",
            meetingRef: own.id,
            command: "link",
            createdBy: "link",
            quiet: true,
            source: fake({ id: "wisprflow", startedAt: "2026-11-02T14:59:00.000Z", evidence: async () => null }),
        });

        expect(sourceRefOf(linked)).toEqual({ sourceId: "recorder", sourceMeetingId: record.id });
        expect(linked.start).toBe(record.start);
        expect(linked.evidence?.indicator).toBeUndefined();
        // What a person answered on our lines stays, and so do the lines under it.
        expect(linked.items).toEqual(own.items);
        expect(linked.speakers).toEqual(own.speakers);
        const folder = store.folder(record.id);
        expect(existsSync(join(folder, "source-copy", "meeting.json"))).toBe(false);
        expect(
            readSourceCopy(join(folder, "source-copy", "recordings", "abc"), "meeting", {
                sourceId: "wisprflow",
                sourceMeetingId: "abc",
            })?.value.title
        ).toBe("Planning");
        expect((await linkedSources(linked, store, { saveCopy: false })).map(({ source }) => source.id)).toEqual([
            "recorder",
            "wisprflow",
        ]);
        expect((await OpenedMeeting.of(store, linked).meeting()).transcript).toEqual(words);
    });

    test("a clock that got a step makes a new revision, and a clock without one makes none", async () => {
        const { store, record } = await meeting({}, { recorded: true });
        const folder = store.folder(record.id);
        const sources = { mic: { correctionSec: 0.1, pieces: 3, clear: 3 } };
        const revision = () => ownRecordingSource(store).revision(record.id);
        mkdirSync(join(folder, "evidence"), { recursive: true });
        writeFileSync(join(folder, OWN_CHANNELS_FILE), "{}");
        const first = await revision();

        saveSoundClock(folder, { version: 1, sources });
        expect(await revision()).toBe(first);
        const step = { lostFrom: "2026-11-02T15:05:00.000Z", from: "2026-11-02T15:05:20.000Z", sources };
        saveSoundClock(folder, { version: 1, sources, later: [step] });
        expect(await revision()).not.toBe(first);
    });

    test("a recording belongs to its own meeting: it links to no other, and its lines never move in a merge", async () => {
        const { store, record } = await meeting({}, { recorded: true });
        await store.update(record.id, { command: "test", change: "own words" }, (next) => {
            next.sources = { recorder: { meetingId: next.id } };
        });
        const other = await store.create(
            { title: "Other", start: "2026-11-02T15:01:00.000Z", createdBy: "new", sources: {} },
            { command: "new", change: "test" }
        );

        await expect(
            linkSource({
                store,
                config: new MeetingsConfigStore(store.storage),
                sourceRef: `recorder:${record.id}`,
                meetingRef: other.id,
                command: "link",
                createdBy: "link",
                quiet: true,
            })
        ).rejects.toThrow("belongs to it alone");
        await expect(mergeMeetings({ store, fromId: record.id, intoId: other.id, dryRun: true })).rejects.toThrow(
            "merge the other way"
        );
    });

    test("a copy of a meeting with our own words reads its own files", async () => {
        const { store, record } = await meeting({}, { recorded: true });
        await store.update(record.id, { command: "test", change: "own words" }, (next) => {
            next.sources = { recorder: { meetingId: next.id } };
        });
        const { id } = await duplicateMeeting({ store, ref: record.id });
        expect(sourceRefOf(store.read(id)!)).toEqual({ sourceId: "recorder", sourceMeetingId: id });
    });

    test("a meeting with our own words has no provider's sound to wait for", async () => {
        const { store, record } = await meeting({ wisprflow: { meetingId: "abc" } });

        expect(hasSourceAudioToWatch(store)).toBe(true);
        await store.update(record.id, { command: "test", change: "own words" }, (next) => {
            next.sources = { recorder: { meetingId: next.id } };
        });
        expect(hasSourceAudioToWatch(store)).toBe(false);
    });
});
