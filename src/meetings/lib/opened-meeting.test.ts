import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wisprflowSource } from "@app/wisprflow/lib/meeting-source";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import * as echoModule from "@genesiscz/utils/meetings/echo";
import type { ChannelCalibration } from "@genesiscz/utils/meetings/energy";
import * as utilsEnergy from "@genesiscz/utils/meetings/energy";
import { AttendanceUnavailableError } from "@genesiscz/utils/meetings/platform";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence, SourceMeeting, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { Storage } from "@genesiscz/utils/storage/storage";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { allowsFuzzyTerm } from "@genesiscz/utils/transcribe/terms";
import { loadPresence } from "./attendance";
import { segmentsEndSec } from "./audio";
import { CallTimeline } from "./call-timeline";
import type { MicEnergy } from "./energy";
import * as energyModule from "./energy";
import { attendanceWarning, OpenedMeeting, openedMeetingLog } from "./opened-meeting";
import { faceTimePlatform } from "./platforms/facetime";
import { roomDeviceOffers } from "./room-devices";
import { showText } from "./show-text";
import { preserveSourceAudio } from "./source-audio";
import { copyBackedSource, copyOnlySource, ownedCopySource, readSourceCopy, saveSourceCopy } from "./source-copy";
import { localCompletionSource, refreshSavedSource } from "./sources";
import { speakerStatsRead } from "./window-reads";

let stores = 0;

function fakeSource(
    options: { evidence?: MeetingEvidence | null; clock?: string | null; transcript?: SourceMeeting["transcript"] } = {}
): TranscriptSource {
    const meeting: SourceMeeting = {
        sourceMeetingId: "abc",
        title: "Planning",
        start: "2026-11-02T15:00:00.000Z",
        participants: [{ name: "Alice Example", self: true, from: ["fake"] }],
        speakers: [],
        transcript: options.transcript ?? [
            { speaker: "Alice Example", startSec: 0, text: "Ahoj." },
            { speaker: "Speaker 2", startSec: 10, text: "Čau." },
        ],
        folders: [],
    };

    return {
        id: "wisprflow",
        facts: ["words", "channels", "speaking", "participants", "sound", "live"],
        label: "Fake",
        load: async () => meeting,
        revision: async () => null,
        describe: () => ({ meetingId: "abc" }),
        dictionary: async () => [],
        recordingClock: async () =>
            options.clock === null ? null : { startedAt: options.clock ?? "2026-11-02T15:00:05.000Z" },
        evidence: async () =>
            options.evidence === undefined
                ? {
                      selfName: "Alice Example",
                      platform: "google_meet",
                      segments: [],
                      speaking: [{ tSec: 10, speaking: ["Carol Example"] }],
                      files: [],
                  }
                : options.evidence,
        liveRecording: async () => null,
        calendarEntries: async () => ({ ok: true, from: "wisprflow", entries: [] }),
        folders: async () => [],
        meetingsBetween: async () => null,
        meetingFolders: async () => [],
        folderWrite: { supported: false, reason: "fake", manualStep: "none" },
    };
}

async function newRecord(fields: Record<string, unknown> = {}) {
    stores += 1;
    const store = new MeetingStore(new Storage(`meetings-opened-${process.pid}-${stores}`));
    const record = await store.create(
        {
            title: "Planning",
            start: "2026-11-02T15:00:00.000Z",
            createdBy: "new",
            participants: [{ name: "Alice Example", self: true, from: ["fake"] }],
            sources: { wisprflow: { meetingId: "abc" } },
            ...fields,
        },
        { command: "new", change: "test" }
    );
    return { store, record };
}

describe("OpenedMeeting", () => {
    test("owned audio stays readable when provider evidence no longer includes a file, without writing during the read", async () => {
        const { store, record } = await newRecord();
        const sourcePath = join(store.root, "provider.ogg");
        writeFileSync(sourcePath, "audio bytes");
        const saved = await preserveSourceAudio({
            store,
            meetingId: record.id,
            ref: { sourceId: "wisprflow", sourceMeetingId: "abc" },
            sourcePath,
        });
        const persisted = new MeetingStore(store.storage).read(record.id)!;
        const before = SafeJSON.stringify(persisted);
        const source = fakeSource({ evidence: null });
        const evidenceRead = spyOn(source, "evidence");
        const opened = OpenedMeeting.of(store, persisted, { source, sourceMeetingId: "abc" });
        expect(await opened.audioPath()).toBe(saved.audio.path);
        expect((await opened.sourceEvidence())?.audioPath).toBe(saved.audio.path);
        expect(evidenceRead).toHaveBeenCalledTimes(1);
        expect(SafeJSON.stringify(new MeetingStore(store.storage).read(record.id))).toBe(before);
    });

    test("owned audio and evidence survive a provider that throws after its files disappear", async () => {
        const { store, record } = await newRecord();
        const original = join(store.root, "provider.ogg");
        writeFileSync(original, "source bytes");
        const saved = await preserveSourceAudio({
            store,
            meetingId: record.id,
            ref: { sourceId: "wisprflow", sourceMeetingId: "abc" },
            sourcePath: original,
        });
        const persisted = new MeetingStore(store.storage).read(record.id)!;
        const source = fakeSource();
        const evidence = spyOn(source, "evidence").mockRejectedValue(new Error("Provider removed the meeting"));
        const opened = OpenedMeeting.of(store, persisted, { source, sourceMeetingId: "abc" });
        expect(await opened.audioPath()).toBe(saved.audio.path);
        expect(evidence).not.toHaveBeenCalled();
        expect((await opened.sourceEvidence())?.audioPath).toBe(saved.audio.path);
        expect(new MeetingStore(store.storage).read(record.id)).toEqual(persisted);
        evidence.mockRestore();
    });

    test("inspecting uncached audio creates neither a cache nor record history", async () => {
        const { store, record } = await newRecord();
        const audioPath = join(store.folder(record.id), "audio.wav");
        writeFileSync(audioPath, "fixture");
        const opened = OpenedMeeting.of(store, record, {
            source: fakeSource({
                evidence: {
                    audioPath,
                    segments: [],
                    speaking: [],
                    files: [],
                },
            }),
            sourceMeetingId: "abc",
        });
        expect(await opened.energy()).toEqual({});
        expect(await opened.silentCallSpans()).toEqual([]);
        expect(existsSync(join(store.folder(record.id), "evidence"))).toBe(false);
        expect(store.read(record.id)?.history).toHaveLength(1);
    });

    test("opening cached audio applies the channel separation setting and the source's stereo order", async () => {
        const { store, record } = await newRecord();
        const audioPath = join(store.folder(record.id), "planning.wav");
        writeFileSync(audioPath, "fixture");
        const folder = join(store.folder(record.id), "evidence");
        mkdirSync(folder, { recursive: true });
        const left = new Float32Array(1200).fill(550, 0, 600).fill(100, 600);
        const cache = join(folder, "energy.bin");
        writeFileSync(cache, Buffer.from(new Float32Array([...left, ...left.map((v) => 1000 - v)]).buffer));
        const evidence: MeetingEvidence = {
            audioPath,
            speaking: [],
            files: [],
            segments: Array.from({ length: 60 }, (_, i) => ({
                startSec: i * 2,
                endSec: i * 2 + 2,
                channel: i < 30 ? "mic" : "system",
            })),
        };
        const read = async (minSeparation: number) => {
            const config = meetingsConfigSchema.parse({ global: { speakerLabels: { channels: { minSeparation } } } });
            const opened = OpenedMeeting.of(
                store,
                record,
                { source: { ...fakeSource({ evidence }), sourceLayout: "left-mic" }, sourceMeetingId: "abc" },
                config
            );
            return (await opened.energy()).calibration?.layout;
        };
        expect(await read(0.3)).toBe("left-mic");
        expect(await read(0.5)).toBe("unknown");

        evidence.segments = [];
        const split = new Float32Array(1200).fill(1000, 0, 600);
        writeFileSync(cache, Buffer.from(new Float32Array([...split, ...split.map((v) => 1000 - v)]).buffer));
        expect(await read(0.3)).toBe("left-mic");
        expect(new MeetingStore(store.storage).read(record.id)?.evidence?.channels).toBeUndefined();
    });

    test("the file of our own two tracks knows its microphone, however short the recording is", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        mkdirSync(join(folder, "audio"), { recursive: true });
        mkdirSync(join(folder, "evidence"), { recursive: true });
        const layoutWith = async (name: string) => {
            const path = join(folder, "audio", name);
            writeFileSync(path, "fixture");
            writeFileSync(join(folder, "evidence", "energy.bin"), Buffer.from(new Float32Array(200).fill(500).buffer));
            const audio = { sourceMeetingId: "abc", path, sha256: "0".repeat(64), bytes: 7, savedAt: record.start };
            const saved = await store.update(record.id, { command: "test", change: "sound" }, (next) => {
                next.audio = { sources: { wisprflow: audio } };
            });
            const source = { ...fakeSource({ evidence: null }), sourceLayout: "left-mic" as const };
            return (await OpenedMeeting.of(store, saved, { source, sourceMeetingId: "abc" }).energy()).calibration
                ?.layout;
        };

        expect(await layoutWith("provider.ogg")).toBe("unknown");
        expect(await layoutWith("two-channels-0123456789abcdef.ogg")).toBe("left-mic");
    });

    test("a line reads its channel from segments on the clock of the sound", async () => {
        const { store, record } = await newRecord();
        const audioPath = join(store.folder(record.id), "planning.wav");
        writeFileSync(audioPath, "fixture");
        const mic = (i: number) => {
            const mixed = Math.imul(i + 1, 374761393);
            return (Math.imul(mixed ^ (mixed >>> 13), 1274126177) >>> 16) % 5 < 2;
        };
        const turns = Array.from({ length: 600 }, (_, i) => ({ startSec: i * 4, endSec: i * 4 + 4, mic: mic(i) }));
        const energy = new Float32Array(48_000).fill(10);
        for (const turn of turns) {
            const at = turn.startSec * 10 + (turn.mic ? 0 : 24_000);
            energy.fill(500, at, at + 40);
        }

        const segments = turns.map((turn): MeetingEvidence["segments"][number] => {
            const early = turn.startSec >= 1200 ? 14 : 0;
            return {
                startSec: turn.startSec - early,
                endSec: turn.endSec - early,
                channel: turn.mic ? "mic" : "system",
            };
        });
        const evidence: MeetingEvidence = { audioPath, speaking: [], files: [], segments };
        const opened = () =>
            OpenedMeeting.of(store, record, { source: fakeSource({ evidence }), sourceMeetingId: "abc" });
        const late = turns.findLast((turn, i) => turn.mic && !mic(i - 1) && !mic(i - 2) && !mic(i + 1))!;
        const share = async (from: OpenedMeeting) =>
            lineEvidence(
                [{ speaker: "Speaker 1", startSec: late.startSec, endSec: late.endSec, text: "Later." }],
                (await from.evidence())!
            )[0]!.micShare;

        const before = opened();
        expect((await before.evidence())?.segments).toBe(segments);
        const folder = join(store.folder(record.id), "evidence");
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "energy.bin"), Buffer.from(energy.buffer));
        const after = opened();
        expect(await share(after)).toBe(1);
        expect((await after.evidence())?.segmentShifts).toMatchObject([{ channel: "both", shiftSec: 14 }]);
        // The end of the speech, which bounds a play, is on the clock of the sound too.
        expect(segmentsEndSec((await before.evidence())!.segments)).toBe(2386);
        expect(segmentsEndSec((await after.evidence())!.segments)).toBe(2400);
        expect(await share(before)).toBeLessThan(0.6);
        // Where the sound of the call is lost, a loud microphone proves nobody: the call can come from the loudspeakers.
        const callLost = [{ fromSec: late.startSec, toSec: late.endSec }];
        const lossy = OpenedMeeting.of(store, record, {
            source: fakeSource({ evidence: { ...evidence, callLost } }),
            sourceMeetingId: "abc",
        });
        const first = turns.find((turn) => turn.mic)!;
        for (const [meeting, expected] of [
            [after, 1],
            [lossy, 0.6],
        ] as const) {
            const { raw } = (await meeting.energy()).share!;
            expect(raw!(late.startSec, late.endSec)).toBeCloseTo(expected, 1);
            expect(raw!(first.startSec, first.endSec)).toBeCloseTo(1, 1);
        }

        // The recorder connects again: its last segments before that are later still, as the final text says.
        const wordsOf = (i: number) => Array.from({ length: 6 }, (_, at) => `w${i}x${at}`).join(" ");
        const lateBy = new Map([
            [500, 30],
            [501, 40],
            [502, 45],
        ]);
        const again = segments.slice(0, 520).flatMap((segment, i) => {
            const shiftSec = lateBy.get(i) ?? 0;
            return i > 502 && i < 515
                ? []
                : [
                      {
                          ...segment,
                          startSec: segment.startSec + 14 - (shiftSec || 14),
                          endSec: segment.endSec + 14 - (shiftSec || 14),
                          channel: "system" as const,
                          text: wordsOf(i),
                          connection: i < 510 ? 0 : 1,
                      },
                  ];
        });
        const lines = turns.map((turn, i) => ({ speaker: "Speaker 1", startSec: turn.startSec, text: wordsOf(i) }));
        const reconnected = OpenedMeeting.of(store, record, {
            source: fakeSource({
                evidence: { ...evidence, segments: again },
                transcript: lines,
            }),
            sourceMeetingId: "abc",
        });
        const found = (await reconnected.evidence())!;
        // Every segment here is on the call, so the energy finds no offset, and the words give the whole way.
        expect(found.segmentShifts).toEqual([
            { channel: "call", fromSec: 450 * 4 - 14, toSec: 502 * 4 - 45, shiftSec: 14, toShiftSec: 45, segments: 53 },
        ]);
        const startOf = (i: number) => found.segments.find(({ text }) => text === wordsOf(i))?.startSec;
        expect([460, 500, 501, 502].map(startOf)).toEqual([1840, 2000, 2004, 2008]);
        expect(startOf(515)).toBe(515 * 4 - 14);
    });

    test("a bot in the call and a control of the call app are nobody who was there", async () => {
        const { store, record } = await newRecord({
            participants: [{ name: "Has control of production tools", from: ["platform-roster"], firstSeenSec: 3 }],
            attendance: {
                from: "teams",
                people: [
                    { name: "alice@example.com", self: true, fromSec: 0, toSec: 60 },
                    { name: "28:00000000-0000-4000-8000-000000000000", fromSec: 5, toSec: 60 },
                ],
            },
        });
        const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });

        expect((await opened.presence())?.map(({ name }) => name)).toEqual(["alice@example.com"]);
    });

    test("a control of the call window that stands as the user gives name and seat to the owner of the other meetings", async () => {
        const control = "Has control of production tools";
        const { store, record } = await newRecord({
            participants: [
                { name: control, aliases: ["alice@example.com"], self: true, from: ["platform-roster"] },
                { name: "Carol Example", from: ["platform-roster"] },
            ],
            seats: { room: [control, "Carol Example"], remote: [] },
        });
        await store.create(
            {
                title: "Another",
                start: "2026-11-03T15:00:00.000Z",
                createdBy: "new",
                participants: [{ name: "Alice Example", self: true, from: ["fake"] }],
            },
            { command: "new", change: "test" }
        );
        const source = fakeSource({ evidence: null });
        const opened = OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" });

        expect(await opened.joinParticipantNames()).toBe(true);
        const saved = store.read(record.id)!;
        expect(saved.participants).toMatchObject([
            { name: "Alice Example", aliases: ["alice@example.com"], self: true },
            { name: "Carol Example" },
        ]);
        expect(saved.seats?.room).toEqual(["Alice Example", "Carol Example"]);
        expect(await opened.joinParticipantNames()).toBe(false);
    });

    test("reading the source, evidence, presence and energy never writes the record", async () => {
        const { store, record } = await newRecord({
            attendance: {
                from: "teams",
                people: [{ name: "alice@example.com", self: true, fromSec: 0, toSec: 60 }],
            },
        });
        const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });

        expect((await opened.meeting()).transcript).toHaveLength(2);
        expect((await opened.evidence())?.speaking).toHaveLength(1);
        expect(await opened.presence()).toEqual([{ name: "Alice Example", self: true, fromSec: 0, toSec: 60 }]);
        expect(await opened.energy()).toEqual({});
        expect(await opened.silentCallSpans()).toEqual([]);
        expect(await opened.calibrate()).toBeUndefined();
        expect(store.read(record.id)?.history).toHaveLength(1);
    });

    test("stored call silence is used only if the active calibration still agrees", async () => {
        const calibration: ChannelCalibration = { layout: "left-mic", segments: { mic: 24, system: 24 } };
        const callSilent = [{ fromSec: 9, toSec: 14 }];
        const { store, record } = await newRecord({ evidence: { channels: { ...calibration, callSilent } } });
        const opened = OpenedMeeting.of(store, record);
        const current = spyOn(opened, "energy");
        try {
            current.mockResolvedValue({ calibration, share: () => 1 });
            expect(await opened.silentCallSpans()).toEqual(callSilent);
            current.mockResolvedValue({ calibration: { ...calibration, layout: "unknown" } });
            expect(await opened.silentCallSpans()).toEqual([]);
            expect(store.read(record.id)?.evidence?.channels?.callSilent).toEqual(callSilent);
        } finally {
            current.mockRestore();
        }
    });

    test("a channel preview keeps the echo's share capped where the sound of the call is lost", async () => {
        const { store, record } = await newRecord();
        const audioPath = join(mkdtempSync(join(tmpdir(), "meetings-preview-")), "call.wav");
        writeFileSync(audioPath, "");
        const calibration: ChannelCalibration = { layout: "left-mic", segments: { mic: 3, system: 3 } };
        const energy = spyOn(energyModule, "energyMicShareFor").mockImplementation(async () => ({ calibration }));
        const range = spyOn(echoModule, "echoForRange").mockImplementation(
            () => ({ cleanMicShare: 0.95 }) as echoModule.EchoMetric
        );

        try {
            const callLost = [{ fromSec: 0, toSec: 60 }];
            const opened = OpenedMeeting.of(store, record, {
                source: fakeSource({ evidence: { segments: [], speaking: [], files: [], audioPath, callLost } }),
                sourceMeetingId: "abc",
            });
            await opened.previewChannels({ preview: async () => ({ blocks: [] }) as never } as never);
            const { share } = await opened.energy();

            expect(share!(10, 12)).toBe(0.6);
            expect(share!(70, 72)).toBe(0.95);
        } finally {
            energy.mockRestore();
            range.mockRestore();
        }
    });

    test("the recording user is no room account when only one list of the meeting marks them", async () => {
        const name = "Meeting Room 4";
        const { store, record } = await newRecord({
            participants: [{ name, self: true, from: ["fake"] }],
            attendance: { from: "teams", people: [{ name, fromSec: 0, toSec: 60 }] },
        });

        expect(roomDeviceOffers({ store, history: [], minimum: 3, meeting: record })).toEqual([]);
    });

    test("calibrate stores the silent call spans of the energy read after the echo cache was collected", async () => {
        const { store, record } = await newRecord();
        const audioPath = join(mkdtempSync(join(tmpdir(), "meetings-calibrate-")), "call.wav");
        writeFileSync(audioPath, "");
        const calibration: ChannelCalibration = { layout: "left-mic", segments: { mic: 3, system: 3 } };
        // Before the echo cache there is no residual share; after it, the share reads the call as silent.
        const reads: MicEnergy[] = [{ calibration }, { calibration, share: () => 1 }];
        const energy = spyOn(energyModule, "energyMicShareFor").mockImplementation(async () => reads.shift() ?? {});
        const channels = spyOn(utilsEnergy, "channelEnergy").mockImplementation(async () => undefined);
        const echo = spyOn(echoModule, "collectEcho").mockImplementation(async () => undefined);
        // `callSilentSpans` asks for the spans only when the energy has a share.
        const silent = spyOn(utilsEnergy, "silentCallSpans").mockImplementation(() => [{ fromSec: 0, toSec: 60 }]);

        try {
            const opened = OpenedMeeting.of(store, record, {
                source: fakeSource({ evidence: { segments: [], speaking: [], files: [], audioPath } }),
                sourceMeetingId: "abc",
            });

            expect(await opened.calibrate()).toEqual(calibration);
            expect(store.read(record.id)?.evidence?.channels?.callSilent).toEqual([{ fromSec: 0, toSec: 60 }]);
        } finally {
            energy.mockRestore();
            channels.mockRestore();
            echo.mockRestore();
            silent.mockRestore();
        }
    });

    test("a FaceTime call history that is missing or unreadable is an unavailable platform", async () => {
        const home = mkdtempSync(join(tmpdir(), "meetings-facetime-"));
        const target = { title: "Planning", start: "2026-11-02T15:00:00.000Z" };

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
            await expect(faceTimePlatform.attendance(target)).rejects.toBeInstanceOf(AttendanceUnavailableError);
            const folder = join(home, "Library", "Application Support", "CallHistoryDB");
            mkdirSync(folder, { recursive: true });
            writeFileSync(join(folder, "CallHistory.storedata"), "not a database");
            await expect(faceTimePlatform.attendance(target)).rejects.toBeInstanceOf(AttendanceUnavailableError);
        });
    });

    test("the evidence drops the speaking readings on a platform without a speaking indicator", async () => {
        const { store, record } = await newRecord({ platform: "facetime" });
        const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });

        expect((await opened.evidence())?.speaking).toEqual([]);
        expect((await opened.sourceEvidence())?.speaking).toHaveLength(1);
    });

    test("collect is an explicit step: it stores the platform the source names", async () => {
        const { store, record } = await newRecord();
        const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });
        const outcome = await opened.collect();

        expect(outcome.notes).toEqual([{ ok: true, text: "platform: Google Meet" }]);
        expect(opened.record.platform).toBe("google-meet");
        expect(store.read(record.id)?.platform).toBe("google-meet");
    });
});

describe("CallTimeline", () => {
    test("an open stay reaches the meeting end instead of the last departure", async () => {
        const { store, record } = await newRecord({ end: "2026-11-02T16:00:00.000Z" });
        const saved = await CallTimeline.stored(record, store).store(
            store,
            {
                note: "fixture",
                presence: [
                    { name: "Voice A", fromSec: 0, toSec: Infinity },
                    { name: "Voice B", fromSec: 0, toSec: 1200 },
                ],
            },
            "teams"
        );
        expect(saved.attendance?.people.map((stay) => stay.toSec)).toEqual([3600, 1200]);
    });

    test("storing platform attendance refreshes persisted roster windows in the same write", async () => {
        const { store, record } = await newRecord({
            end: "2026-11-02T16:00:00.000Z",
            participants: [
                {
                    name: "Bob Example",
                    firstSeenSec: 600,
                    from: ["platform-roster"],
                    stays: [{ fromSec: 600, source: "platform-roster", confidence: 1 }],
                },
            ],
        });
        await CallTimeline.stored(record, store).store(
            store,
            {
                note: "fixture",
                presence: [{ name: "Bob Example", fromSec: -50, toSec: 2405, joinedAtExact: true, leftAtExact: true }],
            },
            "teams"
        );
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        expect(reopened.participants[0]).toMatchObject({
            firstSeenSec: 600,
            stays: [{ fromSec: 0, toSec: 2405, source: "attendance", confidence: 1 }],
        });
        expect(reopened.history.at(-1)?.command).toBe("attendance");
    });

    test("second 0 is the source's clock, else what the recorder stored, else the record's start", async () => {
        const { store, record } = await newRecord({
            recording: { clock: { source: "wisprflow", startedAt: "2026-11-02T15:00:02.000Z" } },
        });
        const fromSource = await CallTimeline.ofSource(record, store, { source: fakeSource(), sourceMeetingId: "abc" });

        expect(fromSource.clock).toEqual({
            startedAt: "2026-11-02T15:00:05.000Z",
            from: "source",
            source: "wisprflow",
        });
        expect(fromSource.secAt(Date.parse("2026-11-02T15:01:05.000Z"))).toBe(60);
        expect(CallTimeline.stored(record, store).clock.from).toBe("recording");

        const { record: bare } = await newRecord();
        expect(CallTimeline.stored(bare, store).clock).toEqual({ startedAt: bare.start, from: "record" });
        const timeless = await CallTimeline.ofSource(bare, store, {
            source: fakeSource({ clock: null }),
            sourceMeetingId: "abc",
        });
        expect(timeless.clock.from).toBe("record");
    });

    test("stores stays once, with the user under their own name and sections derived", async () => {
        const { store, record } = await newRecord({ end: "2026-11-02T15:01:30.000Z" });
        const timeline = CallTimeline.stored(record, store);
        const stored = await timeline.store(
            store,
            {
                presence: [
                    { name: "alice@example.com", self: true, fromSec: 0, toSec: Number.POSITIVE_INFINITY },
                    { name: "Petr Novák", fromSec: 30, toSec: 90 },
                ],
                note: "test",
            },
            "teams"
        );

        expect(stored.attendance?.people.map((stay) => [stay.name, stay.toSec])).toEqual([
            ["Alice Example", 90],
            ["Petr Novák", 90],
        ]);
        expect(stored.sections?.map((section) => section.present)).toEqual([
            ["Alice Example"],
            ["Alice Example", "Petr Novák"],
        ]);
    });
});

describe("attendance from a file", () => {
    const dir = mkdtempSync(join(tmpdir(), "attendance-file-"));
    const teams = join(dir, "teams.json");
    writeFileSync(
        teams,
        SafeJSON.stringify([
            {
                meeting: { title: "Planning", startedAt: "2026-11-02T15:00:00.000Z" },
                attendance: [
                    { name: "Petr Novák", joinedAt: "2026-11-02T15:00:30.000Z", leftAt: "2026-11-02T15:10:00.000Z" },
                ],
            },
        ])
    );
    const other = join(dir, "other.json");
    writeFileSync(other, SafeJSON.stringify({ people: [] }));
    const target = { title: "Planning", start: "2026-11-02T15:00:00.000Z" };

    test("a bare path is read by the platform whose format it fits, a prefix names the platform", async () => {
        const bare = await loadPresence(target, teams);
        const prefixed = await loadPresence(target, `teams:${teams}`);

        expect(bare.presence).toEqual([{ name: "Petr Novák", fromSec: 30, toSec: 600 }]);
        expect(prefixed.presence).toEqual(bare.presence);
    });

    test("a file in no known format, or a platform without a file format, is refused with the formats it knows", async () => {
        await expect(loadPresence(target, other)).rejects.toThrow("no known attendance format (teams:");
        await expect(loadPresence(target, `facetime:${teams}`)).rejects.toThrow("FaceTime has no attendance file");
    });
});

describe("the word check provider per language", () => {
    test("Slovak remains available when Czech is off or unavailable", async () => {
        const { WORD_LANGUAGES } = await import("./word-languages");
        const { wordCheckFor } = await import("./word-check");
        const cs = spyOn(WORD_LANGUAGES.cs!, "open").mockResolvedValue({ available: false, reason: "missing" });
        const dispose = () => {};
        const sk = spyOn(WORD_LANGUAGES.sk!, "open").mockResolvedValue({
            available: true,
            check: {
                provider: "fixture",
                language: "sk",
                verdict: () => ({ class: "unknown", count: 0 }),
                dispose,
            },
        });
        try {
            for (const czech of ["off", "hunspell"] as const) {
                const opened = await wordCheckFor({ perLanguage: (code) => (code === "cs" ? czech : "hunspell") }, [
                    { speaker: "A", startSec: 0, text: "ľahký môžem ďalej" },
                    { speaker: "B", startSec: 10, text: "ještě dobře děkuju" },
                ]);
                expect(opened.check?.verdict("ľahký").class).toBe("unknown");
                expect(opened.check?.verdict("ještě").class).toBe("spoken");
                opened.check?.dispose();
            }
            expect(sk).toHaveBeenCalledTimes(2);
        } finally {
            cs.mockRestore();
            sk.mockRestore();
        }
    });

    test("a Slovak word under a Czech speaker's label is known when somebody in the meeting speaks Slovak", async () => {
        const { WORD_LANGUAGES } = await import("./word-languages");
        const { wordCheckFor } = await import("./word-check");
        const checkOf = (language: string, known: string[]) => ({
            available: true as const,
            check: {
                provider: "fixture",
                language,
                verdict: (word: string) => ({
                    class: known.includes(word) ? ("dictionary" as const) : ("unknown" as const),
                    count: 0,
                }),
                dispose: () => {},
            },
        });
        const cs = spyOn(WORD_LANGUAGES.cs!, "open").mockResolvedValue(checkOf("cs", []));
        const sk = spyOn(WORD_LANGUAGES.sk!, "open").mockResolvedValue(checkOf("sk", ["rovnaký", "mrakoplav"]));
        const czech = { speaker: "A", startSec: 10, text: "ještě rovnaký zelnworp" };
        try {
            const mixed = await wordCheckFor("hunspell", [
                { speaker: "B", startSec: 0, text: "ľahký môžem ďalej" },
                czech,
            ]);
            expect(mixed.check?.verdict("rovnaký").class).toBe("dictionary");
            expect(mixed.check?.verdict("zelnworp").class).toBe("unknown");
            // A stem of a heard word is not looked up in the dictionaries of the other languages.
            expect(mixed.check?.verdict("rovnaký", { stemOf: "zelnworp" }).class).toBe("unknown");
            expect(allowsFuzzyTerm("mrakoplavu", mixed.check!)).toBe(true);
            const alone = await wordCheckFor("hunspell", [czech]);
            expect(alone.check?.verdict("rovnaký").class).toBe("unknown");
        } finally {
            cs.mockRestore();
            sk.mockRestore();
        }
    });

    test("each language uses its languages.<code>.wordCheck, and an unknown or missing one the default", async () => {
        const { configuredWordCheck, DEFAULT_WORD_CHECK, wordCheckFor } = await import("./word-check");
        const config = meetingsConfigSchema.parse({
            languages: { cs: { wordCheck: "off" }, sk: { wordCheck: "nonsense" } },
        });

        expect(configuredWordCheck(config, "cs")).toBe("off");
        expect(configuredWordCheck(config, "sk")).toBe(DEFAULT_WORD_CHECK);
        expect(configuredWordCheck(config, "de")).toBe(DEFAULT_WORD_CHECK);
        expect(
            (await wordCheckFor({ perLanguage: () => "off" }, [{ speaker: "A", startSec: 0, text: "Ahoj." }])).reason
        ).toBe("turned off for cs (languages.cs.wordCheck)");
    });
});

test("CLI suggestions use the shared runner and render its warnings", async () => {
    const { Command } = await import("commander");
    const runner = await import("./suggest-run");
    const { ui } = await import("@genesiscz/utils/cli/ui");
    const { out } = await import("@genesiscz/utils/logger");
    const { registerItemCommands } = await import("../commands/items");
    const { record } = await newRecord({ project: "work" });
    const resolve = spyOn(MeetingStore.prototype, "resolve").mockReturnValue(record);
    const run = spyOn(runner, "runSuggest").mockResolvedValue({
        fresh: [],
        retired: [],
        warnings: ["context fixture warning"],
        mode: { command: "suggest", mode: "legacy", from: "default" },
    });
    const warn = spyOn(ui, "warn").mockImplementation(() => {});
    const result = spyOn(out, "result").mockImplementation(() => {});
    try {
        const program = new Command();
        registerItemCommands(program);
        await program.parseAsync(
            [
                "suggest",
                record.id,
                "--rules",
                "terms",
                "--word-check",
                "off",
                "--attendance",
                "teams",
                "--attendance-id",
                "chat-b",
                "--json",
            ],
            {
                from: "user",
            }
        );
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0]).toMatchObject({
            record,
            rules: ["terms"],
            wordCheck: "off",
            attendance: "teams",
            attendanceId: "chat-b",
        });
        expect(warn).toHaveBeenCalledWith("context fixture warning");
        expect(result).toHaveBeenCalled();
    } finally {
        resolve.mockRestore();
        run.mockRestore();
        warn.mockRestore();
        result.mockRestore();
    }
});

test("CLI suggestions refuse bad options before the project question can change the meeting", async () => {
    const { Command } = await import("commander");
    const runner = await import("./suggest-run");
    const { ui } = await import("@genesiscz/utils/cli/ui");
    const { registerItemCommands } = await import("../commands/items");
    const { record } = await newRecord({});
    const resolve = spyOn(MeetingStore.prototype, "resolve").mockReturnValue(record);
    const run = spyOn(runner, "runSuggest");
    const err = spyOn(ui, "err").mockImplementation(() => {});
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    const exitCode = process.exitCode;
    try {
        for (const args of [
            ["--rules", "nonsense"],
            ["--attendance-id", "chat-b"],
        ]) {
            const program = new Command();
            registerItemCommands(program);
            await program.parseAsync(["suggest", record.id, ...args], { from: "user" });
        }

        expect(run).not.toHaveBeenCalled();
        expect(err.mock.calls.map(([message]) => String(message))).toEqual([
            expect.stringContaining("Unknown rule set nonsense"),
            expect.stringContaining("--attendance-id requires --attendance"),
        ]);
    } finally {
        process.exitCode = exitCode;
        resolve.mockRestore();
        run.mockRestore();
        err.mockRestore();
        raw.mockRestore();
    }
});

describe("suggest attendance resilience", () => {
    test("a failed automatic attendance lookup stays recorded when suggestions fall back to the roster", async () => {
        const { store, record } = await newRecord({
            platform: "teams",
            participants: [{ name: "Alice Example", self: true, firstSeenSec: 0, from: [] }],
        });
        const { MEETING_PLATFORMS } = await import("./platforms");
        const reader = spyOn(MEETING_PLATFORMS.teams, "attendance").mockRejectedValue(
            new AttendanceUnavailableError("Fixture attendance missing")
        );
        try {
            const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });
            await opened.collect();
            await opened.suggestionPresence({ warnings: [] });
            const { attendanceDetail } = await import("./opened-meeting");
            expect(attendanceDetail(new MeetingStore(store.storage).read(record.id)!)).toBe(
                "attendance not collected: Fixture attendance missing"
            );
        } finally {
            reader.mockRestore();
        }
    });
    test("a failed history write keeps the attendance warning and the roster fallback", async () => {
        const { store, record } = await newRecord();
        const { MEETING_PLATFORMS } = await import("./platforms");
        const reader = spyOn(MEETING_PLATFORMS.teams, "attendance").mockRejectedValue(
            new AttendanceUnavailableError("Fixture chat missing")
        );
        const write = spyOn(store, "updateIf").mockRejectedValue(new Error("fixture disk full"));
        const warn = spyOn(openedMeetingLog, "warn").mockImplementation(() => undefined);
        try {
            const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });
            const warnings: string[] = [];
            expect(await opened.suggestionPresence({ attendance: "teams", warnings })).toBeUndefined();
            expect(warnings).toHaveLength(1);
            expect(write).toHaveBeenCalled();
            // The failed write is logged with its error and meeting, never swallowed.
            expect(warn).toHaveBeenCalledWith(
                { err: expect.objectContaining({ message: "fixture disk full" }), meeting: record.id },
                "the attendance attempt could not be written to the history"
            );
        } finally {
            warn.mockRestore();
            write.mockRestore();
            reader.mockRestore();
        }
    });
    test("attendance failures survive reopening and a later successful lookup clears the warning", async () => {
        const { store, record } = await newRecord();
        const { MEETING_PLATFORMS } = await import("./platforms");
        const reader = spyOn(MEETING_PLATFORMS.teams, "attendance").mockRejectedValue(
            new AttendanceUnavailableError("Fixture chat missing")
        );
        try {
            const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });
            const warnings: string[] = [];
            await opened.suggestionPresence({ attendance: "teams", warnings });
            const reopened = new MeetingStore(store.storage).read(record.id)!;
            expect(attendanceWarning(reopened)).toBe(warnings[0]);
            expect(reopened.history.at(-1)?.command).toBe("attendance-failed");
            const history = reopened.history.length;
            await opened.suggestionPresence({ attendance: "teams", warnings: [] });
            expect(new MeetingStore(store.storage).read(record.id)?.history).toHaveLength(history);
            reader.mockResolvedValue({ presence: [], note: "fixture recovered" });
            await OpenedMeeting.of(store, reopened, {
                source: fakeSource(),
                sourceMeetingId: "abc",
            }).suggestionPresence({ attendance: "teams", warnings: [] });
            const recovered = new MeetingStore(store.storage).read(record.id)!;
            expect(attendanceWarning(recovered)).toBeUndefined();
            expect(recovered.history.at(-1)?.command).toBe("attendance-recovered");
        } finally {
            reader.mockRestore();
        }
    });
    test("the rows warn in one short sentence; the full text with its commands is the detail (U3)", async () => {
        const { attendanceDetail } = await import("./opened-meeting");
        const { store, record } = await newRecord({ platform: "teams" });
        const full =
            'attendance not collected: tools ms-teams meetings attendance "Planning" failed: Could not resolve a single meeting chat. Pass --id.\ntools ms-teams meetings meetings list';
        const failed = await store.update(record.id, { command: "attendance-failed", change: full }, () => {});

        expect(attendanceWarning(failed)).toBe(
            "Microsoft Teams did not say who joined, so the people come from the transcript."
        );
        expect(attendanceDetail(failed)).toBe(full);

        const { MEETING_PLATFORMS } = await import("./platforms");
        const reader = spyOn(MEETING_PLATFORMS.teams, "attendance").mockRejectedValue(
            new AttendanceUnavailableError("Fixture chat missing. Run tools ms-teams meetings meetings list")
        );
        try {
            const warnings: string[] = [];
            await OpenedMeeting.of(store, failed, { source: fakeSource(), sourceMeetingId: "abc" }).suggestionPresence({
                attendance: "teams",
                warnings,
            });
            const saved = new MeetingStore(store.storage).read(record.id)!;

            // The suggest run and the rows say the same sentence, so the window shows it once.
            expect(warnings).toEqual([attendanceWarning(saved)!]);
            for (const text of warnings) {
                expect(text).not.toContain("tools ");
                expect(text).not.toMatch(/\bE\d\b/u);
            }
            expect(attendanceDetail(saved)).toContain("tools ms-teams meetings meetings list");
        } finally {
            reader.mockRestore();
        }
    });
    test("edited copies look up the source title and clock", async () => {
        const { MEETING_PLATFORMS } = await import("./platforms");
        const reader = spyOn(MEETING_PLATFORMS.teams, "attendance").mockResolvedValue({
            presence: [],
            note: "fixture",
        });
        try {
            for (const title of ["Planning", "Edited automatic copy"]) {
                const { store, record } = await newRecord({ title });
                await OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" }).presence(
                    "teams"
                );
            }
            expect(reader.mock.calls.map(([target]) => target)).toEqual([
                { title: "Planning", start: "2026-11-02T15:00:05.000Z" },
                { title: "Planning", start: "2026-11-02T15:00:05.000Z" },
            ]);
        } finally {
            reader.mockRestore();
        }
    });

    test.each(["none", "ambiguous"] as const)(
        "Teams attendance resolution %s shares its first three candidates with suggest and the stored warning",
        async (status) => {
            const cli = await import("@genesiscz/utils/cli");
            const { runSuggest } = await import("./suggest-run");
            const { store, record } = await newRecord();
            const source = fakeSource();
            const meeting = await source.load("abc");
            const load = spyOn(source, "load").mockResolvedValue({
                ...meeting,
                transcript: [{ speaker: "Alice Example", startSec: 12, text: "A kubernetu zítra." }],
            });
            const opened = OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" });
            const dictionary = spyOn(opened, "dictionary").mockResolvedValue({
                abbrExpansion: "every",
                fuzzy: { apply: 0.95, suggest: 0.8 },
                entries: [{ type: "term", value: "Kubernetes" }],
            });
            const of = spyOn(OpenedMeeting, "of").mockReturnValue(opened);
            const collect = spyOn(opened, "collectWhenIncomplete").mockResolvedValue(record);
            const candidates =
                status === "none"
                    ? []
                    : ["chat-a", "chat-b", "chat-c", "chat-d"].map((id, i) => ({
                          id,
                          title: "Paper Kite Review",
                          lastCallAt: i === 2 ? null : new Date(Date.parse(record.start) - i * 60_000).toISOString(),
                          participantCount: i + 2,
                          command: `tools ms-teams meetings attendance --id ${id}`,
                      }));
            const exec = spyOn(cli, "execTool").mockResolvedValue({
                success: false,
                exitCode: 1,
                stdout: SafeJSON.stringify({ status, candidates }),
                stderr: "reader diagnostic on stderr",
            });
            try {
                const result = await runSuggest({
                    store,
                    record,
                    rules: ["terms"],
                    attendance: "teams",
                    wordCheck: "off",
                    mode: "legacy",
                });
                const { attendanceDetail } = await import("./opened-meeting");
                const saved = new MeetingStore(store.storage).read(record.id)!;
                // The run warns in the rows' one sentence; the stored detail keeps the candidates and their commands.
                expect(result.warnings).toContain(attendanceWarning(saved)!);
                expect(attendanceWarning(saved)).not.toContain("tools ");
                const warning = attendanceDetail(saved);
                expect(warning).toContain("attendance unavailable");
                expect(warning).not.toContain("reader diagnostic on stderr");
                expect(exec.mock.calls.some(([args]) => args.includes("list"))).toBe(false);
                if (status === "ambiguous") {
                    for (const candidate of candidates.slice(0, 3)) {
                        expect(warning).toContain(candidate.title);
                        expect(warning).toContain(candidate.command);
                        expect(warning).toContain(`${candidate.participantCount} participants`);
                    }
                    expect(warning).toContain("last call unknown");
                    expect(warning).toContain("--attendance-id");
                    expect(warning!.indexOf("chat-a")).toBeLessThan(warning!.indexOf("chat-b"));
                    expect(warning!.indexOf("chat-b")).toBeLessThan(warning!.indexOf("chat-c"));
                    expect(warning).not.toContain("chat-d");
                } else {
                    expect(warning).toContain("No matching meeting chats");
                }
                expect(result.fresh.length).toBeGreaterThan(0);
                expect(new MeetingStore(store.storage).read(record.id)?.items).toEqual(result.fresh);
            } finally {
                exec.mockRestore();
                load.mockRestore();
                dictionary.mockRestore();
                collect.mockRestore();
                of.mockRestore();
            }
        }
    );
});

test("an exact attendance id reaches the Teams reader and chooses only that fixture chat", async () => {
    const cli = await import("@genesiscz/utils/cli");
    const { store, record } = await newRecord();
    const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });
    const exec = spyOn(cli, "execTool").mockImplementation(async (args) => ({
        success: true,
        exitCode: 0,
        stderr: "",
        stdout: SafeJSON.stringify([
            {
                meeting: {
                    title: "Planning B",
                    startedAt: "2026-11-02T15:00:05.000Z",
                    endedAt: "2026-11-02T15:10:05.000Z",
                },
                attendance: [
                    {
                        name: args.includes("chat-b") ? "Bob Example" : "Carol Example",
                        joinedAt: "2026-11-02T15:00:05.000Z",
                        leftAt: "2026-11-02T15:10:05.000Z",
                    },
                ],
            },
        ]),
    }));
    try {
        expect(await opened.presence("teams", "chat-b")).toEqual([{ name: "Bob Example", fromSec: 0, toSec: 600 }]);
        expect(exec.mock.calls[0][0]).toEqual(["ms-teams", "meetings", "attendance", "--id", "chat-b", "--json"]);
        expect(exec).toHaveBeenCalledTimes(1);
        expect(await opened.presence("teams", " chat-b ")).toEqual([{ name: "Bob Example", fromSec: 0, toSec: 600 }]);
        const { runSuggest } = await import("./suggest-run");
        const of = spyOn(OpenedMeeting, "of").mockReturnValue(opened);
        const collect = spyOn(opened, "collectWhenIncomplete").mockResolvedValue(record);
        try {
            const result = await runSuggest({ store, record, rules: [], attendance: "teams", attendanceId: "chat-b" });
            expect(result.warnings).toEqual([]);
            expect(exec.mock.calls.at(-1)?.[0]).toEqual([
                "ms-teams",
                "meetings",
                "attendance",
                "--id",
                "chat-b",
                "--json",
            ]);
            // One opened meeting reads one chat's attendance once, whichever step asks for it again.
            expect(exec).toHaveBeenCalledTimes(1);
        } finally {
            of.mockRestore();
            collect.mockRestore();
        }
    } finally {
        exec.mockRestore();
    }
});

test("a Teams cache older than the call is synced once, and the retry finds the attendance", async () => {
    const cli = await import("@genesiscz/utils/cli");
    const { store, record } = await newRecord();
    const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });
    let syncs = 0;
    const exec = spyOn(cli, "execTool").mockImplementation(async (args) => {
        if (args.includes("sync")) {
            syncs += 1;
            return { success: true, exitCode: 0, stderr: "", stdout: "" };
        }

        // Before the sync the cache holds no chat of this title.
        if (syncs === 0) {
            return {
                success: false,
                exitCode: 1,
                stderr: "",
                stdout: SafeJSON.stringify({ status: "none", candidates: [] }),
            };
        }

        return {
            success: true,
            exitCode: 0,
            stderr: "",
            stdout: SafeJSON.stringify([
                {
                    meeting: {
                        title: "Planning",
                        startedAt: "2026-11-02T15:00:05.000Z",
                        endedAt: "2026-11-02T15:10:05.000Z",
                    },
                    attendance: [
                        {
                            name: "Bob Example",
                            joinedAt: "2026-11-02T15:00:05.000Z",
                            leftAt: "2026-11-02T15:10:05.000Z",
                        },
                    ],
                },
            ]),
        };
    });
    try {
        expect(await opened.presence("teams")).toEqual([{ name: "Bob Example", fromSec: 0, toSec: 600 }]);
        expect(exec.mock.calls.map(([args]) => args.slice(0, 2).join(" "))).toEqual([
            "ms-teams meetings",
            "ms-teams meetings",
            "ms-teams sync",
            "ms-teams meetings",
        ]);
    } finally {
        exec.mockRestore();
    }
});

describe("w_kq5d83cz: a Teams recording whose title names no chat", () => {
    const start = "2026-11-02T15:00:05.000Z";
    const call = {
        meeting: { title: "Kite Review", startedAt: "2026-11-02T15:02:05.000Z", endedAt: "2026-11-02T15:12:05.000Z" },
        attendance: [{ name: "Bob Example", joinedAt: "2026-11-02T15:02:05.000Z", leftAt: "2026-11-02T15:12:05.000Z" }],
    };
    const choice = (title: string) => ({
        id: `chat-${title}`,
        title,
        lastCallAt: start,
        participantCount: 3,
        command: `tools ms-teams meetings attendance --id chat-${title}`,
    });
    /** Runs the lookup against a cache that never knows the title; `byTime` answers `--at`, by the syncs so far. */
    async function lookUp(byTime: (syncs: number) => unknown, selection?: { id: string }) {
        const cli = await import("@genesiscz/utils/cli");
        const { teamsPlatform } = await import("./platforms/teams");
        let syncs = 0;
        const none = { status: "none", candidates: [] };
        const exec = spyOn(cli, "execTool").mockImplementation(async (args) => {
            const synced = args.includes("sync");
            syncs += synced ? 1 : 0;
            const answer = synced ? [] : args.includes("--at") ? (byTime(syncs) ?? none) : none;
            const success = Array.isArray(answer);
            return { success, exitCode: success ? 0 : 1, stderr: "", stdout: SafeJSON.stringify(answer) };
        });

        try {
            const found = await teamsPlatform
                .attendance({ title: "Untitled 3", start }, selection)
                .catch((error: Error) => error.message);
            return { found, calls: exec.mock.calls.map(([args]) => args.slice(1).join(" ")) };
        } finally {
            exec.mockRestore();
        }
    }
    const title = "meetings attendance Untitled 3 --json";
    const time = `meetings attendance --at ${start} --json`;

    test("gets the one call that started at its time, before any sync, and the note says how", async () => {
        const { found, calls } = await lookUp(() => [call]);
        expect(found).toMatchObject({
            presence: [{ name: "Bob Example", fromSec: 120, toSec: 720 }],
            note: expect.stringContaining("found by the start time of the call"),
        });
        expect(calls).toEqual([title, time]);
    });

    test("asks by time again after the one sync", async () => {
        const { found, calls } = await lookUp((syncs) => (syncs ? [call] : undefined));
        expect(found).toMatchObject({ note: expect.stringContaining("after one tools ms-teams sync") });
        expect(calls).toEqual([title, time, "sync", title, time]);
    });

    test("offers several calls as a choice, and a chosen chat id never falls back to the time", async () => {
        const several = await lookUp(() => ({ status: "ambiguous", candidates: [choice("One"), choice("Two")] }));
        expect(several.found).toContain("--id chat-Two");
        expect(several.calls).toEqual([title, time]);
        const chosen = await lookUp(() => [call], { id: "chat-x" });
        expect(chosen.calls).toEqual([
            "meetings attendance --id chat-x --json",
            "sync",
            "meetings attendance --id chat-x --json",
        ]);
    });
});

test("the Teams no-match hint names the chat id flag of attendance and of suggest", async () => {
    const { TEAMS_CHAT_ID_HINT, teamsCacheLacksCall } = await import("./platforms/teams");

    expect(TEAMS_CHAT_ID_HINT).toContain("--from teams --id <threadId>");
    expect(TEAMS_CHAT_ID_HINT).toContain("--attendance teams --attendance-id <threadId>");
    // Several matching chats are the user's choice, never a reason to sync.
    const answer = (status: string) => ({ success: false, stdout: SafeJSON.stringify({ status, candidates: [] }) });
    expect(teamsCacheLacksCall(answer("none"), null)).toBe(true);
    expect(teamsCacheLacksCall(answer("ambiguous"), null)).toBe(false);
    expect(teamsCacheLacksCall({ success: true, stdout: "[]" }, null)).toBe(true);
});

test("suggest's exact attendance id reaches the automatic collection, so the record keeps that chat's attendance", async () => {
    const cli = await import("@genesiscz/utils/cli");
    const { runSuggest } = await import("./suggest-run");
    const { store, record } = await newRecord({ platform: "teams" });
    const opened = OpenedMeeting.of(store, record, { source: fakeSource(), sourceMeetingId: "abc" });
    const of = spyOn(OpenedMeeting, "of").mockReturnValue(opened);
    // Any lookup without the chosen id finds chat A, whose attendance names another person.
    const exec = spyOn(cli, "execTool").mockImplementation(async (args) => ({
        success: true,
        exitCode: 0,
        stderr: "",
        stdout: SafeJSON.stringify([
            {
                meeting: {
                    title: "Planning",
                    startedAt: "2026-11-02T15:00:05.000Z",
                    endedAt: "2026-11-02T15:10:05.000Z",
                },
                attendance: [
                    {
                        name: args.includes("chat-b") ? "Bob Example" : "Carol Example",
                        joinedAt: "2026-11-02T15:00:05.000Z",
                        leftAt: "2026-11-02T15:10:05.000Z",
                    },
                ],
            },
        ]),
    }));
    try {
        await runSuggest({ store, record, rules: [], attendance: "teams", attendanceId: "chat-b" });
        const lookups = exec.mock.calls.map(([args]) => args).filter((args) => args.includes("attendance"));
        expect(lookups.length).toBeGreaterThan(0);
        expect(lookups.every((args) => args.includes("chat-b"))).toBe(true);
        expect(store.read(record.id)?.attendance?.people.map((stay) => stay.name)).toEqual(["Bob Example"]);

        // A file (or another platform) is the run's own attendance: collection keeps none and looks nothing up.
        of.mockRestore();
        const other = await newRecord({ platform: "teams" });
        exec.mockClear();
        const outcome = await OpenedMeeting.of(other.store, other.record, {
            source: fakeSource(),
            sourceMeetingId: "abc",
        }).collect({ attendance: { spec: join(other.store.root, "attendance.csv") } });
        expect(exec).not.toHaveBeenCalled();
        expect(outcome.notes.map((note) => note.text).join("\n")).toContain("so none is kept on the record");
        expect(other.store.read(other.record.id)?.attendance).toBeUndefined();
    } finally {
        exec.mockRestore();
        of.mockRestore();
    }
});

test("a failed automatic collection is a warning of the suggest result, and a terms-only run judges no indicator gap", async () => {
    const { runSuggest } = await import("./suggest-run");
    const { store, record } = await newRecord();
    const source = fakeSource();
    const meeting = await source.load("abc");
    const load = spyOn(source, "load").mockResolvedValue({
        ...meeting,
        transcript: Array.from({ length: 10 }, (_, index) => ({
            speaker: "Alice Example",
            startSec: index * 10,
            text: "A long enough line.",
        })),
    });
    const opened = OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" });
    const of = spyOn(OpenedMeeting, "of").mockReturnValue(opened);
    const collect = spyOn(opened, "collect").mockResolvedValue({
        record,
        notes: [
            { ok: true, text: "platform: Teams" },
            { ok: false, text: "attendance not collected: fixture refused" },
        ],
    });
    try {
        const result = await runSuggest({ store, record, rules: ["terms"], wordCheck: "off" });

        expect(result.warnings).toContain("attendance not collected: fixture refused");
        expect(
            result.warnings.some((warning) => warning.startsWith("The meeting app did not show who was speaking"))
        ).toBe(false);
    } finally {
        collect.mockRestore();
        of.mockRestore();
        load.mockRestore();
    }
});

test("suggest keeps the cached voice matches when the echo cache wraps the energy share", async () => {
    const echoModule = await import("@genesiscz/utils/meetings/echo");
    const { runSuggest } = await import("./suggest-run");
    const { store, record } = await newRecord();
    const source = fakeSource();
    const meeting = await source.load("abc");
    const load = spyOn(source, "load").mockResolvedValue({
        ...meeting,
        speakers: [{ speakerId: 1, name: "Bob Example", origin: "platform" }],
        transcript: [{ speaker: "Bob Example", startSec: 10, text: "The harbor plan is ready." }],
    });
    const opened = OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" });
    const of = spyOn(OpenedMeeting, "of").mockReturnValue(opened);
    const collect = spyOn(opened, "collect").mockResolvedValue({ record, notes: [] });
    const evidence = spyOn(opened, "evidence").mockResolvedValue({
        selfName: "Alice Example",
        segments: [{ startSec: 0, endSec: 60, channel: "system" }],
        speaking: [],
        files: [],
        audioPath: join(tmpdir(), "missing-fixture-recording.wav"),
    });
    const share = Object.assign((_fromSec: number, _toSec: number): number | undefined => 0.1, {
        voice: () => ({
            model: "fixture:v1",
            quality: "matched" as const,
            person: "Carol Example",
            candidates: [{ person: "Carol Example", score: 0.9 }],
            reason: "threshold and margin met",
        }),
    });
    const energy = spyOn(opened, "energy").mockResolvedValue({
        share,
        calibration: { layout: "left-mic", segments: { mic: 0, system: 1 } },
    });
    const echo = spyOn(echoModule, "collectEcho").mockResolvedValue({ ranges: [] } as never);
    const range = spyOn(echoModule, "echoForRange").mockReturnValue(undefined);
    try {
        const result = await runSuggest({ store, record, rules: ["evidence"] });

        expect(
            result.fresh.some(
                (item) =>
                    item.kind === "speaker-range" && item.speaker === "Carol Example" && item.rules.includes("voice")
            )
        ).toBe(true);
    } finally {
        range.mockRestore();
        echo.mockRestore();
        energy.mockRestore();
        evidence.mockRestore();
        collect.mockRestore();
        of.mockRestore();
        load.mockRestore();
    }
});

test("suggest attendance recovery preserves validation and source failures", async () => {
    const { store, record } = await newRecord();
    const source = fakeSource();
    const opened = OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" });
    const warnings: string[] = [];
    for (const options of [
        { attendance: "/missing-attendance-fixture.json" },
        { attendance: "google-meet" },
        { attendanceId: "chat-b" },
        { attendance: "facetime", attendanceId: "chat-b" },
        { attendance: "teams", attendanceId: " " },
        { attendance: "teams:/missing-attendance-fixture.json", attendanceId: "chat-b" },
    ]) {
        await expect(opened.suggestionPresence({ ...options, warnings })).rejects.toThrow();
    }
    const broken = spyOn(source, "load").mockRejectedValue(new Error("source failure"));
    try {
        const unreadable = OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" });
        await expect(unreadable.suggestionPresence({ attendance: "teams", warnings })).rejects.toThrow(
            "source failure"
        );
        expect(warnings).toEqual([]);
    } finally {
        broken.mockRestore();
    }
});

test("all opened readers share independently identified goodbye windows without rewriting stored attendance", async () => {
    const { store, record } = await newRecord({
        platform: "teams",
        attendance: {
            from: "fixture",
            people: [
                { name: "Carol Example", fromSec: 0, toSec: 90, leftAtExact: false },
                { name: "Bob Example", fromSec: 0, toSec: 90, leftAtExact: false },
            ],
        },
    });
    const source = fakeSource({
        evidence: {
            selfName: "Alice Example",
            platform: "teams",
            segments: [{ startSec: 0, endSec: 90, channel: "system" }],
            speaking: [
                { tSec: 10, speaking: ["Carol Example"] },
                { tSec: 60, speaking: ["Bob Example"] },
            ],
            files: [],
        },
    });
    const meeting = await source.load("abc");
    if (!meeting) {
        throw new Error("fixture meeting missing");
    }
    const modified = {
        ...source,
        load: async () => ({
            ...meeting,
            transcript: [
                { speaker: "Alice Example", startSec: 0, text: "Začneme." },
                { speaker: "Carol Example", startSec: 10, text: "Já vám mizím." },
                { speaker: "Alice Example", startSec: 15, text: "Jo, čau." },
                { speaker: "Carol Example", startSec: 60, text: "Tak to prosím pošleme zítra ráno." },
            ],
        }),
    };
    const before = SafeJSON.stringify(store.read(record.id));
    const opened = OpenedMeeting.of(store, record, { source: modified, sourceMeetingId: "abc" });
    const presence = await opened.presence();
    expect(presence?.find((stay) => stay.name === "Carol Example")?.toSec).toBe(10);
    expect(presence?.find((stay) => stay.name === "Bob Example")?.toSec).toBe(90);
    expect(SafeJSON.stringify(new MeetingStore(store.storage).read(record.id))).toBe(before);
    await store.update(record.id, { command: "test", change: "exact platform leave" }, (next) => {
        next.attendance!.people[0]!.toSec = 12;
        next.attendance!.people[0]!.leftAtExact = true;
    });
    const exact = new MeetingStore(store.storage).read(record.id)!;
    const exactBefore = SafeJSON.stringify(exact);
    const exactPresence = await OpenedMeeting.of(store, exact, { source: modified, sourceMeetingId: "abc" }).presence();
    expect(exactPresence?.find((stay) => stay.name === "Carol Example")?.toSec).toBe(12);
    expect(SafeJSON.stringify(new MeetingStore(store.storage).read(record.id))).toBe(exactBefore);
});

test("collect persists only a canonically identified departure and read-only presence retains it", async () => {
    const { store, record } = await newRecord({
        participants: [
            { name: "Alice Example", self: true, firstSeenSec: 0, from: ["platform-roster"] },
            { name: "Bob Example", firstSeenSec: 0, from: ["platform-roster"] },
        ],
    });
    const source = fakeSource({
        evidence: {
            selfName: "Alice Example",
            segments: [{ startSec: 0, endSec: 100, channel: "system" }],
            speaking: [],
            files: [],
        },
    });
    const base = await source.load("abc");
    source.load = async () => ({
        ...base,
        transcript: [
            { speaker: "Alice Example", startSec: 0, text: "Začneme." },
            { speaker: "Voice", startSec: 40, text: "Hele, já už musím, mějte se." },
            { speaker: "Alice Example", startSec: 45, text: "Díky, čau." },
            { speaker: "Voice", startSec: 90, text: "Tak budeme pokračovat." },
        ],
    });
    const opened = OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" });
    await opened.collect();
    const reopened = new MeetingStore(store.storage).read(record.id)!;
    expect(reopened.participants.find((one) => one.name === "Bob Example")?.stays).toEqual([
        { fromSec: 0, toSec: 40, source: "platform-roster", leaveSource: "goodbye", confidence: 0.8 },
    ]);
    const before = readFileSync(store.path(record.id), "utf8");
    expect(
        (await OpenedMeeting.of(store, reopened, { source, sourceMeetingId: "abc" }).presence())?.find(
            (stay) => stay.name === "Bob Example"
        )?.toSec
    ).toBe(40);
    expect(readFileSync(store.path(record.id), "utf8")).toBe(before);
    await OpenedMeeting.of(store, reopened, { source, sourceMeetingId: "abc" }).collect();
    expect(new MeetingStore(store.storage).read(record.id)!.participants).toEqual(reopened.participants);
    expect(readFileSync(store.path(record.id), "utf8")).toBe(before);
});

test("a final call-channel goodbye uses a matched voice and later speech reopens the stay", async () => {
    const { store, record } = await newRecord({
        participants: [
            { name: "River Example", self: true, firstSeenSec: 0, from: ["platform-roster"] },
            { name: "Sky Example", firstSeenSec: 10, from: ["platform-roster"] },
            { name: "Lake Example", firstSeenSec: 0, from: ["platform-roster"] },
        ],
    });
    const source = fakeSource({
        evidence: {
            selfName: "River Example",
            segments: [{ startSec: 0, endSec: 3000, channel: "system" }],
            speaking: [],
            files: [],
        },
    });
    const meeting = await source.load("abc");
    source.load = async () => ({
        ...meeting,
        transcript: [
            { speaker: "Room", startSec: 0, text: "Welcome." },
            { speaker: "Remote", startSec: 2400, text: "I have to go." },
            { speaker: "Room", startSec: 2403, text: "Thanks." },
            { speaker: "Other", startSec: 2500, text: "One more question." },
        ],
    });
    let later = false;
    const collect = async () => {
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        const opened = OpenedMeeting.of(store, reopened, { source, sourceMeetingId: "abc" });
        const share = Object.assign(() => 0.1, {
            voice: (sec: number) =>
                sec === 2400 || (later && sec === 2500)
                    ? {
                          person: "Sky Example",
                          quality: "matched" as const,
                          candidates: [],
                          model: "fixture",
                          reason: "matched",
                      }
                    : undefined,
        });
        spyOn(opened, "energy").mockResolvedValue({ share });
        await opened.collect();
        return new MeetingStore(store.storage).read(record.id)!.participants.map((person) => person.stays?.[0]);
    };
    const first = await collect();
    expect(first[1]).toEqual({
        fromSec: 10,
        toSec: 2400,
        source: "platform-roster",
        leaveSource: "goodbye",
        confidence: 0.8,
    });
    expect(first[2]?.toSec).toBeUndefined();
    expect(await collect()).toEqual(first);
    later = true;
    expect((await collect())[1]).toEqual({ fromSec: 10, source: "platform-roster", confidence: 1 });
});

test("a bare farewell that ends a person's own label ends the stay in every reader", async () => {
    const { store, record } = await newRecord({
        platform: "teams",
        attendance: {
            from: "fixture",
            people: [
                { name: "Sky Example", fromSec: 0, toSec: 1200, leftAtExact: false },
                { name: "Lake Example", fromSec: 0, toSec: 1200, leftAtExact: false },
            ],
        },
    });
    const sky = Array.from({ length: 20 }, (_, i) => ({
        speaker: "Sky Example",
        startSec: i * 10,
        text: i === 19 ? "Čau." : "We look at the next point now.",
    }));
    const lake = Array.from({ length: 30 }, (_, i) => ({
        speaker: "Lake Example",
        startSec: 200 + i * 30,
        text: "And then the next one.",
    }));
    const source = fakeSource({
        evidence: {
            selfName: "River Example",
            platform: "teams",
            segments: [{ startSec: 0, endSec: 1200, channel: "system" }],
            speaking: [
                ...[5, 15, 25, 35].map((tSec) => ({ tSec, speaking: ["Sky Example"] })),
                ...[500, 700].map((tSec) => ({ tSec, speaking: ["Lake Example"] })),
            ],
            files: [],
        },
    });
    const meeting = await source.load("abc");
    source.load = async () => ({ ...meeting, transcript: [...sky, ...lake] });
    const presence = await OpenedMeeting.of(store, record, { source, sourceMeetingId: "abc" }).presence();
    expect(presence?.find((stay) => stay.name === "Sky Example")?.toSec).toBeLessThan(210);
});

describe("the record's own copy of its source", () => {
    const ref = { sourceId: "wisprflow", sourceMeetingId: "abc" };

    test("a read saves the copy, and a source that later fails answers from it", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        const live = fakeSource();
        const backed = copyBackedSource(live, folder);
        const meeting = await backed.load("abc");
        await backed.evidence("abc");
        await backed.recordingClock("abc");
        expect(readSourceCopy(folder, "meeting", ref)?.value.transcript).toHaveLength(2);
        const savedAt = readSourceCopy(folder, "meeting", ref)?.savedAt;
        await backed.load("abc");
        // An unchanged answer leaves the file as it was.
        expect(readSourceCopy(folder, "meeting", ref)?.savedAt).toBe(savedAt);

        const gone: TranscriptSource = {
            ...live,
            load: async () => {
                throw new Error("the import was removed");
            },
            revision: async () => {
                throw new Error("the import was removed");
            },
            // Wispr answers null when the meeting's raw folder is gone.
            evidence: async () => null,
            recordingClock: async () => {
                throw new Error("the import was removed");
            },
        };
        const fallback = copyBackedSource(gone, folder);
        expect(await fallback.load("abc")).toEqual(meeting);
        expect((await fallback.evidence("abc"))?.selfName).toBe("Alice Example");
        expect((await fallback.recordingClock("abc"))?.startedAt).toBe("2026-11-02T15:00:05.000Z");
        expect(await fallback.revision("abc")).toStartWith("source-copy:");
        // A copy of another meeting never answers.
        await expect(fallback.load("other")).rejects.toThrow("the import was removed");

        const opened = OpenedMeeting.of(store, record, { source: fallback, sourceMeetingId: "abc" });
        expect((await opened.meeting()).transcript.map((entry) => entry.text)).toEqual(["Ahoj.", "Čau."]);
    });

    test("once the record keeps a copy, a read stays on this Mac and never asks a remote service", async () => {
        const { store, record } = await newRecord();
        const live = fakeSource();
        const load = spyOn(live, "load");
        const clock = spyOn(live, "recordingClock");
        const backed = copyBackedSource(live, store.folder(record.id));
        await backed.load("abc");
        expect(load).toHaveBeenLastCalledWith("abc", {});
        await backed.load("abc");
        await backed.recordingClock("abc");
        expect(load).toHaveBeenLastCalledWith("abc", { remote: false });
        expect(clock).toHaveBeenLastCalledWith("abc", { remote: false });
    });

    test("the first read of an older record saves the evidence and the clock while the source may still go remote", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        const live = fakeSource();
        // Like an MCP-only Wispr meeting: a read limited to this Mac fails.
        const remoteOnly: TranscriptSource = {
            ...live,
            load: async (id, options) => {
                if (options?.remote === false) {
                    throw new Error("not on this Mac");
                }

                return live.load(id);
            },
            recordingClock: async (id, options) => {
                if (options?.remote === false) {
                    throw new Error("not on this Mac");
                }

                return live.recordingClock(id);
            },
        };
        const backed = copyBackedSource(remoteOnly, folder);
        await backed.load("abc");
        expect(readSourceCopy(folder, "evidence", ref)?.value?.selfName).toBe("Alice Example");
        expect(readSourceCopy(folder, "clock", ref)?.value?.startedAt).toBe("2026-11-02T15:00:05.000Z");
        expect((await backed.recordingClock("abc"))?.startedAt).toBe("2026-11-02T15:00:05.000Z");
    });

    test("a copy cut short is ignored, and the next answer replaces it", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        const backed = copyBackedSource(fakeSource(), folder);
        await backed.load("abc");
        const path = join(folder, "source-copy", "meeting.json");
        const text = readFileSync(path, "utf8");
        writeFileSync(path, text.slice(0, text.length - 20));
        expect(readSourceCopy(folder, "meeting", ref)).toBeUndefined();
        await backed.load("abc");
        expect(readSourceCopy(folder, "meeting", ref)?.value.transcript).toHaveLength(2);
        writeFileSync(path, "{ not json");
        expect(readSourceCopy(folder, "meeting", ref)).toBeUndefined();
        await backed.load("abc");
        expect(readSourceCopy(folder, "meeting", ref)?.value.title).toBe("Planning");
    });

    test("the copy's revision changes when only its clock changes", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        const failing = (clock: string): TranscriptSource => ({
            ...fakeSource({ clock }),
            revision: async () => {
                throw new Error("no revision");
            },
        });
        await copyBackedSource(failing("2026-11-02T15:00:05.000Z"), folder).load("abc");
        const before = await copyBackedSource(failing("2026-11-02T15:00:05.000Z"), folder).revision("abc");
        expect(await copyBackedSource(failing("2026-11-02T15:00:05.000Z"), folder).revision("abc")).toBe(before);
        await copyBackedSource(failing("2026-11-02T15:00:09.000Z"), folder).recordingClock("abc");
        expect(await copyBackedSource(failing("2026-11-02T15:00:09.000Z"), folder).revision("abc")).not.toBe(before);
    });

    test("a source that must not write answers from the copy and leaves the record as it was", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        await copyBackedSource(fakeSource(), folder, { save: false }).load("abc");
        expect(existsSync(join(folder, "source-copy"))).toBe(false);
        await copyBackedSource(fakeSource(), folder).load("abc");
        const savedAt = readSourceCopy(folder, "meeting", ref)?.savedAt;
        const changed: TranscriptSource = {
            ...fakeSource(),
            load: async () => ({ ...(await fakeSource().load("abc")), title: "Renamed" }),
        };
        expect((await copyBackedSource(changed, folder, { save: false }).load("abc")).title).toBe("Renamed");
        expect(readSourceCopy(folder, "meeting", ref)?.savedAt).toBe(savedAt);
        expect(readSourceCopy(folder, "meeting", ref)?.value.title).toBe("Planning");
    });

    test("a saved-source read requires a local copy and never inherits the provider word list", async () => {
        const { savedMeetingSource } = await import("./sources");
        const { makeCall, ordinary } = await import("./testing/scenarios");
        const { store, record } = await newRecord();
        expect(savedMeetingSource(record, store)).toBeUndefined();
        await expect(localCompletionSource(record, store, { requireCopy: true })).rejects.toThrow(
            "no saved transcript copy"
        );
        await copyBackedSource(fakeSource(), store.folder(record.id)).load("abc");
        const joined = await makeCall({ scenario: ordinary });
        for (const fixture of [{ store, record }, joined]) {
            const saved = savedMeetingSource(fixture.record, fixture.store);
            expect(saved).toBeDefined();
            const isolated = await localCompletionSource(fixture.record, fixture.store, { requireCopy: true });
            const opened = OpenedMeeting.of(fixture.store, fixture.record, isolated);
            expect((await opened.meeting()).title).toBe("Planning");
            expect(await opened.sourceWords()).toEqual([]);
            const { openScreenRecord } = await import("./screen-leads");
            const { frameIndexPath } = await import("./frame-index");
            writeFileSync(frameIndexPath(fixture.store.folder(fixture.record.id)), "");
            const reload = spyOn(CallTimeline, "forRecord").mockRejectedValue(new Error("reopened the provider"));
            try {
                const read = await openScreenRecord(fixture.store, fixture.record, { opened, savedOnly: true });
                expect(read?.clock.zeroMs).toBe((await opened.timeline()).zeroMs);
                expect(reload).not.toHaveBeenCalled();
            } finally {
                reload.mockRestore();
            }
        }
    });

    test("a source that lost its lines never empties the copy", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        const meeting = await copyBackedSource(fakeSource(), folder).load("abc");
        const emptied: TranscriptSource = {
            ...fakeSource(),
            load: async () => ({ ...meeting, title: "Renamed", transcript: [] }),
        };
        // A read that writes nothing answers the same lines.
        const probed = await copyBackedSource(emptied, folder, { save: false }).load("abc");
        expect([probed.title, probed.transcript.length]).toEqual(["Renamed", 2]);
        expect(readSourceCopy(folder, "meeting", ref)?.value.title).toBe("Planning");

        const loaded = await copyBackedSource(emptied, folder).load("abc");
        expect([loaded.title, loaded.transcript.length]).toEqual(["Renamed", 2]);
        const saved = readSourceCopy(folder, "meeting", ref)?.value;
        expect([saved?.title, saved?.transcript.length]).toEqual(["Renamed", 2]);
    });

    test("a step that reads only the copy first takes the final lines the source wrote after a draft", async () => {
        const { store, record } = await newRecord({ sources: { wisprflow: { meetingId: "abc" } } });
        const folder = store.folder(record.id);
        const final = await fakeSource().load("abc");
        const line = { speaker: "Me", startSec: 0, text: "Ahoj. Čau." };
        saveSourceCopy(folder, "meeting", ref, { ...final, draft: true, transcript: [line] });
        const load = spyOn(wisprflowSource, "load").mockResolvedValue(final);
        const evidence = spyOn(wisprflowSource, "evidence").mockResolvedValue(null);
        const clock = spyOn(wisprflowSource, "recordingClock").mockResolvedValue(null);
        const saved = async () => (await (await localCompletionSource(record, store)).source.load("abc")).transcript;

        try {
            expect(await saved()).toEqual([line]);
            await refreshSavedSource(record, store);
            expect(await saved()).toEqual(final.transcript);
            // It stays on this Mac, and a source that cannot answer leaves the copy.
            expect(load.mock.calls[0]?.[1]).toEqual({ remote: false });
            load.mockRejectedValue(new Error("the app is gone"));
            await refreshSavedSource(record, store);
            expect(await saved()).toEqual(final.transcript);
        } finally {
            load.mockRestore();
            evidence.mockRestore();
            clock.mockRestore();
        }
    });

    test("a read leaves the copy as it is, and a command that changes the meeting brings it up to date", async () => {
        const { store, record } = await newRecord({ sources: { wisprflow: { meetingId: "abc" } } });
        const folder = store.folder(record.id);
        const final = await fakeSource().load("abc");
        const draft = [{ speaker: "Me", startSec: 0, text: "Ahoj. Čau." }];
        saveSourceCopy(folder, "meeting", ref, { ...final, draft: true, transcript: draft });
        const load = spyOn(wisprflowSource, "load").mockResolvedValue(final);
        const evidence = spyOn(wisprflowSource, "evidence").mockResolvedValue(null);
        const clock = spyOn(wisprflowSource, "recordingClock").mockResolvedValue(null);
        const copied = () => readSourceCopy(folder, "meeting", ref)?.value.transcript;

        try {
            const read = OpenedMeeting.of(store, record);
            // The reader gets the final lines, and so does the same reading under other settings or seats.
            expect((await read.meeting()).transcript).toEqual(final.transcript);
            await read.evidence();
            await OpenedMeeting.of(store, record)
                .withSeats({ room: ["Alice Example"], remote: [] })
                .meeting();
            expect(copied()).toEqual(draft);
            expect(readSourceCopy(folder, "clock", ref)).toBeUndefined();

            await OpenedMeeting.forChange(store, record)
                .withSeats({ room: ["Alice Example"], remote: [] })
                .meeting();
            expect(copied()).toEqual(final.transcript);
        } finally {
            load.mockRestore();
            evidence.mockRestore();
            clock.mockRestore();
        }
    });

    test("a record that owns its copy answers every meeting read from it, whatever id is asked", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        const owned = { sourceId: "wisprflow", sourceMeetingId: "abc+def" };
        const asked: string[] = [];
        const live: TranscriptSource = {
            ...fakeSource(),
            load: async (id) => {
                asked.push(id);
                throw new Error("a recording's source must not be read");
            },
            dictionary: async () => [{ value: "Kubernetes" }],
        };
        expect(ownedCopySource({ folder, ref: owned, base: live })).toBeUndefined();

        const meeting = { ...(await fakeSource().load("abc")), sourceMeetingId: "abc+def", folders: ["Planning"] };
        saveSourceCopy(folder, "clock", owned, { startedAt: "2026-11-02T15:00:05.000Z" });
        saveSourceCopy(folder, "meeting", owned, meeting);
        const source = ownedCopySource({ folder, ref: owned, base: live })!;
        const revision = await source.revision("abc");

        expect((await source.load("abc")).transcript).toEqual(meeting.transcript);
        expect(await source.meetingFolders("abc")).toEqual(["Planning"]);
        expect(await source.recordingClock("abc")).toEqual({ startedAt: "2026-11-02T15:00:05.000Z" });
        expect(await source.evidence("abc")).toBeNull();
        // The source's own reads still come from the live source; no meeting was asked of it.
        expect(await source.dictionary()).toEqual([{ value: "Kubernetes" }]);
        expect(asked).toEqual([]);
        expect(revision).toStartWith("source-copy:");
        expect(await source.revision("abc")).toBe(revision);
        // A copy of one recording (the plain id) is not the joined record's copy.
        expect(readSourceCopy(folder, "meeting", ref)).toBeUndefined();
    });

    test("a record whose source code cannot be opened reads its copy", async () => {
        const { store, record } = await newRecord();
        const folder = store.folder(record.id);
        expect(copyOnlySource("wisprflow", folder, "abc")).toBeUndefined();
        await copyBackedSource(fakeSource(), folder).load("abc");
        const only = copyOnlySource("wisprflow", folder, "abc");
        expect((await only?.load("abc"))?.title).toBe("Planning");
        // The first read saved the evidence and the clock too.
        expect((await only?.evidence("abc"))?.selfName).toBe("Alice Example");
        expect(await only?.revision("abc")).toStartWith("source-copy:");
    });

    test("a meeting someone else recorded names its self as the recorder, not the user", async () => {
        const { store, record } = await newRecord({
            recordedBy: { owner: false, person: "Alice Example", from: "wisprflow" },
        });
        expect(showText(record)).toContain("people: Alice Example (recorded the call)");
        const source = fakeSource();
        const recorded: TranscriptSource = {
            ...source,
            load: async (id) => {
                const meeting = await source.load(id);
                return {
                    ...meeting,
                    transcript: meeting.transcript.map((entry, index) => ({ ...entry, speakerId: index + 1 })),
                    speakers: [{ speakerId: 1, name: "Alice Example", origin: "self", isSelf: true }],
                };
            },
        };
        const stats = await speakerStatsRead({
            store,
            record,
            gapSec: 120,
            linked: { source: recorded, sourceMeetingId: "abc" },
        });
        expect(stats.speakers.find((stat) => stat.label === "Alice Example")?.origin).toBe("recorder");

        const own = await newRecord();
        expect(showText(own.record)).toContain("people: Alice Example (you)");
    });
});
