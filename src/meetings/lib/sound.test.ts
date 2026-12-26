import { describe, expect, spyOn, test } from "bun:test";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { speakerEmbeddingOf } from "@genesiscz/utils/ai/local/runtimes/sherpa/speaker-embedding";
import * as converter from "@genesiscz/utils/audio/converter";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { TemporaryArtifacts } from "@genesiscz/utils/fs/temporary-artifacts";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { MEETING_FILE, MeetingStore, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import * as voice from "@genesiscz/utils/meetings/voice";
import { changeVoiceLearning, sourceForVoicePrint, type VoicePrint } from "@genesiscz/utils/meetings/voice-library";
import * as audioSession from "@genesiscz/utils/screen-recorder/audio-session";
import type { AudioSource } from "@genesiscz/utils/screen-recorder/control";
import { callRecorder } from "@genesiscz/utils/screen-recorder/live";
import { NativeFrameRecorder } from "@genesiscz/utils/screen-recorder/native";
import {
    type AudioTrack,
    CaptureError,
    type CaptureRequest,
    type CaptureResult,
    type DisplayInfo,
    FrameRecorder,
} from "@genesiscz/utils/screen-recorder/types";
import { Storage } from "@genesiscz/utils/storage/storage";
import { createCanvas } from "@napi-rs/canvas";
import { printClocks } from "../commands/audio";
import { CallTimeline } from "./call-timeline";
import { captionSegments } from "./editor-project";
import { channelForSeat, observeChannels } from "./engine/signal/channel";
import { fitPieceClock, transcriptToSamples } from "./engine/signal/clock";
import { VerifiedPcm } from "./engine/signal/VerifiedPcm";
import { MeetingRun } from "./meeting-run";
import { OpenedMeeting } from "./opened-meeting";
import type { CallWindowPort } from "./own-recording/call-window";
import { CallWindowReader } from "./own-recording/observe";
import { appendCallReading, CALL_READINGS_FILE, readOwnReadings } from "./own-recording/readings";
import { runRecorder } from "./recorder";
import { meetingLiveId } from "./recorder-shared";
import { screenCaptureCoverage } from "./screen";
import { meetingScreen, type OcrRow, readScreenRecord } from "./screen-boxes";
import { termScreenConflict } from "./screen-leads";
import { writeScreenNote } from "./screen-note";
import { alignScreenContext, screenTimeline } from "./screen-timeline";
import { readScreen } from "./service/reads-handlers";
import { showText } from "./show-text";
import * as soundModule from "./sound";
import {
    type AudioRow,
    appendAudioRow,
    measureSoundClock,
    meetingSound,
    ownMicrophone,
    readAudioRows,
    type SoundInputs,
    type SoundSlice,
    soundRun,
} from "./sound";
import { alignPiece, alignReferenceFromSec, joinShapes, soundShape } from "./sound-align";
import { LineClock, readSoundClock, type SoundClock, saveSoundClock } from "./sound-clock";
import * as soundLoss from "./sound-loss";
import { recheckSoundClocks } from "./sound-recheck";
import { findClockSteps, type StampedPiece } from "./sound-steps";
import {
    comparePcm,
    DECODE_RATE,
    decodeCut,
    noise,
    pcmHash,
    requireSamePcm,
    runFixtureFfmpeg,
    writePcm16,
} from "./testing/signals";
import { voiceSample } from "./voices";

const display: DisplayInfo = {
    id: 1,
    index: 0,
    name: "Built-in",
    main: true,
    widthPt: 1512,
    heightPt: 982,
    scale: 2,
};
const firstFrameMs = Date.parse("2026-11-03T12:00:10.000Z");

/**
 * The first capture is refused for the microphone grant while it asks for the microphone; the next records each
 * source it is asked for, with ax-tool's track start 240 ms before the first frame, and then the test stops it.
 */
class GrantRecorder extends FrameRecorder {
    readonly id = "native" as const;
    readonly requests: CaptureRequest[] = [];
    readonly supports = {
        followFocus: false,
        displayId: true,
        motionBoxes: false,
        heartbeat: false,
        liveControl: false,
        parallelCaptures: true,
        audio: true,
        frameSource: false,
        captureBlockers: false,
    };

    constructor(private readonly stop: () => Promise<unknown>) {
        super();
    }

    async available() {
        return { ok: true as const };
    }

    async displays(): Promise<DisplayInfo[]> {
        return [display];
    }

    async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
        this.requests.push(request);

        if (request.audio?.sources.includes("mic")) {
            throw new CaptureError(
                "no-permission",
                "ax-tool capture exited 1: microphone access is not granted to the app that started ax-tool"
            );
        }

        const frame = join(request.outDir, "keep-0001.png");
        await Bun.write(frame, "png");
        const tracks: AudioTrack[] = [];

        for (const source of request.audio?.sources ?? []) {
            const path = join(request.outDir, `audio-${source}.m4a`);
            await Bun.write(path, "m4a");
            tracks.push({
                source,
                path,
                durationMs: 30_000,
                startOffsetMs: -240,
                mutedSpans: [],
                lostSpans: [[100, 1750]],
            });
        }

        // The stop request must abort this capture. A later piece's stop may meet "already stopping", which is fine
        // while the abort still comes; a stop that never aborts fails the test after a deadline, naming the stop's
        // error, instead of stalling the suite.
        let timer: ReturnType<typeof setTimeout> | undefined;
        let stopError: unknown;
        this.stop().catch((error: unknown) => {
            stopError = error;
        });
        await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
                resolve();
                return;
            }

            signal?.addEventListener("abort", () => resolve(), { once: true });
            timer = setTimeout(
                () => reject(new Error(`the recorder stop request did not abort the capture: ${String(stopError)}`)),
                5_000
            );
        }).finally(() => clearTimeout(timer));

        return {
            startedAtMs: firstFrameMs,
            frames: [{ path: frame, atMs: 0, displayId: 1, changePercent: 10, reason: "first" }],
            tracks,
            endedEarly: "stopped",
        };
    }
}

/** One recording: a sound file left in `.piece/` by an earlier run, no microphone grant, then one recorded piece. */
async function recordWithoutMicrophone() {
    const store = new MeetingStore(new Storage("meetings-sound-recorder"));
    const created = await store.create(
        { title: "Sound check", start: "2026-11-03T12:00:00.000Z", createdBy: "record" },
        { command: "record start", change: "created" }
    );
    const folder = store.folder(created.id);
    const leftBehind = join(folder, ".piece", "earlier-capture");
    mkdirSync(leftBehind, { recursive: true });
    writeFileSync(join(leftBehind, "audio-mic.m4a"), "sound of a capture that was killed");
    const liveDir = mkdtempSync(join(tmpdir(), "live-sound-"));
    const recorder = new GrantRecorder(() =>
        callRecorder({ id: meetingLiveId(created.id), method: "stop", dir: liveDir })
    );
    const state = await runRecorder({
        store,
        meetingId: created.id,
        capture: meetingsConfigSchema.parse({}).global.capture,
        audio: ["mic", "system"],
        deps: {
            recorder,
            toJpeg: async (_png, jpg) => {
                await Bun.write(jpg, "jpeg");
            },
            startOcr: () => undefined,
            notify: async () => undefined,
            liveDir,
            pieceSec: 1,
            failurePauseMs: 0,
        },
    });
    return { state, folder, requests: recorder.requests, rows: readAudioRows(folder) };
}

test("a stalled sound recovery ends the stop at its deadline and keeps .piece/ for the next start", async () => {
    const store = new MeetingStore(new Storage("meetings-sound-salvage-deadline"));
    const created = await store.create(
        { title: "Stalled recovery", start: "2026-11-03T12:00:00.000Z", createdBy: "record" },
        { command: "record start", change: "created" }
    );
    const folder = store.folder(created.id);
    const liveDir = mkdtempSync(join(tmpdir(), "live-sound-deadline-"));
    const recorder = new GrantRecorder(() =>
        callRecorder({ id: meetingLiveId(created.id), method: "stop", dir: liveDir })
    );
    const original = MeetingRun.prototype.salvageTracks;
    let calls = 0;
    // begin() recovers as usual; every later recovery never settles.
    const salvage = spyOn(MeetingRun.prototype, "salvageTracks").mockImplementation(function (this: MeetingRun, dir) {
        calls += 1;
        return calls === 1 ? original.call(this, dir) : new Promise<number>(() => undefined);
    });
    try {
        const state = await runRecorder({
            store,
            meetingId: created.id,
            capture: meetingsConfigSchema.parse({}).global.capture,
            audio: ["mic", "system"],
            deps: {
                recorder,
                toJpeg: async (_png, jpg) => {
                    await Bun.write(jpg, "jpeg");
                },
                startOcr: () => undefined,
                notify: async () => undefined,
                liveDir,
                pieceSec: 1,
                failurePauseMs: 0,
                salvageDeadlineMs: 200,
            },
        });
        expect(calls).toBeGreaterThan(1);
        expect(state.warning).toContain("Sound recovery did not finish within 0.2s");
        expect(state.stopReason).toBe("requested");
        const events = readFileSync(join(folder, ".piece", "sound-events.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => audioSession.audioCaptureChangeSchema.parse(SafeJSON.parse(line, { strict: true })));
        const stops = events.filter((change) => change.kind === "stop");
        expect(stops).toHaveLength(1);
        expect(stops[0].atMs).toBeLessThan(Date.parse(store.read(created.id)!.recording!.stoppedAt!));
    } finally {
        salvage.mockRestore();
    }
});

test.each(["requested", "paused"] as const)(
    "a timed-out requested stop after %s preserves loss accounting across retries",
    async (lastSpanReason) => {
        const store = new MeetingStore(new Storage(`meetings-deferred-sound-${lastSpanReason}`));
        const zero = firstFrameMs - 60_000;
        const at = (ms: number) => new Date(zero + ms).toISOString();
        const meeting = await store.create(
            {
                title: "Deferred sound",
                start: at(-30_000),
                createdBy: "record",
                recording: {
                    startedAt: at(-20_000),
                    stoppedAt: at(12_000),
                    status: "stopped",
                    stopReason: "requested",
                    frames: 0,
                    bytes: 0,
                    audio: { sources: ["system"], files: 1 },
                    spans: [
                        { from: at(-20_000), to: at(-15_000), stopReason: lastSpanReason },
                        {
                            from: at(0),
                            to: at(lastSpanReason === "paused" ? 4250 : 12_000),
                            stopReason: lastSpanReason,
                        },
                    ],
                },
            },
            { command: "test", change: "previous requested stop" }
        );
        const folder = store.folder(meeting.id);
        const piece = join(folder, ".piece");
        const journal = join(piece, "sound-events.jsonl");
        const pending = join(piece, "audio-system.m4a");
        mkdirSync(piece, { recursive: true });
        mkdirSync(join(folder, "audio"));
        writeFileSync(pending, "unrecovered audio");
        for (const [name, start] of [
            ["earlier", -20_000],
            ["indexed", 0],
        ] as const) {
            const file = `audio/${name}.m4a`;
            writeFileSync(join(folder, file), "already indexed sound");
            soundModule.appendAudioRow(folder, {
                file,
                source: "system",
                at: at(start),
                durationMs: 1000,
                mutedSpans: [],
            });
        }

        const oldEvents = [
            { kind: "failure", atMs: zero + 1000, reason: "first writer failed" },
            { kind: "failure", atMs: zero + 4000, reason: "last writer failed" },
            { kind: "stop", atMs: zero + 4500, ...(lastSpanReason === "paused" ? { fromMs: zero } : {}) },
        ]
            .map((change) => `${SafeJSON.stringify(change)}\n`)
            .join("");
        writeFileSync(journal, oldEvents);

        const liveDir = mkdtempSync(join(tmpdir(), "deferred-sound-"));
        const record = (sources: AudioSource[]) =>
            runRecorder({
                store,
                meetingId: meeting.id,
                capture: meetingsConfigSchema.parse({}).global.capture,
                audio: sources,
                deps: {
                    recorder: new GrantRecorder(() =>
                        callRecorder({ id: meetingLiveId(meeting.id), method: "stop", dir: liveDir })
                    ),
                    toJpeg: async (_png, jpg) => {
                        await Bun.write(jpg, "jpeg");
                    },
                    startOcr: () => undefined,
                    notify: async () => undefined,
                    liveDir,
                    pieceSec: 1,
                    failurePauseMs: 0,
                },
            });
        const clock = spyOn(audioSession, "salvagedAudioTiming").mockResolvedValue({ at: at(3000), durationMs: 1000 });
        const indexing = spyOn(soundLoss, "markMeetingSoundLoss").mockImplementationOnce(() => {
            throw new Error("loss index is unwritable");
        });
        try {
            await expect(record(["mic"])).rejects.toThrow("loss index is unwritable");
            expect(indexing).toHaveBeenCalledTimes(1);
            expect(readFileSync(journal, "utf8")).toBe(oldEvents);
            expect(store.read(meeting.id)?.recording?.audio).toMatchObject({ sources: ["system"] });
            expect(readAudioRows(folder).find((row) => row.kept === "salvaged")).toBeDefined();
        } finally {
            indexing.mockRestore();
            clock.mockRestore();
        }

        expect((await record(["system"])).stopReason).toBe("requested");
        const rows = readAudioRows(folder);
        expect(rows.find((row) => row.file === "audio/earlier.m4a")?.lostSpans).toBeUndefined();
        expect(rows.find((row) => row.file === "audio/indexed.m4a")).toMatchObject({
            lostSpans: [[1000, 3000]],
            lostSpanReasons: ["first writer failed"],
        });
        expect(rows.find((row) => row.kept === "salvaged")).toMatchObject({
            lostSpans: [[1000, lastSpanReason === "paused" ? 1250 : 1500]],
            lostSpanReasons: ["last writer failed"],
        });
        expect(rows).toHaveLength(4);
        expect(existsSync(piece)).toBe(false);
    }
);

test("duplicate mute events keep the first boundary until unmuted", () => {
    const folder = mkdtempSync(join(tmpdir(), "sound-muted-gap-"));
    const zero = firstFrameMs;
    const files = new Set<string>();
    mkdirSync(join(folder, "audio"));
    for (const start of [0, 4000, 7000]) {
        const file = `audio/mic-${start}.m4a`;
        files.add(file);
        writeFileSync(join(folder, file), "sound");
        soundModule.appendAudioRow(folder, {
            file,
            source: "mic",
            at: new Date(zero + start).toISOString(),
            durationMs: 1000,
            mutedSpans: [],
        });
    }
    soundLoss.markMeetingSoundLoss({
        folder,
        files,
        spans: [],
        stoppedMs: zero + 8000,
        sources: ["mic"],
        changes: [
            { kind: "mute", source: "mic", muted: true, atMs: zero + 1000 },
            { kind: "mute", source: "mic", muted: true, atMs: zero + 2000 },
            { kind: "mute", source: "mic", muted: false, atMs: zero + 4000 },
        ],
    });
    expect(readAudioRows(folder).map((row) => row.lostSpans ?? [])).toEqual([[], [[1000, 3000]], []]);
    expect(soundLoss.lostSound(folder)).toEqual({ mic: 2 });
    expect(soundLoss.lostSound(join(folder, "no-recorder-sound"))).toEqual({});

    // The same stretch of a second file counts once; a loss that no file owns counts too.
    const at = (offset: number) => new Date(zero + offset).toISOString();
    soundModule.appendAudioRow(folder, {
        file: "audio/again.m4a",
        source: "mic",
        at: at(4000),
        durationMs: 0,
        mutedSpans: [],
        lostSpans: [[1000, 2500]],
    });
    const row = { event: "sound-loss", source: "system", at: at(0), lostSpans: [[0, 1500]] };
    appendFileSync(join(folder, "audio.jsonl"), `${SafeJSON.stringify(row)}\nnot a row\n`);
    const lost = soundLoss.lostSound(folder);
    expect(lost.system).toBe(1.5);
    const record = meetingRecordSchema.parse({
        id: "m",
        title: "Planning",
        start: at(0),
        createdAt: at(0),
        createdBy: "new",
    });
    expect(showText(record, { lostSound: lost })).toContain(
        `- recorder sound lost: microphone ${lost.mic} s, computer sound 1.5 s`
    );
    expect(showText(record)).not.toContain("sound lost");
});

test("sound missing before the first file stays lost after a take-over, also when no failure was reported", () => {
    const zero = Date.parse("2026-11-03T12:00:00.000Z");
    const lossOf = (changes: audioSession.AudioCaptureChange[]) => {
        const folder = mkdtempSync(join(tmpdir(), "first-file-loss-"));
        mkdirSync(join(folder, "audio"));
        writeFileSync(join(folder, "audio/mic.m4a"), "sound");
        soundModule.appendAudioRow(folder, {
            file: "audio/mic.m4a",
            source: "mic",
            at: new Date(zero + 20_000).toISOString(),
            durationMs: 10_000,
            mutedSpans: [],
        });
        soundLoss.markMeetingSoundLoss({
            folder,
            files: new Set(["audio/mic.m4a"]),
            changes,
            spans: [],
            stoppedMs: zero + 30_000,
            sources: ["mic"],
        });
        return soundLoss.lostSound(folder);
    };
    const takeover = { kind: "device", source: "mic", atMs: zero + 10_000, untilMs: zero + 20_000 } as const;

    expect(lossOf([{ kind: "failure", source: "mic", reason: "gone", atMs: zero + 10_000 }, takeover])).toEqual({
        mic: 10,
    });
    expect(lossOf([{ ...takeover, atMs: zero, lost: true }])).toEqual({ mic: 20 });
    // A plain change of the device says nothing about missing sound.
    expect(lossOf([takeover])).toEqual({});
});

test("the continuous sound takes a source over at its first sample: the pieces are cut there, and a quiet tap is no loss", () => {
    const zero = Date.parse("2026-11-03T12:00:00.000Z");
    const ledger = (
        rows: Array<[start: number, durationMs: number, kept?: "normal" | "salvaged"]>,
        changes: audioSession.AudioCaptureChange[]
    ) => {
        const folder = mkdtempSync(join(tmpdir(), "handover-"));
        const files = new Set<string>();
        for (const [start, durationMs, kept] of rows) {
            const file = `audio/system-${start}.m4a`;
            files.add(file);
            soundModule.appendAudioRow(folder, {
                file,
                source: "system",
                at: new Date(zero + start).toISOString(),
                durationMs,
                mutedSpans: kept ? [] : [[durationMs - 1000, durationMs]],
                ...(kept ? { kept } : {}),
            });
        }
        soundLoss.markMeetingSoundLoss({
            folder,
            files,
            changes,
            spans: [],
            stoppedMs: zero + 60_000,
            sources: ["system"],
        });
        return readAudioRows(folder).map((row) => [row.durationMs, row.mutedSpans, row.lostSpans ?? []]);
    };
    const handover = { kind: "handover", source: "system", atMs: zero + 29_000, untilMs: zero + 31_000 } as const;

    // One piece runs into the continuous sound, and one started while the other source still had to prove itself.
    expect(
        ledger(
            [
                [0, 29_900],
                [30_000, 1_500],
                [29_000, 31_000, "normal"],
            ],
            [handover]
        )
    ).toEqual([
        [29_000, [[28_900, 29_000]], []],
        [0, [], []],
        [31_000, [], []],
    ]);
    // A crash left the open piece behind; the file of the continuous sound was salvaged too and stays whole.
    expect(
        ledger(
            [
                [0, 30_000, "salvaged"],
                [29_000, 20_000, "salvaged"],
            ],
            [handover]
        ).map(([durationMs]) => durationMs)
    ).toEqual([29_000, 20_000]);

    const quiet = { ...handover, atMs: zero + 31_000, quiet: true } as const;
    const later: [number, number, "normal"] = [50_000, 10_000, "normal"];
    expect(ledger([[0, 31_500], later], [quiet])[0]).toEqual([31_000, [[30_500, 31_000]], []]);
    // The tap failed before anything played: from there on nobody can say that it was silent.
    const failure = { kind: "failure", reason: "the tap ended", atMs: zero + 40_000 } as const;
    expect(ledger([[0, 31_500], later], [quiet, failure])[0]?.[2]).toEqual([[40_000, 50_000]]);
});

test("a crash during a try of the continuous sound keeps the pieces and leaves the try out", async () => {
    const folder = mkdtempSync(join(tmpdir(), "salvage-trial-"));
    const piece = join(folder, ".piece");
    const run: MeetingRun = Object.assign(Object.create(MeetingRun.prototype), {
        folder,
        meetingId: "fixture",
        notes: [],
        soundFiles: new Set<string>(),
    });
    for (const [dir, trial] of [
        ["d1-1", false],
        ["audio-session-a", true],
        ["audio-session-b", false],
    ] as const) {
        mkdirSync(join(piece, dir), { recursive: true });
        writeFileSync(join(piece, dir, "audio-000001-mic.m4a"), "invented sound");
        if (trial) {
            writeFileSync(join(piece, dir, "sound-trial"), "");
        }
    }
    expect(await run.salvageTracks(piece)).toBe(2);
    expect(readdirSync(join(piece, "audio-session-a"))).toContain("audio-000001-mic.m4a");
});

test("sound lost at a change of the microphone names its cause, and only a microphone that never came back ends the track", () => {
    const zero = Date.parse("2026-11-03T12:00:00.000Z");
    const lossOf = (changes: audioSession.AudioCaptureChange[]) => {
        const folder = mkdtempSync(join(tmpdir(), "microphone-loss-"));
        const files = new Set<string>();
        for (const [source, start, durationMs] of [
            ["mic", 0, 1000],
            ["mic", 4000, 1000],
            ["system", 0, 8000],
        ] as const) {
            const file = `audio/${source}-${start}.m4a`;
            files.add(file);
            soundModule.appendAudioRow(folder, {
                file,
                source,
                at: new Date(zero + start).toISOString(),
                durationMs,
                mutedSpans: [],
            });
        }
        soundLoss.markMeetingSoundLoss({
            folder,
            files,
            changes,
            spans: [],
            stoppedMs: zero + 10_000,
            sources: ["mic", "system"],
        });
        return readAudioRows(folder).map((row) => [row.lostSpans ?? [], row.lostSpanReasons ?? []]);
    };
    const reason = "Headphones went away";
    const gone = { kind: "failure", source: "mic", reason } as const;

    expect(
        lossOf([
            // The levels see the new device first, and do not know why.
            { kind: "device", source: "mic", atMs: zero + 3900, untilMs: zero + 4100 },
            { ...gone, atMs: zero + 1000 },
            { kind: "device", source: "mic", atMs: zero + 1000, untilMs: zero + 4000, reason },
        ])
    ).toEqual([
        [[[1000, 4000]], [reason]],
        [[], []],
        [[], []],
    ]);
    // A device chosen while nothing records with it is no sign that the sound came back.
    expect(
        lossOf([
            { ...gone, atMs: zero + 5000 },
            { kind: "device", source: "mic", atMs: zero + 6000, untilMs: zero + 6000, resumed: false },
        ])[1]?.[0]
    ).toEqual([[1000, 6000]]);
    // It went away for good while the call went on: the system track is whole.
    expect(lossOf([{ ...gone, atMs: zero + 5000 }])).toEqual([
        [[[1000, 4000]], ["screen piece restarted"]],
        [[[1000, 6000]], [reason]],
        [[], []],
    ]);
});

test("a failed or cancelled salvage leaves its track in the piece folder for the next pass", async () => {
    const folder = mkdtempSync(join(tmpdir(), "salvage-row-fails-"));
    const piece = join(folder, ".piece");
    mkdirSync(piece, { recursive: true });
    writeFileSync(join(piece, "audio-mic.m4a"), "invented sound");
    const run: MeetingRun = Object.assign(Object.create(MeetingRun.prototype), {
        folder,
        meetingId: "fixture",
        notes: [],
        soundFiles: new Set<string>(),
    });
    const append = spyOn(soundModule, "appendAudioRow").mockImplementation(() => {
        throw new Error("disk full");
    });
    try {
        await expect(run.salvageTracks(piece)).rejects.toThrow("disk full");
        expect(existsSync(join(piece, "audio-mic.m4a"))).toBe(true);
        expect(readdirSync(join(folder, "audio"))).toEqual([]);
    } finally {
        append.mockRestore();
    }

    const expired = new AbortController();
    const timing = spyOn(audioSession, "salvagedAudioTiming").mockImplementationOnce(async () => {
        expired.abort(new Error("shutdown recovery deadline"));
        return { at: new Date(firstFrameMs).toISOString(), durationMs: 1000 };
    });
    try {
        await expect(run.salvageTracks(piece, expired.signal)).rejects.toThrow("shutdown recovery deadline");
        expect(existsSync(join(piece, "audio-mic.m4a"))).toBe(true);
        expect(readAudioRows(folder)).toEqual([]);
    } finally {
        timing.mockRestore();
    }

    expect(await run.salvageTracks(piece)).toBe(1);
    expect(readAudioRows(folder)).toEqual([expect.objectContaining({ source: "mic", kept: "salvaged" })]);
});

let recorded: ReturnType<typeof recordWithoutMicrophone> | undefined;
const recording = () => {
    recorded ??= recordWithoutMicrophone();
    return recorded;
};

describe("the recorder keeps the meeting's sound", () => {
    test.each([undefined, 5, false] as const)(
        "recording level evidence uses its configured clock (%s)",
        async (intervalSetting) => {
            const store = new MeetingStore(new Storage("meetings-level-rows"));
            const meeting = await store.create(
                { title: "Sound test", start: new Date().toISOString(), createdBy: "record" },
                { command: "test", change: "fixture" }
            );
            const liveDir = mkdtempSync(join(tmpdir(), "levels-live-"));
            const start = Date.now();
            const seconds = intervalSetting === false ? 30 : (intervalSetting ?? 30);
            const step = seconds * 1000;
            let tick: ((atMs: number) => void) | undefined;
            let interval: number | undefined;
            let closed = false;
            class MeterRecorder extends GrantRecorder {
                override async capture(request: CaptureRequest): Promise<CaptureResult> {
                    request.hooks?.onLevels?.({
                        atMs: start + step,
                        mic: 0.5,
                        system: 0.125,
                        input: "Desk mic",
                        output: "Headphones",
                    });
                    tick?.(start + step);
                    tick?.(start + 2 * step);
                    await callRecorder({
                        id: meetingLiveId(meeting.id),
                        method: "stop",
                        params: { wait: false },
                        dir: liveDir,
                    });
                    return { startedAtMs: start, frames: [], endedEarly: "stopped" };
                }
            }
            await runRecorder({
                store,
                meetingId: meeting.id,
                display: "main",
                capture: meetingsConfigSchema.parse(
                    intervalSetting === undefined
                        ? {}
                        : {
                              global: {
                                  capture: { levels: { enabled: intervalSetting !== false, intervalSec: seconds } },
                              },
                          }
                ).global.capture,
                deps: {
                    recorder: new MeterRecorder(async () => undefined),
                    liveDir,
                    startOcr: () => {},
                    notify: async () => {},
                    scheduleLevels: (sample, ms) => {
                        tick = sample;
                        interval = ms;
                        return () => {
                            closed = true;
                        };
                    },
                },
            });
            const { savedMeetingLevels } = await import("./levels");
            const rows = savedMeetingLevels(new MeetingStore(store.storage), meeting.id);
            if (intervalSetting === false) {
                expect(interval).toBeUndefined();
                expect(rows).toEqual([]);
                expect(existsSync(join(store.folder(meeting.id), "evidence", "levels.jsonl"))).toBe(false);
                return;
            }
            expect(interval).toBe(step);
            expect(closed).toBe(true);
            expect(rows.map((row) => Date.parse(row.at) - start)).toEqual([step, 2 * step]);
            expect(rows[0]).toMatchObject({
                micShare: 0.8,
                mic: { device: "Desk mic", muted: false },
                system: { device: "Headphones", muted: false },
            });
            expect(rows[1]?.mic).toMatchObject({ sampled: false, dbfs: null });
        }
    );
    test("the call window is read beside the recording, from its start to its stop", async () => {
        const store = new MeetingStore(new Storage("meetings-call-window"));
        const meeting = await store.create(
            { title: "Orchard planning", start: new Date().toISOString(), createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const liveDir = mkdtempSync(join(tmpdir(), "call-window-live-"));
        let reader: CallWindowReader | undefined;
        let closed = 0;
        const port: CallWindowPort = {
            inputs: async () => [{ pid: 8, appPid: 7, appBundleId: "com.microsoft.teams2" }],
            tree: async () => ({
                bundleId: "com.microsoft.teams2",
                pid: 7,
                complete: true,
                windows: [
                    {
                        role: "AXWindow",
                        children: [
                            { role: "AXButton", id: "hangup-button" },
                            { role: "AXMenuItem", label: "Bob Example, muted" },
                        ],
                    },
                ],
                windowIds: [1],
                windowStates: ["visible"],
                nodes: 3,
                ms: 1,
            }),
            close: () => {
                closed += 1;
            },
        };
        class CallRecorder extends GrantRecorder {
            override async capture(): Promise<CaptureResult> {
                await reader?.tick();
                await callRecorder({
                    id: meetingLiveId(meeting.id),
                    method: "stop",
                    params: { wait: false },
                    dir: liveDir,
                });
                return { startedAtMs: Date.now(), frames: [], endedEarly: "stopped" };
            }
        }
        await runRecorder({
            store,
            meetingId: meeting.id,
            display: "main",
            capture: meetingsConfigSchema.parse({}).global.capture,
            callWindow: (run) => {
                reader = new CallWindowReader({ ...run, port, everyMs: 60_000, keepShape: true });
                return reader;
            },
            deps: {
                recorder: new CallRecorder(async () => undefined),
                liveDir,
                startOcr: () => {},
                notify: async () => {},
            },
        });
        const rows = readFileSync(join(store.folder(meeting.id), CALL_READINGS_FILE), "utf8")
            .trim()
            .split("\n");
        expect(rows.map((row) => SafeJSON.parse(row, { strict: true }))).toMatchObject([
            { platform: "teams", speaking: [], muted: ["Bob Example"], people: ["Bob Example"] },
            // The stop ends the last row.
            { platform: "teams", speaking: null, muted: null, people: null },
        ]);
        expect(closed).toBe(1);
    });
    test("without a screen grant the native session keeps both sidecars and never opens a frame capture", async () => {
        const store = new MeetingStore(new Storage("meetings-sound-only"));
        const meeting = await store.create(
            { title: "Orchard planning", start: "2026-11-03T12:00:00Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const liveDir = mkdtempSync(join(tmpdir(), "sound-only-live-"));
        const calls: string[][] = [];
        class FixtureRecorder extends NativeFrameRecorder {
            override async capture(): Promise<CaptureResult> {
                throw new Error("unexpected frame capture");
            }
            override async startAudioSession(options: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
                const session = await super.startAudioSession(options);
                // The stop request takes effect after the driver accepts the native state event.
                setImmediate(() => {
                    void callRecorder({ id: meetingLiveId(meeting.id), method: "stop", dir: liveDir });
                });
                return session;
            }
        }
        const recorder = new FixtureRecorder({
            axTool: async () => [
                process.execPath,
                join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
                "--fixture-audio-three",
            ],
            launch: (argv) => {
                calls.push(argv);
                return argv;
            },
        });
        const state = await runRecorder({
            store,
            meetingId: meeting.id,
            capture: meetingsConfigSchema.parse({}).global.capture,
            withoutScreen: "Screen Recording is not granted to Fixture",
            deps: {
                recorder,
                liveDir,
                failurePauseMs: 0,
                startOcr: () => {
                    throw new Error("unexpected OCR worker");
                },
                notify: async () => {},
            },
        });
        expect(calls.some((argv) => argv.includes("audio-record") && argv.includes("--without-screen"))).toBe(true);
        expect(state.frames).toBe(0);
        expect(existsSync(join(store.folder(meeting.id), "frames"))).toBe(false);
        const saved = new MeetingStore(store.storage).read(meeting.id)?.recording;
        expect(saved?.warning).toContain("Screen frames omitted: Screen Recording is not granted to Fixture");
        const rows = readAudioRows(store.folder(meeting.id));
        expect(new Set(rows.map((row) => row.source))).toEqual(new Set(["mic", "system"]));
        expect(rows.every((row) => existsSync(join(store.folder(meeting.id), row.file)))).toBe(true);
    });
    test.each(["--fixture-audio-three", "--fixture-no-mic-grant", "--fixture-audio-loss"])(
        "native session %s keeps rows, counts files, and salvages an interrupted segment",
        async (mode) => {
            const store = new MeetingStore(new Storage("meetings-session-recorder"));
            const created = await store.create(
                { title: "Continuous sound", start: "2026-11-03T12:00:00.000Z", createdBy: "record" },
                { command: "record start", change: "created" }
            );
            const folder = store.folder(created.id);
            const previous = join(folder, ".piece", "audio-session-earlier");
            mkdirSync(previous, { recursive: true });
            writeFileSync(join(previous, "audio-000002-system.m4a"), "unfinished segment");
            const liveDir = mkdtempSync(join(tmpdir(), "meeting-session-live-"));
            class SessionRecorder extends NativeFrameRecorder {
                readonly requests: CaptureRequest[] = [];
                override capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
                    this.requests.push(request);
                    return super.capture(
                        {
                            ...request,
                            hooks: {
                                ...request.hooks,
                                onFrame: (frame) => {
                                    request.hooks?.onFrame?.(frame);
                                    void callRecorder({
                                        id: meetingLiveId(created.id),
                                        method: "stop",
                                        dir: liveDir,
                                    }).catch(() => undefined);
                                },
                            },
                        },
                        signal
                    );
                }
            }
            const recorder = new SessionRecorder({
                axTool: async () => [
                    process.execPath,
                    join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
                    mode,
                ],
                launch: (argv) => argv,
            });
            const state = await runRecorder({
                store,
                meetingId: created.id,
                // The continuous session is a setting; the default records the sound inside the pieces.
                capture: meetingsConfigSchema.parse({
                    global: { capture: { recorders: { native: { audio: { mode: "session" } } } } },
                }).global.capture,
                audio: ["mic", "system"],
                deps: {
                    recorder,
                    liveDir,
                    startOcr: () => undefined,
                    notify: async () => undefined,
                    toJpeg: async (_png, jpg) => {
                        await Bun.write(jpg, "jpeg");
                    },
                    pieceSec: 1,
                    failurePauseMs: 0,
                },
            });
            const kept = readAudioRows(folder);
            const expectedFiles = mode === "--fixture-audio-three" ? 6 : mode === "--fixture-audio-loss" ? 2 : 1;
            expect(kept.filter((row) => row.kept === "normal")).toHaveLength(expectedFiles);
            expect(kept.filter((row) => row.kept === "salvaged")).toEqual([
                expect.objectContaining({ source: "system" }),
            ]);
            expect(kept.every((row) => existsSync(join(folder, row.file)))).toBe(true);
            if (mode === "--fixture-audio-loss") {
                expect(kept.filter((row) => row.kept === "normal").map((row) => row.lostSpans)).toEqual([
                    [[100, 1750]],
                    [[100, 1750]],
                ]);
            }
            expect(recorder.requests.every((request) => request.audio === undefined)).toBe(true);
            expect(existsSync(join(folder, ".piece"))).toBe(false);
            expect(store.read(created.id)?.recording?.audio).toMatchObject({ files: expectedFiles });
            if (mode === "--fixture-no-mic-grant") {
                expect(kept.filter((row) => row.kept === "normal").map((row) => row.source)).toEqual(["system"]);
                expect(state.warning?.match(/the microphone is not granted/gi)).toHaveLength(1);
            }
        }
    );

    test("a request without the microphone grant holds system only, and the recording says so", async () => {
        const { state, requests } = await recording();

        expect(requests[0]?.audio?.sources).toEqual(["mic", "system"]);
        expect(requests.slice(1).map((request) => request.audio?.sources)).toEqual([["system"]]);
        expect(state.warning).toContain("The microphone is not granted");
    });

    test("a track with startMs -240 gets a zeroAt 0.24 s before the first frame", async () => {
        const { rows } = await recording();
        const system = rows.find((row) => row.source === "system");

        expect(system).toMatchObject({ at: "2026-11-03T12:00:10.000Z", zeroAt: "2026-11-03T12:00:09.760Z" });
        expect(system?.kept).toBeUndefined();
        expect(system?.lostSpans).toEqual([[100, 1750]]);
    });

    test("a file left in the piece folder is in the folder audio with a salvaged row after begin()", async () => {
        const { folder, rows } = await recording();
        const salvaged = rows.filter((row) => row.kept === "salvaged");

        expect(salvaged).toEqual([expect.objectContaining({ source: "mic", mutedSpans: [] })]);
        expect(salvaged[0]?.file).toMatch(/^audio\/.+-mic-salvaged\.m4a$/);
        expect(existsSync(join(folder, salvaged[0]?.file ?? "missing"))).toBe(true);
        expect(readdirSync(join(folder, "audio"))).toHaveLength(2);
        expect(existsSync(join(folder, ".piece"))).toBe(false);
    });
});

describe("audio.jsonl rows", () => {
    test("a row from before zeroAt and kept still reads, and a malformed one is skipped", () => {
        const folder = mkdtempSync(join(tmpdir(), "audio-rows-"));
        writeFileSync(
            join(folder, "audio.jsonl"),
            [
                '{"file":"audio/a-mic.m4a","source":"mic","at":"2026-11-03T12:00:00.000Z","durationMs":900,"mutedSpans":[]}',
                "not json",
                '{"file":"audio/b-system.m4a","source":"system","at":"2026-11-03T12:00:30.000Z","durationMs":30000,"mutedSpans":[[0,10]],"zeroAt":"2026-11-03T12:00:29.900Z"}',
            ].join("\n")
        );

        expect(readAudioRows(folder)).toEqual([
            { file: "audio/a-mic.m4a", source: "mic", at: "2026-11-03T12:00:00.000Z", durationMs: 900, mutedSpans: [] },
            {
                file: "audio/b-system.m4a",
                source: "system",
                at: "2026-11-03T12:00:30.000Z",
                durationMs: 30_000,
                mutedSpans: [[0, 10]],
                zeroAt: "2026-11-03T12:00:29.900Z",
            },
        ]);
    });

    test("our microphone track counts only while a file of it is there", async () => {
        const store = new MeetingStore(new Storage(`meetings-own-mic-${process.pid}`));
        const record = await store.create(
            { title: "Planning", start: "2026-11-03T12:00:00.000Z", createdBy: "record" },
            { command: "new", change: "fixture" }
        );
        const folder = store.folder(record.id);
        const opened = OpenedMeeting.of(store, record);
        expect(ownMicrophone(opened)).toBe("none");

        mkdirSync(join(folder, "audio"), { recursive: true });
        const row = { file: "audio/a-mic.m4a", source: "mic", at: record.start, durationMs: 900, mutedSpans: [] };
        writeFileSync(join(folder, "audio.jsonl"), `${SafeJSON.stringify(row)}\n`);
        // Never "present": "gone", or "none" where a symlinked parent of the test home drops the row of a missing file.
        expect(["gone", "none"]).toContain(ownMicrophone(opened));

        writeFileSync(join(folder, row.file), "sound");
        expect(ownMicrophone(opened)).toBe("present");
    });

    test("a row whose file leaves the audio folder, by its path or through a symlink, is skipped", () => {
        const root = mkdtempSync(join(tmpdir(), "audio-rows-escape-"));
        const folder = join(root, "meeting");
        mkdirSync(join(folder, "audio"), { recursive: true });
        writeFileSync(join(root, "outside.m4a"), "not this meeting's sound");
        writeFileSync(join(folder, "audio", "inside.m4a"), "sound");
        symlinkSync(join(root, "outside.m4a"), join(folder, "audio", "link.m4a"));
        const row = (file: string) =>
            SafeJSON.stringify({
                file,
                source: "mic",
                at: "2026-11-03T12:00:00.000Z",
                durationMs: 900,
                mutedSpans: [],
            });
        writeFileSync(
            join(folder, "audio.jsonl"),
            [
                row("../outside.m4a"),
                row("audio/../../outside.m4a"),
                row(join(root, "outside.m4a")),
                row("audio/nested/inside.m4a"),
                row("audio/link.m4a"),
                row("audio/inside.m4a"),
            ].join("\n")
        );

        expect(readAudioRows(folder).map((one) => one.file)).toEqual(["audio/inside.m4a"]);
    });
});

describe("MeetingSound.slice", () => {
    const rows: AudioRow[] = (["mic", "system"] as const).map((source) => ({
        file: `audio/piece-${source}.m4a`,
        source,
        at: "2026-11-03T12:00:30.000Z",
        zeroAt: "2026-11-03T12:00:29.760Z",
        durationMs: 30_000,
        mutedSpans: [],
    }));
    const inputs: SoundInputs = {
        folder: "/meetings/sound-check",
        timelineZeroMs: Date.parse("2026-11-03T12:00:00.000Z"),
        rows,
        source: { path: "/sources/call.ogg", source: "wisprflow", layout: "left-mic", durationSec: 3600 },
        tracks: "best",
    };
    const measured: SoundInputs["clock"] = {
        version: 1,
        sources: {
            mic: { correctionSec: 0.1, pieces: 2, clear: 2 },
            system: { correctionSec: 0.1, pieces: 2, clear: 1 },
        },
    };

    test("listening takes the recorder's microphone first, on its stamp", () => {
        const slice = meetingSound(inputs).slice({ seat: "mic", fromSec: 40, toSec: 42, purpose: "listen" });

        expect(slice).toMatchObject({ track: "mic-raw", path: "/meetings/sound-check/audio/piece-mic.m4a" });
        expect(slice?.clock).toBe("stamp");
        expect(slice?.fileFromSec).toBeCloseTo(10.24, 6);
    });

    test("a voice sample takes a recorder track only when its clock is measured", () => {
        const stamped = meetingSound(inputs).slice({ seat: "mic", fromSec: 40, toSec: 42, purpose: "voice" });
        expect(stamped).toMatchObject({ track: "source-mic", path: "/sources/call.ogg", channel: 0, clock: "source" });
        expect(stamped?.fileFromSec).toBe(40);

        const sound = meetingSound({ ...inputs, clock: measured });
        expect(sound.tracks.find((track) => track.kind === "mic-raw")?.clock).toBe("measured");
        const voice = sound.slice({ seat: "mic", fromSec: 40, toSec: 42, purpose: "voice" });
        expect(voice).toMatchObject({ track: "mic-raw", clock: "measured" });
        expect(voice?.fileFromSec).toBeCloseTo(10.14, 6);
        // The measured piece carries its zero, so a sampling clock with another zero is refused.
        const verified = sound.verifiedVoiceSlice?.({ seat: "mic", fromSec: 40, toSec: 42 });
        expect(verified).toMatchObject({ track: "mic-raw", clock: "measured" });
        expect(verified?.sourceClockZeroSec).toBeCloseTo(40 - 10.14, 6);
    });

    test("a voice sample over a muted or lost recorder span falls back to the source's microphone", () => {
        const withSpans = (span: Partial<AudioRow>): SoundInputs => ({
            ...inputs,
            clock: measured,
            rows: rows.map((row) => (row.source === "mic" ? { ...row, ...span } : row)),
        });
        const request = { seat: "mic", fromSec: 40, toSec: 42, purpose: "voice" } as const;

        expect(meetingSound(withSpans({ mutedSpans: [[10_000, 11_000]] })).slice(request)?.track).toBe("source-mic");
        expect(meetingSound(withSpans({ lostSpans: [[11_500, 11_600]] })).slice(request)?.track).toBe("source-mic");
        expect(
            meetingSound(withSpans({ lostSpans: [[11_500, 11_600]] })).slice({ ...request, purpose: "listen" })?.track
        ).toBe("source-mic");
        expect(meetingSound(withSpans({ mutedSpans: [[20_000, 21_000]] })).slice(request)?.track).toBe("mic-raw");
    });

    test("without source sound a voice sample on a stamped recorder track is undefined", () => {
        const { source: _source, ...withoutSource } = inputs;
        const sound = meetingSound(withoutSource);

        expect(sound.slice({ seat: "mic", fromSec: 40, toSec: 42, purpose: "voice" })).toBeUndefined();
        expect(sound.slice({ seat: "mic", fromSec: 40, toSec: 42, purpose: "listen" })).toMatchObject({
            track: "mic-raw",
        });
    });

    test("the call seat takes the source's call channel; tracks: source and an uncovered span skip the recorder", () => {
        const call = meetingSound(inputs).slice({ seat: "call", fromSec: 40, toSec: 42, purpose: "listen" });
        expect(call).toMatchObject({ track: "source-call", channel: 1 });

        const sourceOnly = meetingSound({ ...inputs, tracks: "source" });
        expect(sourceOnly.slice({ seat: "mic", fromSec: 40, toSec: 42, purpose: "listen" })).toMatchObject({
            track: "source-mic",
        });
        expect(
            sourceOnly.slice({ seat: "mic", fromSec: 40, toSec: 42, purpose: "listen", track: "mic-raw" })
        ).toMatchObject({ track: "mic-raw" });
        expect(meetingSound(inputs).slice({ seat: "mic", fromSec: 100, toSec: 102, purpose: "listen" })).toMatchObject({
            track: "source-mic",
        });
    });
});

describe("soundRun", () => {
    const piece = (name: string, zeroSec: number, durationSec: number, extra: Partial<AudioRow> = {}): AudioRow => ({
        file: `audio/${name}-mic.m4a`,
        source: "mic",
        at: new Date(zeroSec * 1000).toISOString(),
        durationMs: durationSec * 1000,
        mutedSpans: [],
        ...extra,
    });

    test("a play from a time goes on through the track's later pieces: an overlap plays once, a gap is skipped, a muted span plays", () => {
        const sound = meetingSound({
            folder: "/meetings/run",
            timelineZeroMs: 0,
            tracks: "best",
            rows: [
                piece("p1", 0, 60),
                piece("p2", 59.998, 60, { mutedSpans: [[10_000, 20_000]], lostSpans: [[30_000, 30_100]] }),
                piece("p3", 130, 60),
                // Inside p3's time: it was heard already.
                piece("p4", 140, 20),
            ],
            source: { path: "/sources/call.ogg", source: "wisprflow", layout: "right-mic", durationSec: 3600 },
        });
        const run = (kind: string, fromSec: number, toSec?: number) => {
            const track = sound.tracks.find((one) => one.kind === kind);
            return (track ? soundRun(track, { fromSec, ...(toSec === undefined ? {} : { toSec }) }) : []).map(
                (part) => [part.path, part.channel, Number(part.fileFromSec.toFixed(3)), part.fileToSec]
            );
        };

        expect(run("mic-raw", 45)).toEqual([
            ["/meetings/run/audio/p1-mic.m4a", undefined, 45, 60],
            ["/meetings/run/audio/p2-mic.m4a", undefined, 0.002, 60],
            ["/meetings/run/audio/p3-mic.m4a", undefined, 0, 60],
        ]);
        // A time in a gap starts at the next piece; the source is one file with the seat's channel.
        expect(run("mic-raw", 125)).toEqual([["/meetings/run/audio/p3-mic.m4a", undefined, 0, 60]]);
        expect(run("source-mic", 100)).toEqual([["/sources/call.ogg", 1, 100, 3600]]);
        expect(run("mic-raw", 200)).toEqual([]);
        // A range ends in the piece that holds its end.
        expect(run("mic-raw", 45, 135)).toEqual([
            ["/meetings/run/audio/p1-mic.m4a", undefined, 45, 60],
            ["/meetings/run/audio/p2-mic.m4a", undefined, 0.002, 60],
            ["/meetings/run/audio/p3-mic.m4a", undefined, 0, 5],
        ]);
    });
});

const missingDecoder = !Bun.which("ffmpeg");
const decoderPrerequisite = missingDecoder ? " (unverified: FFmpeg is unavailable)" : "";

function requireSlice(slice: SoundSlice | undefined): SoundSlice {
    if (!slice) {
        throw new Error("Requested interval has no usable track");
    }

    return slice;
}

async function checkPcmMarker(cut: SoundSlice, marker: { index: number; value: number }) {
    const pcm = await decodeCut(cut);
    const index = pcm.findIndex((value) => Math.abs(value) > 0.8);

    if (index !== marker.index || pcm[index] !== marker.value) {
        throw new Error(`PCM marker differs: expected sample ${marker.index} = ${marker.value}, found ${index}`);
    }

    expect(pcm.length).toBe(Math.round((cut.fileToSec - cut.fileFromSec) * DECODE_RATE));
}

test.skipIf(missingDecoder)(
    `decoded markers follow both seats across a resumed recording with swapped channels${decoderPrerequisite}`,
    async () => {
        const files = new TemporaryArtifacts({ prefix: "signal-routes", maxFiles: 2 });
        try {
            const first = files.allocate("wav");
            const resumed = files.allocate("wav");
            const mic = new Float32Array(4 * DECODE_RATE);
            const call = new Float32Array(4 * DECODE_RATE);
            mic[2.25 * DECODE_RATE] = 0.875;
            call[2.5 * DECODE_RATE] = -0.875;
            await Promise.all([writePcm16(first, [mic, call]), writePcm16(resumed, [call, mic])]);

            const source = {
                path: first,
                source: "wisprflow",
                layout: "left-mic",
                durationSec: 4,
                pieces: [
                    { path: first, zeroSec: 0, durationSec: 4, layout: "left-mic" },
                    { path: resumed, zeroSec: 6, durationSec: 4, layout: "right-mic" },
                ],
            } as const;
            const inputs: SoundInputs = {
                source: { ...source, pieces: [...source.pieces] },
                folder: join(first, ".."),
                timelineZeroMs: 0,
                rows: [],
                tracks: "best",
            };
            const sound = meetingSound(inputs);
            for (const [path, fromSec, micChannel] of [
                [first, 2, 0],
                [resumed, 8, 1],
            ] as const) {
                for (const [seat, channel, index, value] of [
                    ["mic", micChannel, 4000, 0.875],
                    ["call", micChannel === 0 ? 1 : 0, 8000, -0.875],
                ] as const) {
                    const slice = requireSlice(sound.slice({ seat, fromSec, toSec: fromSec + 1, purpose: "voice" }));
                    expect(slice).toEqual({
                        track: `source-${seat}`,
                        path,
                        channel,
                        clock: "source",
                        fileFromSec: 2,
                        fileToSec: 3,
                    });
                    await checkPcmMarker(slice, { index, value });
                }
            }

            const request = { seat: "mic", fromSec: 8, toSec: 9, purpose: "voice" } as const;
            const wrong = meetingSound({
                ...inputs,
                source: { ...source, pieces: [source.pieces[0], { ...source.pieces[1], layout: "left-mic" }] },
            });
            await expect(
                checkPcmMarker(requireSlice(wrong.slice(request)), { index: 4000, value: 0.875 })
            ).rejects.toThrow("found 8000");
            expect(sound.slice({ ...request, fromSec: 3.5, toSec: 6.5 })).toBeUndefined();
        } finally {
            files.dispose();
        }
    },
    20_000
);

describe("alignPiece", () => {
    const rate = 1000;

    /** Bursts of noise between pauses, as speech is: a seeded pattern, so the run is the same every time. */
    function bursts(seconds: number): Float32Array {
        const out = new Float32Array(seconds * rate);
        let seed = 7;
        const random = () => {
            seed = (seed * 16_807) % 2_147_483_647;
            return seed / 2_147_483_647;
        };
        let index = 0;

        while (index < out.length) {
            const length = Math.round((0.08 + random() * 0.4) * rate);
            const level = random() < 0.5 ? 0.001 : 0.2 + random() * 0.5;

            for (let step = 0; step < length && index < out.length; step++, index++) {
                out[index] = (random() * 2 - 1) * level;
            }
        }

        return out;
    }

    test("it finds a piece 0.37 s after its stamp, and keeps the stamp for a flat piece", () => {
        const call = bursts(30);
        const stampSec = 10;
        const fromSec = alignReferenceFromSec(stampSec);
        const reference = call.slice(fromSec * rate, 19 * rate);
        const piece = call.slice(10.37 * rate, 15.37 * rate);
        const aligned = alignPiece({ piece, reference, rate, stampSec });

        expect(aligned.clear).toBe(true);
        expect(aligned.zeroSec).toBeCloseTo(10.37, 2);

        const flat = new Float32Array(5 * rate).fill(0.1);
        expect(alignPiece({ piece: flat, reference, rate, stampSec })).toEqual({ zeroSec: stampSec, clear: false });
    });

    test("a piece of several minutes is matched on its first seconds and still finds its offset", () => {
        const call = bursts(400);
        const stampSec = 10;
        const reference = call.slice(alignReferenceFromSec(stampSec) * rate);
        const piece = call.slice(10.37 * rate, 310.37 * rate);
        const aligned = alignPiece({ piece, reference, rate, stampSec });

        expect(aligned.clear).toBe(true);
        expect(aligned.zeroSec).toBeCloseTo(10.37, 2);
    });

    test.skipIf(missingDecoder)(
        `a measured recorder offset selects the exact marker and a silent piece remains stamped${decoderPrerequisite}`,
        async () => {
            const files = new TemporaryArtifacts({ prefix: "signal-clock", maxFiles: 3 });
            try {
                const folder = files.allocateDirectory();
                mkdirSync(join(folder, "audio"));
                const sourcePath = files.allocate("wav");
                const envelope = bursts(18);
                const mic = Float32Array.from(
                    { length: 18 * DECODE_RATE },
                    (_, index) => envelope[Math.floor((index * rate) / DECODE_RATE)]! * 0.5
                );
                mic[10.25 * DECODE_RATE] = 0.875;
                const call = noise(mic.length, 31);
                const activeRow: AudioRow = {
                    file: "audio/piece-a.wav",
                    source: "mic",
                    at: new Date(9_750).toISOString(),
                    durationMs: 5000,
                    mutedSpans: [],
                };
                const quietRow: AudioRow = {
                    ...activeRow,
                    file: "audio/piece-b.wav",
                    source: "system",
                };
                await Promise.all([
                    writePcm16(sourcePath, [mic, call]),
                    writePcm16(join(folder, activeRow.file), [mic.slice(10 * DECODE_RATE, 15 * DECODE_RATE)]),
                    writePcm16(join(folder, quietRow.file), [new Float32Array(5 * DECODE_RATE)]),
                ]);
                const inputs: SoundInputs = {
                    folder,
                    timelineZeroMs: 0,
                    tracks: "best",
                    rows: [activeRow, quietRow],
                    source: { path: sourcePath, source: "wisprflow", layout: "left-mic", durationSec: 18 },
                };
                const measured = await measureSoundClock(inputs);
                expect(measured?.pieces).toEqual([
                    { source: "mic", file: activeRow.file, stampSec: 9.75, zeroSec: 10, clear: true },
                    { source: "system", file: quietRow.file, stampSec: 9.75, zeroSec: 9.75, clear: false },
                ]);
                const clock = measured!.clock;
                expect(clock).toEqual({
                    version: 1,
                    sources: {
                        mic: { correctionSec: 0.25, pieces: 1, clear: 1 },
                        system: { correctionSec: 0, pieces: 1, clear: 0 },
                    },
                });
                const request = { seat: "mic", fromSec: 10, toSec: 11, purpose: "voice" } as const;
                const sound = meetingSound({ ...inputs, clock });
                const cut = requireSlice(sound.slice(request));
                expect(cut).toEqual({
                    track: "mic-raw",
                    path: join(folder, activeRow.file),
                    fileFromSec: 0,
                    fileToSec: 1,
                    clock: "measured",
                });
                await checkPcmMarker(cut, { index: 4000, value: 0.875 });
                const negativeOffset = meetingSound({
                    ...inputs,
                    clock: {
                        ...clock,
                        sources: { ...clock.sources, mic: { correctionSec: -0.25, pieces: 1, clear: 1 } },
                    },
                });
                await expect(
                    checkPcmMarker(requireSlice(negativeOffset.slice(request)), { index: 4000, value: 0.875 })
                ).rejects.toThrow("found -1");
                expect(sound.slice({ ...request, seat: "call", track: "system" })).toBeUndefined();
                expect(sound.slice({ ...request, seat: "call" })).toMatchObject({
                    track: "source-call",
                    clock: "source",
                    fileFromSec: 10,
                    fileToSec: 11,
                });
                expect(sound.slice({ ...request, seat: "call", track: "system", purpose: "listen" })).toMatchObject({
                    track: "system",
                    clock: "stamp",
                });
            } finally {
                files.dispose();
            }
        },
        20_000
    );
});

/** A sound of always the same loudness whose pitch jumps as speech does: only a comparison by bands can place it. */
function evenVoice(seconds: number): Float32Array {
    const pitches = [180, 320, 520, 820, 1250, 1850, 2600, 3400];
    const samples = new Float32Array(seconds * DECODE_RATE);
    let seed = 7;
    let step = 0;

    for (let index = 0, next = 0, phase = 0; index < samples.length; index++) {
        if (index === next) {
            seed = (seed * 16_807) % 2_147_483_647;
            step = (2 * Math.PI * pitches[seed % pitches.length]!) / DECODE_RATE;
            next += Math.round((0.08 + (seed % 400) / 1000) * DECODE_RATE);
        }

        phase += step;
        samples[index] = Math.sin(phase) * 0.4;
    }

    return samples;
}

describe("a source that stopped and went on", () => {
    const RATE = 8000;
    const SECONDS = 420;

    /** What both recorders could hear: noise whose loudness changes as speech does, the same on every run. */
    function room(seed: number): Float32Array {
        const samples = noise(SECONDS * RATE, seed);
        let level = 0;

        for (let index = 0, next = 0; index < samples.length; index++) {
            if (index === next) {
                seed = (seed * 16_807) % 2_147_483_647;
                level = seed % 3 === 0 ? 0.01 : (seed % 100) / 100;
                next += Math.round((0.08 + (seed % 400) / 1000) * RATE);
            }

            samples[index] = samples[index]! * level;
        }

        return samples;
    }

    const wall: Record<AudioSource, Float32Array> = { mic: room(7), system: room(11) };

    /** The source's sound without the seconds from `stopSec` to `goSec`, and our pieces as they were recorded. */
    async function steps(options: {
        hole?: readonly [stopSec: number, goSec: number];
        captures: ReadonlyArray<readonly [fromSec: number, toSec: number]>;
        /** Our tracks hold nothing there. */
        silent?: readonly [fromSec: number, toSec: number];
        /** The stamps of a track are late by so many seconds. */
        late?: Partial<Record<AudioSource, number>>;
        /** This track of ours holds nothing at all. */
        mute?: AudioSource;
        /** Our microphone holds only these seconds. */
        onlyMic?: readonly [fromSec: number, toSec: number];
    }) {
        const [stopSec, goSec] = options.hole ?? [SECONDS, SECONDS];
        const pieces = options.captures.flatMap(([fromSec, toSec]) =>
            (["mic", "system"] as const).flatMap((source) =>
                Array.from({ length: Math.ceil((toSec - fromSec) / 60) }, (_, index): StampedPiece => {
                    const stampSec = fromSec + index * 60;
                    const durationSec = Math.min(60, toSec - stampSec);
                    return { source, file: `${source}-${stampSec}`, fromSec: 0, stampSec, durationSec };
                })
            )
        );
        const heard = {} as Record<AudioSource, ReturnType<typeof soundShape>>;

        for (const source of ["mic", "system"] as const) {
            const kept = new Float32Array((SECONDS - (goSec - stopSec)) * RATE);
            kept.set(wall[source].subarray(0, stopSec * RATE));
            kept.set(wall[source].subarray(goSec * RATE), stopSec * RATE);
            heard[source] = soundShape(kept, RATE);
        }

        return findClockSteps({
            pieces,
            sourceEndSec: SECONDS - (goSec - stopSec),
            shapeOf: async ({ source, stampSec, durationSec }) => {
                const late = options.late?.[source] ?? 0;
                const samples = new Float32Array(durationSec * RATE);
                const heardFrom = Math.max(0, stampSec - late);
                samples.set(
                    wall[source].subarray(heardFrom * RATE, (stampSec - late + durationSec) * RATE),
                    Math.round((heardFrom - stampSec + late) * RATE)
                );

                if (
                    options.mute === source ||
                    (source === "mic" && options.onlyMic && stampSec !== options.onlyMic[0])
                ) {
                    samples.fill(0);
                }

                const [from, to] = (options.silent ?? [0, 0]).map((sec) => Math.max(0, (sec - stampSec) * RATE));
                samples.fill(0, from, Math.max(from!, to!));
                return soundShape(samples, RATE);
            },
            referenceOf: async (source, fromStep, toStep) =>
                joinShapes({
                    parts: [heard[source]],
                    fromStep,
                    steps: toStep - fromStep,
                    windowSteps: heard[source].steps,
                }),
        });
    }

    test("a hole inside our own capture is a step in the middle of a piece", async () => {
        const found = await steps({ hole: [150, 166], captures: [[0, 420]] });

        expect(found?.first.mic?.correctionSec).toBeCloseTo(0, 1);
        expect(found?.steps).toHaveLength(1);
        const [step] = found!.steps;
        expect(step!.sources.mic?.correctionSec).toBeCloseTo(-16, 1);
        expect(step!.sources.system?.correctionSec).toBeCloseTo(-16, 1);
        // Never past the hole, and at most three seconds of good sound are given up on each side.
        expect(step!.lostFromSec).toBeGreaterThan(146);
        expect(step!.lostFromSec).toBeLessThanOrEqual(150);
        expect(step!.fromSec).toBeGreaterThanOrEqual(166);
        expect(step!.fromSec).toBeLessThan(170);
    });

    test("a recording without a hole has one correction, also when our recorder had a gap", async () => {
        const gap = [
            [0, 130],
            [160, 420],
        ] as const;

        for (const captures of [[[0, 420]] as const, gap]) {
            const found = await steps({ captures });
            expect(found?.steps).toEqual([]);
            expect(found?.first.mic?.correctionSec).toBeCloseTo(0, 1);
        }
    });

    test("a track beside the source is found, and one that says nothing gets no place", async () => {
        const found = await steps({ captures: [[0, 420]], late: { mic: 2.2 }, mute: "system" });

        expect(found?.steps).toEqual([]);
        expect(found?.first.mic).toEqual({ correctionSec: expect.closeTo(-2.2, 2), pieces: 3, clear: 3 });
        expect(found?.first.system).toBeUndefined();
    });

    test("a track with one minute of sound is found there, because more pieces are tried", async () => {
        const found = await steps({ captures: [[0, 420]], late: { mic: 0.7 }, onlyMic: [120, 180] });
        expect(found?.first.mic).toMatchObject({ correctionSec: expect.closeTo(-0.7, 2), clear: 1 });
    });

    test("a stable delay between the two tracks is no step of the clock", async () => {
        const found = await steps({ captures: [[0, 420]], late: { mic: 1 } });

        expect(found?.steps).toEqual([]);
        expect(found?.first.mic?.correctionSec).toBeCloseTo(-1, 1);
        expect(found?.first.system?.correctionSec).toBeCloseTo(0, 1);
    });

    test("a minute that says nothing takes the clock of its own capture", async () => {
        const found = await steps({
            hole: [150, 166],
            captures: [
                [0, 155],
                [180, 420],
            ],
            silent: [180, 300],
        });

        expect(found?.steps).toHaveLength(1);
        expect(found!.steps[0]!.sources.mic?.correctionSec).toBeCloseTo(-16, 1);
        expect(found!.steps[0]!.lostFromSec).toBeLessThanOrEqual(150);
        expect(found!.steps[0]!.fromSec).toBeLessThanOrEqual(300);
    });

    test("a hole before the first clear piece leaves the start without a correction", async () => {
        const found = await steps({
            hole: [100, 116],
            captures: [
                [0, 60],
                [180, 420],
            ],
            silent: [0, 60],
        });

        expect(found?.first).toEqual({});
        expect(found?.steps.map(({ lostFromSec, fromSec }) => [lostFromSec, fromSec])).toEqual([[0, 180]]);
        expect(found!.steps[0]!.sources.mic?.correctionSec).toBeCloseTo(-16, 1);
    });

    test("a capture after a gap that nothing measures has no place on the transcript", async () => {
        const found = await steps({
            hole: [150, 166],
            captures: [
                [0, 155],
                [180, 300],
            ],
            silent: [180, 300],
        });

        expect(found?.first.mic?.correctionSec).toBeCloseTo(0, 1);
        expect(found?.steps.map(({ lostFromSec, fromSec }) => [lostFromSec, fromSec])).toEqual([[155, 300]]);
    });

    describe("on the transcript clock", () => {
        const at = (sec: number) => new Date(sec * 1000).toISOString();
        const row = (source: AudioSource, fromSec: number): AudioRow => ({
            file: `audio/${source}-${fromSec}.m4a`,
            source,
            at: at(fromSec),
            durationMs: 60_000,
            mutedSpans: [],
        });
        const one = { pieces: 3, clear: 3 };
        const inputs: SoundInputs = {
            folder: "/meetings/hole",
            timelineZeroMs: 0,
            rows: [row("mic", 0), row("mic", 60), row("mic", 120)],
            source: { path: "/sources/call.ogg", source: "wisprflow", layout: "left-mic", durationSec: 164 },
            tracks: "best",
            clock: {
                version: 1,
                sources: { mic: { correctionSec: 0, ...one } },
                later: [{ lostFrom: at(80), from: at(96), sources: { mic: { correctionSec: -16, ...one } } }],
            },
        };
        const cut = (fromSec: number, toSec: number, purpose: "listen" | "voice" = "listen") => {
            const slice = meetingSound(inputs).slice({ seat: "mic", fromSec, toSec, purpose });
            return slice && [slice.track, slice.path.split("/").at(-1), slice.fileFromSec, slice.fileToSec];
        };

        test("each side of the step is cut from the seconds that hold it", () => {
            expect(cut(70, 75)).toEqual(["mic-raw", "mic-60.m4a", 10, 15]);
            expect(cut(85, 90)).toEqual(["mic-raw", "mic-60.m4a", 41, 46]);
            expect(cut(110, 115, "voice")).toEqual(["mic-raw", "mic-120.m4a", 6, 11]);
        });

        test("what our track cannot say is the source's sound", () => {
            expect(cut(78, 82)).toEqual(["source-mic", "call.ogg", 78, 82]);
            const lost = {
                ...inputs,
                clock: { ...inputs.clock!, later: [{ ...inputs.clock!.later![0]!, from: at(180) }] },
            };
            const slice = meetingSound(lost).slice({ seat: "mic", fromSec: 110, toSec: 115, purpose: "listen" });
            expect(slice).toMatchObject({ track: "source-mic", fileFromSec: 110 });
        });

        test("a play over the step skips what the source did not record", () => {
            const track = meetingSound(inputs).tracks.find((found) => found.kind === "mic-raw")!;
            const parts = soundRun(track, { fromSec: 70, toSec: 110 });
            expect(parts.map((part) => [part.path.split("/").at(-1), part.fileFromSec, part.fileToSec])).toEqual([
                ["mic-60.m4a", 10, 20],
                ["mic-60.m4a", 36, 60],
                ["mic-120.m4a", 0, 6],
            ]);
        });

        test("the clock with its step reads back from its file", () => {
            const folder = mkdtempSync(join(tmpdir(), "sound-steps-"));
            saveSoundClock(folder, inputs.clock!);
            expect(readSoundClock(folder)).toEqual(inputs.clock);
        });
    });
});

test.skipIf(missingDecoder)(
    `a track whose loudness says nothing is placed by its sound, and stays where the sound says nothing${decoderPrerequisite}`,
    async () => {
        const files = new TemporaryArtifacts({ prefix: "sound-place", maxFiles: 1 });

        try {
            const folder = files.allocateDirectory();
            mkdirSync(join(folder, "audio"));
            const heard = evenVoice(80);
            const row = (source: AudioSource): AudioRow => ({
                file: `audio/${source}.wav`,
                source,
                at: new Date(10_000).toISOString(),
                durationMs: 60_000,
                mutedSpans: [],
            });
            await Promise.all([
                writePcm16(join(folder, "call.wav"), [heard, noise(heard.length, 5)]),
                writePcm16(join(folder, "audio/mic.wav"), [heard.slice(7.8 * DECODE_RATE, 67.8 * DECODE_RATE)]),
                writePcm16(join(folder, "audio/system.wav"), [new Float32Array(60 * DECODE_RATE)]),
            ]);
            const measured = await measureSoundClock({
                folder,
                timelineZeroMs: 0,
                tracks: "best",
                rows: [row("mic"), row("system")],
                source: {
                    path: join(folder, "call.wav"),
                    source: "wisprflow",
                    layout: "left-mic",
                    durationSec: 80,
                },
            });

            expect(measured?.pieces.map(({ clear }) => clear)).toEqual([false, false]);
            expect(measured?.clock).toEqual({
                version: 1,
                sources: {
                    mic: { correctionSec: expect.closeTo(-2.2, 2), pieces: 1, clear: 1 },
                    system: { correctionSec: 0, pieces: 1, clear: 0 },
                },
            });
        } finally {
            files.dispose();
        }
    },
    20_000
);

test.skipIf(missingDecoder)(
    `each recording of a joined meeting is compared with its own sound${decoderPrerequisite}`,
    async () => {
        const files = new TemporaryArtifacts({ prefix: "sound-joined", maxFiles: 1 });

        try {
            const folder = files.allocateDirectory();
            mkdirSync(join(folder, "audio"));
            const heard = evenVoice(80);
            const cut = (fromSec: number, toSec: number) => heard.slice(fromSec * DECODE_RATE, toSec * DECODE_RATE);
            const at = (sec: number) => new Date(sec * 1000).toISOString();
            const row = (name: string, sec: number): AudioRow => ({
                file: `audio/${name}.wav`,
                source: "mic",
                at: at(sec),
                durationMs: 30_000,
                mutedSpans: [],
            });
            const piece = (name: string, zeroSec: number) => ({
                path: join(folder, `${name}.wav`),
                zeroSec,
                durationSec: 40,
            });
            const call = noise(40 * DECODE_RATE, 5);
            await Promise.all([
                writePcm16(join(folder, "first.wav"), [cut(0, 40), call]),
                writePcm16(join(folder, "second.wav"), [cut(40, 80), call]),
                writePcm16(join(folder, "audio/one.wav"), [cut(4, 34)]),
                writePcm16(join(folder, "audio/two.wav"), [cut(48.5, 78.5)]),
            ]);
            const measured = await measureSoundClock({
                folder,
                timelineZeroMs: 0,
                tracks: "best",
                rows: [row("one", 5), row("two", 110)],
                clock: { version: 1, sources: {}, later: [{ from: at(110), sources: {} }] },
                source: {
                    path: join(folder, "first.wav"),
                    source: "wisprflow",
                    layout: "left-mic",
                    durationSec: 140,
                    pieces: [piece("first", 0), piece("second", 100)],
                },
            });
            const placed = (sec: number) => ({ mic: { correctionSec: expect.closeTo(sec, 2), pieces: 1, clear: 1 } });
            expect(measured?.clock).toEqual({
                version: 1,
                sources: placed(-1),
                later: [{ from: at(110), sources: placed(-1.5) }],
            });
        } finally {
            files.dispose();
        }
    },
    20_000
);

describe("every time of our recorder after a hole that the source closed", () => {
    const start = Date.parse("2026-11-03T12:00:00.000Z");
    const at = (sec: number) => new Date(start + sec * 1000).toISOString();
    const one = { pieces: 3, clear: 3 };
    /** The source stopped at second 240 and went on at 256; our sound from 238 to 258 fits both sides. */
    const stepped: SoundClock = {
        version: 1,
        sources: { mic: { correctionSec: -0.1, ...one }, system: { correctionSec: -0.3, ...one } },
        later: [
            {
                lostFrom: at(238),
                from: at(258),
                sources: { mic: { correctionSec: -16.1, ...one }, system: { correctionSec: -16.3, ...one } },
            },
        ],
    };
    const secOf = (clock: LineClock, sec: number) => clock.secAt(start + sec * 1000);

    test("a wall time and a second of the lines turn into each other on both sides of the hole", () => {
        const clock = new LineClock(start, stepped);

        // The hole is 16 seconds. The small delay of each track belongs to its sound, never to a picture.
        expect([100, 237, 258, 300].map((sec) => secOf(clock, sec))).toEqual([100, 237, 242, 284]);
        expect([100, 237, 242, 284].map((sec) => (clock.msAt(sec) - start) / 1000)).toEqual([100, 237, 258, 300]);
        // Inside the hole the seconds never pass the one where the lines go on.
        expect([240, 250].map((sec) => secOf(clock, sec))).toEqual([240, 242]);
        expect([237, 240, 257, 258].map((sec) => clock.holds(start + sec * 1000))).toEqual([true, false, false, true]);
        expect(clock.placed(start + 230_000, start + 270_000)).toEqual([
            { fromSec: 230, toSec: 238 },
            { fromSec: 242, toSec: 254 },
        ]);
        expect(clock.placed(start + 240_000, start + 250_000)).toEqual([]);
    });

    test("a clock without a hole is the plain difference, and the next recording of a join has its own start", () => {
        const plain = new LineClock(start, { version: 1, sources: stepped.sources });
        expect(plain.hasSteps).toBe(false);
        expect(secOf(plain, 300.123)).toBe(300.123);

        const joined = new LineClock(start, {
            ...stepped,
            later: [...stepped.later!, { from: at(600), sources: { mic: { correctionSec: -0.2, ...one } } }],
        });
        expect([300, 599, 600, 700].map((sec) => secOf(joined, sec))).toEqual([284, 583, 600, 700]);
    });

    test("a hole before the first clear piece counts whole", () => {
        const clock = new LineClock(start, {
            version: 1,
            sources: {},
            later: [{ lostFrom: at(0), from: at(20), sources: { mic: { correctionSec: -16, ...one } } }],
        });
        expect(secOf(clock, 300)).toBe(284);
    });

    test("a picture from inside or before the hole says nothing wrong about the lines around it", async () => {
        const store = new MeetingStore(new Storage(`meetings-hole-frames-${process.pid}`));
        const record = await store.create(
            {
                title: "Planning",
                start: at(0),
                createdBy: "record",
                recording: {
                    status: "stopped",
                    spans: [{ from: at(0), to: at(600) }],
                    displaySpans: [{ displayId: 1, from: at(0), to: at(600) }],
                },
            },
            { command: "new", change: "fixture" }
        );
        const folder = store.folder(record.id);
        saveSoundClock(folder, stepped);
        const rows = [
            ["agenda", 237],
            ["lobby", 245],
            ["budget", 258],
        ].map(
            ([name, sec]): OcrRow => ({
                file: `frames/${name}.jpg`,
                at: at(Number(sec)),
                displayId: 1,
                text: String(name),
                blocks: [{ text: String(name), confidence: 1, bounds: { x: 0.1, y: 0.1, width: 0.4, height: 0.05 } }],
            })
        );
        writeFileSync(join(folder, "ocr.jsonl"), rows.map((one) => `${SafeJSON.stringify(one)}\n`).join(""));
        const index = rows.map(({ file, at, displayId }) => ({
            file,
            at,
            displayId,
            changePercent: 1,
            reason: "change",
        }));
        writeFileSync(join(folder, "frames.jsonl"), index.map((one) => `${SafeJSON.stringify(one)}\n`).join(""));

        // Second 244 of the lines is wall second 260, so the window reaches past the picture at 258.
        const { frames } = await meetingScreen({ store, record, atSec: 240, windowSec: 10 });
        expect(frames.map(({ text }) => text)).toContain("budget");
        // The picture from inside the hole has no second of the transcript; the others keep theirs.
        expect(frames.map(({ text, meetingSec }) => [text, meetingSec])).toEqual(
            expect.arrayContaining([
                ["lobby", undefined],
                ["budget", 242],
            ])
        );
        const live = readScreenRecord({ store, record, zeroMs: start });
        const near = (heard: string) =>
            termScreenConflict({ read: live, fix: { atSec: 242, heard, proposed: "zzzzzz" } });
        expect(near("budget")).toMatchObject({ form: "budget", atSec: 242 });
        expect(near("lobby")).toBeUndefined();
        // A span across the hole is two intervals of the transcript, not one.
        const coverage = screenCaptureCoverage({ record, clock: live.clock, nowMs: start + 700_000 });
        const split = [
            { fromSec: 0, toSec: 238 },
            { fromSec: 242, toSec: 584 },
        ];
        expect(coverage.recordingSpans).toEqual(split);
        expect(coverage.displaySpans).toEqual(split.map((part) => ({ displayId: 1, ...part })));

        // The Screen tab and a Moment keep the picture at its place and say that no second is its time.
        mkdirSync(join(folder, "frames"), { recursive: true });
        for (const { file } of rows) {
            writeFileSync(join(folder, file), createCanvas(20, 10).toBuffer("image/png"));
        }

        const timeline = await screenTimeline({ store, record });
        const places: Array<{ file: string; meetingSec: number; inPause: true | undefined }> = [
            { file: "frames/agenda.jpg", meetingSec: 237, inPause: undefined },
            { file: "frames/lobby.jpg", meetingSec: 242, inPause: true },
            { file: "frames/budget.jpg", meetingSec: 242, inPause: undefined },
        ];
        expect(timeline.frames.map(({ file, meetingSec, inPause }) => ({ file, meetingSec, inPause }))).toEqual(places);
        const screen = await readScreen({ meeting: record.id }, new MeetingStore(store.storage));
        expect(screen.frames.map(({ file, meetingSec, inPause }) => ({ file, meetingSec, inPause }))).toEqual(places);

        const context = alignScreenContext({
            read: readScreenRecord({ store, record, zeroMs: start, savedOnly: true }),
            observationGroup: "screen",
        });
        // The picture from inside the hole is no second capture of the second where the lines go on.
        expect(context.near({ fromSec: 242.5, toSec: 242.5 }).map(({ text }) => text)).toEqual(["budget"]);
        // Wall second 238.5 is inside the hole, so the picture before it shows nothing for it.
        expect(context.near({ fromSec: 238.5, toSec: 238.5 })).toEqual([]);
    });

    test("pictures, call readings, stays, captions and the screen note stand beside the line that was said then", async () => {
        const store = new MeetingStore(new Storage(`meetings-line-clock-${process.pid}`));
        const record = await store.create(
            {
                title: "Planning",
                start: at(0),
                createdBy: "record",
                recording: {
                    status: "stopped",
                    spans: [{ from: at(0), to: at(600) }],
                    displaySpans: [{ displayId: 1, from: at(0), to: at(600) }],
                },
            },
            { command: "new", change: "fixture" }
        );
        const folder = store.folder(record.id);
        saveSoundClock(folder, stepped);
        const row = (name: string, sec: number): OcrRow => ({
            file: `frames/${name}.jpg`,
            at: at(sec),
            displayId: 1,
            text: name,
            blocks: [{ text: name, confidence: 1, bounds: { x: 0.1, y: 0.1, width: 0.4, height: 0.05 } }],
        });
        const rows = [row("agenda", 100), row("lobby", 245), row("budget", 300)];
        writeFileSync(join(folder, "ocr.jsonl"), rows.map((one) => `${SafeJSON.stringify(one)}\n`).join(""));
        const index = rows.map(({ file, at, displayId }) => ({
            file,
            at,
            displayId,
            changePercent: 1,
            reason: "change",
        }));
        writeFileSync(join(folder, "frames.jsonl"), index.map((one) => `${SafeJSON.stringify(one)}\n`).join(""));

        const { frames } = await meetingScreen({ store, record, atSec: 284, windowSec: 0 });
        expect(frames.map(({ text, meetingSec }) => [text, meetingSec])).toEqual([["budget", 284]]);
        const read = readScreenRecord({ store, record, zeroMs: start, savedOnly: true });
        const context = alignScreenContext({ read, observationGroup: "screen" });
        expect(context.observations.map(({ text, atSec }) => [text, atSec])).toEqual([
            ["agenda", 100],
            ["budget", 284],
        ]);
        expect(context.near({ fromSec: 284.5, toSec: 285 }).map(({ text }) => text)).toEqual(["budget"]);
        const notePath = join(folder, "screen.md");
        writeScreenNote({ record, meetingFolder: folder, notePath, zeroMs: start });
        expect(readFileSync(notePath, "utf8")).toContain("transcript 04:44");

        for (const [sec, speaking, muted] of [
            [100, ["Alice"], []],
            [241, ["Cyril"], []],
            [245, ["Bob"], []],
            [300, ["Dana"], ["Alice"]],
        ] as const) {
            appendCallReading(folder, {
                version: 1,
                at: start + sec * 1000,
                platform: "teams",
                reader: "accessibility",
                people: null,
                speaking: [...speaking],
                muted: [...muted],
            });
        }

        const readings = readOwnReadings(folder, start)!;
        expect(readings.speaking.map((one) => [one.tSec, one.speaking, one.muted])).toEqual([
            [100, ["Alice"], []],
            // Cyril spoke inside the hole only. Bob's reading held until the next one, so it counts from where the lines go on.
            [242, ["Bob"], []],
            [284, ["Dana"], ["Alice"]],
        ]);
        expect(readings.coverage).toEqual([
            { fromSec: 100, toSec: 102 },
            { fromSec: 242, toSec: 286 },
        ]);

        const teams = join(folder, "teams.json");
        const attendance = [
            { name: "Bob", joinedAt: at(30), leftAt: at(300) },
            { name: "Cyril", joinedAt: at(400), leftAt: at(500) },
        ];
        writeFileSync(teams, SafeJSON.stringify([{ meeting: { title: "Planning", startedAt: at(0) }, attendance }]));
        const timeline = CallTimeline.stored(record, store);
        expect((await timeline.stays(teams)).presence.map((stay) => [stay.name, stay.fromSec, stay.toSec])).toEqual([
            ["Bob", 30, 284],
            ["Cyril", 384, 484],
        ]);

        const captions = captionSegments({
            entries: [
                { speaker: "Alice", startSec: 100, text: "Before." },
                { speaker: "Dana", startSec: 284, text: "After." },
            ],
            clock: timeline.lines,
            startedMs: start,
            durationSec: 600,
        });
        expect(captions.map((caption) => caption.start)).toEqual([100, 300]);
    });
});

test("the recheck saves a clock only for a recording with a step, and only when asked", async () => {
    const store = new MeetingStore(new Storage(`meetings-sound-recheck-${process.pid}`));
    const old: SoundClock = { version: 1, sources: { mic: { correctionSec: 0.1, pieces: 2, clear: 1 } } };
    const stepped: SoundClock = {
        ...old,
        later: [{ lostFrom: "2026-11-03T12:05:00.000Z", from: "2026-11-03T12:05:20.000Z", sources: old.sources }],
    };
    const records = ["2026-11-03_12-00-stopped", "2026-11-04_12-00-whole", "2026-11-05_12-00-no-sound"].map((id) => {
        const record = meetingRecordSchema.parse({
            version: 1,
            id,
            title: id,
            project: "general",
            labels: [],
            start: "2026-11-03T12:00:00.000Z",
            createdAt: "2026-11-03T12:00:00.000Z",
            createdBy: "record",
            participants: [],
            items: [],
            history: [],
        });
        mkdirSync(store.folder(id), { recursive: true });
        // The apply takes the record's lock, so the record is in the store.
        writeFileSync(join(store.folder(id), MEETING_FILE), SafeJSON.stringify(record));
        saveSoundClock(store.folder(id), old);
        return record;
    });

    for (const { id } of records.slice(0, 2)) {
        appendAudioRow(store.folder(id), {
            file: "audio/mic.m4a",
            source: "mic",
            at: "2026-11-03T12:00:00.000Z",
            durationMs: 60_000,
            mutedSpans: [],
        });
    }

    const inputs = spyOn(soundModule, "readSoundInputs").mockImplementation(async (opened) => ({
        folder: store.folder(opened.record.id),
        timelineZeroMs: 0,
        rows: [],
        tracks: "best",
    }));
    const measure = spyOn(soundModule, "measureSoundClock").mockImplementation(async ({ folder }) => ({
        clock: folder.endsWith("stopped") ? stepped : old,
        pieces: [],
    }));

    try {
        const found = [{ meeting: records[0]!.id, before: old, clock: stepped, moved: {} }];
        const preview = await recheckSoundClocks({ store, records });
        expect(preview).toEqual({ checked: 2, meetings: found, skipped: [], applied: false });
        expect(readSoundClock(store.folder(records[0]!.id))).toEqual(old);

        const applied = await recheckSoundClocks({ store, records, apply: true });
        const saved = { ...stepped, earlier: [{ samples: [], sources: old.sources }] };
        expect(applied).toMatchObject({ meetings: [{ ...found[0]!, clock: saved }], applied: true });
        expect(readSoundClock(store.folder(records[0]!.id))).toEqual(saved);
        expect(readSoundClock(store.folder(records[1]!.id))).toEqual(old);
        const kept = readFileSync(join(applied.backup!, records[0]!.id, "sound-clock.json"), "utf8");
        expect(SafeJSON.parse(kept)).toEqual(old);
        expect((await recheckSoundClocks({ store, records })).checked).toBe(1);
    } finally {
        inputs.mockRestore();
        measure.mockRestore();
    }
});

test("a voice sample plays the sound it was cut from after its track moved, and stays follow the hole", async () => {
    const store = new MeetingStore();
    const start = Date.parse("2026-11-03T12:00:00.000Z");
    const at = (sec: number) => new Date(start + sec * 1000).toISOString();
    const one = { pieces: 3, clear: 3 };
    const before: SoundClock = { version: 1, sources: { mic: { correctionSec: 0.1, ...one } } };
    const after: SoundClock = {
        version: 1,
        sources: { mic: { correctionSec: -2.1, ...one } },
        later: [{ lostFrom: at(238), from: at(258), sources: { mic: { correctionSec: -18.1, ...one } } }],
    };
    const created = await store.create(
        { title: "Moved tracks", start: at(0), createdBy: "record", project: "planning" },
        { command: "new", change: "fixture" }
    );
    const record = await store.update(created.id, { command: "attendance", change: "fixture" }, (next) => {
        next.attendance = { from: "teams", people: [{ name: "Bob", fromSec: 30, toSec: 300 }] };
    });
    const folder = store.folder(record.id);
    const file = "audio/mic.m4a";
    mkdirSync(join(folder, "audio"), { recursive: true });
    writeFileSync(join(folder, file), "the sound of our microphone");
    appendAudioRow(folder, { file, source: "mic", at: at(0), durationMs: 600_000, mutedSpans: [] });
    saveSoundClock(folder, before);
    const sourceSha = await sha256FileAsync(join(folder, file));
    const sampleAt = (fromSec: number) => {
        const print = {
            meeting: record.id,
            sourceSha,
            seat: "mic" as const,
            track: "mic-raw" as const,
            fromSec,
            toSec: fromSec + 4,
            embedding: [1, 0],
            confirmedAt: at(900),
        } satisfies VoicePrint;
        const { results } = changeVoiceLearning({
            add: [
                {
                    project: "planning",
                    owner: { name: "Alice" },
                    print,
                    model: "fixture",
                    source: sourceForVoicePrint(print, record.id, `line-${fromSec}`),
                    origin: "enrol",
                    acquiredBy: "manual",
                },
            ],
        });
        const [added] = results;
        return added?.status === "added" ? added.id : undefined;
    };
    const heard = async (id: ReturnType<typeof sampleAt>) =>
        (await voiceSample({ store, id: id! })).fileFromSec.toFixed(1);
    const measure = spyOn(soundModule, "measureSoundClock").mockResolvedValue({ clock: after, pieces: [] });

    try {
        const old = sampleAt(20);
        expect(await heard(old)).toBe("19.9");
        const { meetings } = await recheckSoundClocks({ store, records: [record], apply: true });

        expect(meetings[0]?.moved.mic).toBeCloseTo(-2.2, 6);
        expect(readSoundClock(folder)?.earlier).toEqual([{ samples: [old!], sources: before.sources }]);
        expect(await heard(old)).toBe("19.9");
        expect(await heard(sampleAt(40))).toBe("42.1");
        expect(store.read(record.id)?.attendance?.people).toEqual([{ name: "Bob", fromSec: 30, toSec: 284 }]);
    } finally {
        measure.mockRestore();
    }
});

test("each recording of a stepped joined clock places its recorded time by its own start", () => {
    const at = (sec: number) => new Date(sec * 1000).toISOString();
    const by = (correctionSec: number) => ({ mic: { correctionSec, pieces: 3, clear: 3 } });
    const tracks = meetingSound({
        folder: "/meetings/joined",
        timelineZeroMs: 0,
        rows: [0, 600].map((sec) => ({
            file: `audio/mic-${sec}.m4a`,
            source: "mic" as const,
            at: at(sec),
            durationMs: 60_000,
            mutedSpans: [],
        })),
        tracks: "best",
        clock: {
            version: 1,
            sources: by(1),
            later: [
                { from: at(600), sources: by(3) },
                { lostFrom: at(620), from: at(630), sources: by(-7) },
            ],
        },
    }).tracks;
    const recorded = tracks[0]!.pieces.map((piece) => [piece.path.split("/").at(-1), piece.stretch?.recordedZeroSec]);

    expect(recorded).toEqual([
        ["mic-0.m4a", 1],
        ["mic-600.m4a", 603],
        ["mic-600.m4a", 603],
    ]);
});

test("the clock report names a joined recording as one, not as lost sound", () => {
    const printed: string[] = [];
    const print = spyOn(out, "println").mockImplementation((line) => {
        printed.push(String(line));
    });

    try {
        printClocks({
            checked: 1,
            applied: false,
            skipped: [],
            meetings: [
                {
                    meeting: "2026-11-03_12-00-joined",
                    moved: {},
                    clock: { version: 1, sources: {}, later: [{ from: "2026-11-03T13:00:00.000Z", sources: {} }] },
                },
            ],
        });
    } finally {
        print.mockRestore();
    }

    expect(printed.join("\n")).toContain("the next joined recording");
    expect(printed.join("\n")).not.toContain("undefined");
    expect(printed.join("\n")).not.toContain("stopped and went on");
});

test("an apply that fails leaves clock and stays old and says what was saved, and stays of a person are kept", async () => {
    const store = new MeetingStore(new Storage(`meetings-sound-apply-${process.pid}`));
    const at = (sec: number) => new Date(Date.parse("2026-11-03T12:00:00.000Z") + sec * 1000).toISOString();
    const one = { pieces: 3, clear: 3 };
    const before: SoundClock = { version: 1, sources: { mic: { correctionSec: 0, ...one } } };
    const after: SoundClock = {
        ...before,
        later: [{ lostFrom: at(100), from: at(120), sources: { mic: { correctionSec: -20, ...one } } }],
    };
    const made = async () => {
        const { id } = await store.create(
            { title: "Stays", start: at(0), createdBy: "record" },
            { command: "new", change: "fixture" }
        );
        const record = await store.update(id, { command: "attendance", change: "fixture" }, (next) => {
            next.attendance = { from: "teams", people: [{ name: "Bob", fromSec: 30, toSec: 300 }] };
        });
        appendAudioRow(store.folder(id), {
            file: "audio/mic.m4a",
            source: "mic",
            at: at(0),
            durationMs: 60_000,
            mutedSpans: [],
        });
        saveSoundClock(store.folder(id), before);
        return record;
    };
    const record = await made();
    let meanwhile = async () => {};
    const inputs = spyOn(soundModule, "readSoundInputs").mockImplementation(async (opened) => ({
        folder: store.folder(opened.record.id),
        timelineZeroMs: 0,
        rows: [],
        tracks: "best",
    }));
    const measure = spyOn(soundModule, "measureSoundClock").mockImplementation(async () => {
        await meanwhile();
        return { clock: after, pieces: [] };
    });

    try {
        const write = spyOn(store as unknown as { write(): void }, "write").mockImplementation(() => {
            throw new Error("the disk is full");
        });

        try {
            await expect(recheckSoundClocks({ store, records: [record], apply: true })).rejects.toThrow(
                /the disk is full\. Already saved: none\. The old clocks: .*sound-clock/
            );
        } finally {
            write.mockRestore();
        }

        expect(readSoundClock(store.folder(record.id))).toEqual(before);
        await recheckSoundClocks({ store, records: [record], apply: true });
        expect(store.read(record.id)?.attendance?.people).toEqual([{ name: "Bob", fromSec: 30, toSec: 280 }]);

        const byHand = await made();
        const people = [{ name: "Alice", fromSec: 40, toSec: 200 }];
        meanwhile = async () => {
            await store.update(byHand.id, { command: "attendance", change: "by hand" }, (next) => {
                next.attendance = { from: "user", people };
            });
        };
        await recheckSoundClocks({ store, records: [byHand], apply: true });
        expect(store.read(byHand.id)?.attendance).toEqual({ from: "user", people });
        expect(readSoundClock(store.folder(byHand.id))?.later).toEqual(after.later);
    } finally {
        inputs.mockRestore();
        measure.mockRestore();
    }
});

test("the recheck keeps what a failed comparison did not measure, and stops when the clock changed under it", async () => {
    const store = new MeetingStore(new Storage(`meetings-sound-kept-${process.pid}`));
    const at = (sec: number) => new Date(Date.parse("2026-11-03T12:00:00.000Z") + sec * 1000).toISOString();
    const by = (correctionSec: number, clear = 3) => ({ correctionSec, pieces: 3, clear });
    const before: SoundClock = { version: 1, sources: { mic: by(-2), system: by(1) } };
    const { id } = await store.create(
        { title: "Kept", start: at(0), createdBy: "record" },
        { command: "new", change: "fixture" }
    );
    const record = store.read(id)!;
    const folder = store.folder(id);
    appendAudioRow(folder, { file: "audio/mic.m4a", source: "mic", at: at(0), durationMs: 60_000, mutedSpans: [] });
    saveSoundClock(folder, before);
    const inode = () => statSync(join(folder, "evidence", "sound-clock.json")).ino;
    const first = inode();
    saveSoundClock(folder, before);
    // Replaced in one step, never rewritten in place.
    expect(inode()).not.toBe(first);

    let found: SoundClock = { version: 1, sources: { mic: by(0, 0), system: by(1, 0) } };
    let meanwhile = () => {};
    const inputs = spyOn(soundModule, "readSoundInputs").mockImplementation(async () => ({
        folder,
        timelineZeroMs: 0,
        rows: [],
        tracks: "best",
    }));
    const measure = spyOn(soundModule, "measureSoundClock").mockImplementation(async () => {
        meanwhile();
        return { clock: found, pieces: [] };
    });

    try {
        expect((await recheckSoundClocks({ store, records: [record], apply: true })).meetings).toEqual([]);

        found = { version: 1, sources: { mic: by(0, 0), system: by(6) } };
        meanwhile = () => saveSoundClock(folder, { version: 1, sources: { mic: by(-2), system: by(3) } });
        await expect(recheckSoundClocks({ store, records: [record], apply: true })).rejects.toThrow(
            /saved clock changed/
        );
        expect(readSoundClock(folder)?.sources.system).toEqual(by(3));

        meanwhile = () => {};
        await recheckSoundClocks({ store, records: [record], apply: true });
        expect(readSoundClock(folder)?.sources).toEqual({ mic: by(-2), system: by(6) });
    } finally {
        inputs.mockRestore();
        measure.mockRestore();
    }
});

test("the same-input check rejects one changed PCM sample", () => {
    const clean = new Float32Array([0, 0.125, -0.5]);
    const altered = new Float32Array([0, 0.125, -0.499]);
    expect(() => requireSamePcm(pcmHash(clean), pcmHash(altered))).toThrow("Selected PCM bytes differ");
});

test.skipIf(missingDecoder)(
    `a silent decode and a failed decode both leave identity unknown with different reasons${decoderPrerequisite}`,
    async () => {
        const files = new TemporaryArtifacts({ prefix: "signal-decode-status", maxFiles: 4 });
        const backend = spyOn(voice, "localVoiceBackend").mockReturnValue({
            model: "fixture-speech-status",
            embed(samples) {
                return speakerEmbeddingOf(() => {
                    throw new Error("Silence reached the inference backend");
                }, samples);
            },
        });
        try {
            const quiet = files.allocate("wav");
            const broken = files.allocate("wav");
            const quietCache = files.allocate("json");
            const brokenCache = files.allocate("json");
            await writePcm16(quiet, [new Float32Array(2 * DECODE_RATE)]);
            await Bun.write(broken, "not audio");
            const read = (audioPath: string, cachePath: string) =>
                voice.embedVoiceLines({
                    audioPath,
                    cachePath,
                    spans: [{ index: 0, fromSec: 0, toSec: 2 }],
                    channels: [{ channel: 0, track: "raw-mic" }],
                });
            const [silent] = await read(quiet, quietCache);
            const [failed] = await read(broken, brokenCache);
            expect(silent?.channels[0]).toMatchObject({
                quality: "unknown",
                reason: "Voice sample is quiet; identity remains unknown",
            });
            expect(failed?.channels[0]).toMatchObject({
                quality: "unknown",
                reason: expect.stringContaining("Audio window decode failed"),
            });
            expect(existsSync(quietCache)).toBe(true);
            expect(existsSync(brokenCache)).toBe(false);
        } finally {
            backend.mockRestore();
            files.dispose();
        }
    },
    20_000
);

test.skipIf(missingDecoder)(
    `a 44.1 kHz marker stays on the 16 kHz sample clock${decoderPrerequisite}`,
    async () => {
        const files = new TemporaryArtifacts({ prefix: "signal-resample", maxFiles: 1 });
        const inputRate = 44_100;
        // Allow one input sample of seek rounding and one output sample for the center of the resampling filter.
        const tolerance = Math.ceil(DECODE_RATE / inputRate + 1);
        const offsetSec = 0.5;
        try {
            const path = files.allocate("wav");
            await runFixtureFfmpeg([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                `aevalsrc=eq(n\\,${inputRate * offsetSec}):s=${inputRate}:d=1`,
                "-c:a",
                "pcm_s16le",
                path,
            ]);
            const samples = await decodeCut({ path, fileFromSec: 0, fileToSec: 1 });
            expect(samples.length).toBe(DECODE_RATE);
            const peak = samples.reduce(
                (best, value, index) => (Math.abs(value) > Math.abs(samples[best]!) ? index : best),
                0
            );
            expect(Math.abs(samples[peak]!)).toBeGreaterThan(0.1);
            expect(Math.abs(peak - offsetSec * DECODE_RATE)).toBeLessThanOrEqual(tolerance);
        } finally {
            files.dispose();
        }
    },
    20_000
);

test.skipIf(missingDecoder)(
    `identical WAV and M4A controls repeat at each origin and a partial cache retains the non-grid origin${decoderPrerequisite}`,
    async () => {
        const files = new TemporaryArtifacts({ prefix: "signal-decode-origin", maxFiles: 4 });
        const probe = spyOn(converter, "toFloat32AudioWindow");
        const embedded: string[] = [];
        const backend = spyOn(voice, "localVoiceBackend").mockReturnValue({
            model: "fixture-pcm-hash",
            embed(samples) {
                embedded.push(pcmHash(samples));
                return { embedding: [1, 0] };
            },
        });
        try {
            const filter = "aevalsrc=0.25*sin(2*PI*(193*t+8*t*t))|0.19*sin(2*PI*440*t):s=44100:d=12";
            for (const [extension, codec] of [
                ["wav", "pcm_s16le"],
                ["m4a", "aac"],
            ] as const) {
                const path = files.allocate(extension);
                await runFixtureFfmpeg(["-v", "error", "-f", "lavfi", "-i", filter, "-c:a", codec, path]);
                const read = async (origin: number) => {
                    const window = await decodeCut({ path, channel: 0, fileFromSec: origin, fileToSec: origin + 60 });
                    const samples = window.slice(
                        Math.round((5 - origin) * DECODE_RATE),
                        Math.round((8 - origin) * DECODE_RATE)
                    );
                    expect(samples.length).toBe(3 * DECODE_RATE);
                    return { samples, hash: pcmHash(samples) };
                };
                const zero = await read(0);
                const zeroRepeat = await read(0);
                const nonGrid = await read(1.123);
                const nonGridRepeat = await read(1.123);
                const grid = await read(2);
                const gridRepeat = await read(2);
                const repeats = [
                    [zero, zeroRepeat],
                    [nonGrid, nonGridRepeat],
                    [grid, gridRepeat],
                ] as const;
                const noiseFloor = Math.max(
                    ...repeats.map(([first, repeat]) => {
                        requireSamePcm(first.hash, repeat.hash);
                        return comparePcm(first.samples, repeat.samples).maxAbsoluteDelta;
                    })
                );
                expect(noiseFloor).toBe(0);

                // Other FFmpeg builds can seek differently. Measure the effect of origin alone before the cache test.
                for (const shifted of [nonGrid, grid]) {
                    const delta = comparePcm(zero.samples, shifted.samples);
                    if (delta.differentSamples > 0) {
                        expect(delta.differentSamples).toBeGreaterThan(0);
                        expect(() => requireSamePcm(zero.hash, shifted.hash)).toThrow("Selected PCM bytes differ");
                    } else {
                        requireSamePcm(zero.hash, shifted.hash);
                    }
                }

                const common = {
                    audioPath: path,
                    channels: [{ channel: 0, track: "raw-mic" }],
                } satisfies Pick<Parameters<typeof voice.embedVoiceLines>[0], "audioPath" | "channels">;
                const anchor = { index: 0, fromSec: 1.123, toSec: 3 };
                const selected = { index: 1, fromSec: 5, toSec: 8 };
                const cachePath = files.allocate("json");
                embedded.length = 0;
                const cold = await voice.embedVoiceLines({ ...common, spans: [anchor, selected], cachePath: "" });
                expect(embedded).toHaveLength(2);
                requireSamePcm(nonGrid.hash, embedded[1]!);
                await voice.embedVoiceLines({ ...common, spans: [anchor], cachePath });

                embedded.length = 0;
                probe.mockClear();
                const partial = await voice.embedVoiceLines({ ...common, spans: [anchor, selected], cachePath });
                expect(partial).toEqual(cold);
                expect(probe.mock.calls).toEqual([
                    [path, expect.objectContaining({ fromSec: 1.123, toSec: 61.123, channel: 0 })],
                ]);
                expect(embedded).toHaveLength(1);
                requireSamePcm(nonGrid.hash, embedded[0]!);
            }
        } finally {
            backend.mockRestore();
            probe.mockRestore();
            files.dispose();
        }
    },
    30_000
);

test("piece clocks measure a resumed piece and refuse stamps, unsupported tails, and a bad middle marker", () => {
    const evidence = {
        sourceRevision: "a".repeat(64),
        presentationId: "resumed",
        pieceId: "piece-b",
        sampleRate: DECODE_RATE,
        source: "measured",
        maxErrorSec: 0.0001,
        markers: [
            { sample: 0, transcriptSec: 6 },
            { sample: 32000, transcriptSec: 8.002 },
            { sample: 64000, transcriptSec: 10.004 },
        ],
    } as const;

    expect(fitPieceClock("fixed-offset", evidence)).toMatchObject({ kind: "unavailable" });
    expect(fitPieceClock("piece-drift", { ...evidence, source: "stamp" })).toMatchObject({ kind: "unavailable" });
    expect(
        fitPieceClock("piece-drift", {
            ...evidence,
            markers: [evidence.markers[0], { sample: 32000, transcriptSec: 8.1 }, evidence.markers[2]],
        })
    ).toMatchObject({ kind: "unavailable" });

    const sparse: Array<(typeof evidence.markers)[number]> = new Array(3);
    sparse[0] = evidence.markers[0];
    sparse[2] = evidence.markers[2];
    expect(fitPieceClock("piece-drift", { ...evidence, markers: sparse })).toMatchObject({ kind: "unavailable" });

    const fitted = fitPieceClock("piece-drift", evidence);
    expect(fitted.kind).toBe("ok");
    if (fitted.kind !== "ok") {
        throw new Error(fitted.reason);
    }
    expect(transcriptToSamples(fitted.value, { fromSec: 8.002, toSec: 10.004 })).toEqual({
        fromSample: 32000,
        toSample: 64000,
    });
    expect(transcriptToSamples(fitted.value, { fromSec: 5.99, toSec: 6.05 })).toBeUndefined();
    expect(transcriptToSamples(fitted.value, { fromSec: 10.003, toSec: 10.005 })).toBeUndefined();
});

test("copies of a recording keep physical lineage and retain separate immutable PCM addresses", () => {
    const samples = new Float32Array([0.125, -0.5, 0.25]);
    const origin = {
        sourceRevision: "a".repeat(64),
        pieceId: "one",
        track: "source-mic",
        channel: 1,
        sampleRate: 16_000,
        fromSample: 40,
        decodeOrigin: "ffmpeg:0",
        clockMapId: "map-one",
        presentationId: "one",
    } as const;
    const privateCopy = samples.slice();
    const alias = privateCopy.subarray(1);
    const owned = VerifiedPcm.take(privateCopy, origin);
    expect(privateCopy.byteLength).toBe(0);
    expect(alias.byteLength).toBe(0);
    expect(owned.copySamples()).toEqual(samples);
    expect(() => VerifiedPcm.take(samples.subarray(1), origin)).toThrow("whole buffer");
    expect(() => VerifiedPcm.take(new Float32Array([0, Number.NaN]), origin)).toThrow("non-finite");
    expect(samples).toHaveLength(3);
    const one = VerifiedPcm.create(samples, origin);
    const two = VerifiedPcm.create(samples, {
        ...origin,
        pieceId: "copy",
        clockMapId: "map-two",
        presentationId: "copy",
    });
    const derived = one.copySamples({ fromSample: 41, toSample: 43 });
    samples[1] = 0;
    derived[0] = 0;
    expect(one.copySamples({ fromSample: 41, toSample: 43 })).toEqual(new Float32Array([-0.5, 0.25]));
    expect(one.address.pcmDigest).toBe(two.address.pcmDigest);
    expect(one.address.lineageId).toBe(two.address.lineageId);
    expect(one.address.presentationId).not.toBe(two.address.presentationId);
    expect(one.address.clockMapId).not.toBe(two.address.clockMapId);
    expect(() => one.copySamples({ fromSample: 41, toSample: 44 })).toThrow();
});

test("decoded overshoot cannot discard the rest of a verified comparison window", async () => {
    const source = Float32Array.of(0, 1.01778, -1.04578, 0.875, -0.5);
    const decode = spyOn(converter, "toFloat32AudioWindow").mockResolvedValue(source);
    try {
        const decoder = soundModule.meetingWindowPcmDecoder(0);
        const request = { path: "speaker.wav", channel: 0 as const, span: { fromSample: 1, toSample: 5 } };
        const result = await decoder.decode(request);
        expect(result.samples).toEqual(Float32Array.of(1, -1, 0.875, -0.5));
        expect(result.originSample).toBe(0);
        expect(source[1]).toBeGreaterThan(1);
        for (const invalid of [NaN, Infinity, -Infinity]) {
            decode.mockResolvedValueOnce(Float32Array.of(0, invalid, 0, 0, 0));
            await expect(decoder.decode(request)).rejects.toThrow("finite");
        }
    } finally {
        decode.mockRestore();
    }
});

test("verified channel observations preserve independent activity and refuse missing layout", () => {
    expect(channelForSeat({ seat: "mic", layout: "right-mic" })).toBe(1);
    expect(channelForSeat({ seat: "call", layout: "right-mic" })).toBe(0);
    expect(channelForSeat({ seat: "mic", layout: "unknown" })).toBeUndefined();
    const samples = noise(4000, 661);
    const mic = VerifiedPcm.create(samples, {
        sourceRevision: "a".repeat(64),
        pieceId: "one",
        track: "source-mic",
        channel: 1,
        sampleRate: 2000,
        fromSample: 0,
        decodeOrigin: "fixture:0",
        clockMapId: "map-one",
    });
    const observation = observeChannels({
        pcm: mic,
        activity: {
            id: "fixture-mask",
            spans: [
                { fromSample: 1600, toSample: 2200 },
                { fromSample: 2000, toSample: 2600 },
            ],
        },
    });
    expect(observation.activity).toEqual({ kind: "observed", id: "fixture-mask", durationSamples: 1000 });
    expect(observation.rms).toBeGreaterThan(0.1);
    expect(observation.echo).toMatchObject({ kind: "unavailable" });
    expect(observeChannels({ pcm: mic }).activity).toMatchObject({ kind: "unavailable" });
});

test.skipIf(missingDecoder)(
    `verified resumed route decodes exact marker samples, file revision and origin${decoderPrerequisite}`,
    async () => {
        const files = new TemporaryArtifacts({ prefix: "verified-routes", maxFiles: 1 });
        try {
            const path = files.allocate("wav");
            const room = new Float32Array(DECODE_RATE * 4);
            const remote = new Float32Array(room.length);
            room[DECODE_RATE * 2.25] = 0.875;
            remote[DECODE_RATE * 2.5] = -0.875;
            await writePcm16(path, [remote, room]);
            const source = {
                path,
                source: "wisprflow",
                layout: "left-mic",
                durationSec: 4,
                pieces: [
                    { path, durationSec: 4, zeroSec: 0 },
                    { path, durationSec: 4, zeroSec: 6, layout: "right-mic" },
                ],
            } as const;
            const sound = meetingSound({
                folder: join(path, ".."),
                timelineZeroMs: 0,
                rows: [],
                source,
                tracks: "best",
            });
            expect(sound.slice({ seat: "mic", fromSec: 2, toSec: 3, purpose: "voice" })?.channel).toBe(0);
            expect(sound.verifiedVoiceSlice?.({ seat: "mic", fromSec: 2, toSec: 3 })).toBeUndefined();
            expect(sound.verifiedVoiceSlice?.({ seat: "mic", fromSec: 3, toSec: 7 })).toBeUndefined();
            const span = { fromSec: 8, toSec: 9 };
            const route = sound.verifiedVoiceSlice?.({ ...span, seat: "mic" });
            expect(route).toMatchObject({ channel: 1, sourceClockZeroSec: 6, path, track: "source-mic" });
            if (route?.channel === undefined) {
                throw new Error("Missing verified source channel");
            }

            const sourceRevision = await sha256FileAsync(path);
            const fitted = fitPieceClock("fixed-offset", {
                sourceRevision,
                presentationId: "resumed",
                pieceId: "physical-recording",
                source: "source",
                sampleRate: DECODE_RATE,
                maxErrorSec: 0,
                markers: [
                    { sample: 0, transcriptSec: 6 },
                    { sample: 32000, transcriptSec: 8 },
                    { sample: 64000, transcriptSec: 10 },
                ],
            });
            if (fitted.kind !== "ok") {
                throw new Error(fitted.reason);
            }

            const request = {
                path,
                span,
                track: route.track,
                channel: route.channel,
                clock: fitted.value,
                sourceRevision,
            };
            const target = await soundModule.decodeSoundRegion(request);
            const repeat = await soundModule.decodeSoundRegion(request);
            const fromFileStart = await soundModule.decodeSoundRegion({
                ...request,
                decoder: soundModule.meetingWindowPcmDecoder(0),
            });
            if (target.kind !== "ok" || repeat.kind !== "ok" || fromFileStart.kind !== "ok") {
                throw new Error("The generated marker recording failed to decode");
            }

            expect(target.value.address).toMatchObject({
                fromSample: 32000,
                toSample: 48000,
                sourceRevision: request.sourceRevision,
                clockMapId: fitted.value.id,
            });
            expect(repeat.value.address).toEqual(target.value.address);
            expect(target.value.copySamples().indexOf(0.875)).toBe(4000);
            expect(fromFileStart.value.address.pcmDigest).toBe(target.value.address.pcmDigest);
            expect(fromFileStart.value.address.decodeOrigin).not.toBe(target.value.address.decodeOrigin);
            expect(await soundModule.decodeSoundRegion({ ...request, sourceRevision: "e".repeat(64) })).toMatchObject({
                kind: "unavailable",
                reason: "Recording revision differs from the verified piece clock",
            });
        } finally {
            files.dispose();
        }
    },
    20_000
);

test("portable inference validates exact bytes, model lineage and the answer before mapping back to local samples", async () => {
    const { audioJob, validateResult, validateJob, decodedOutput, digest } = await import("./compute/contract");
    const { localCompute, turnsWorker } = await import("./compute/local");
    const { fixtureProfile, fixtureWorker, fixturePcm, fixtureScope } = await import("./testing/compute");
    const pcm = fixturePcm();
    const job = audioJob(pcm, fixtureProfile.id);
    const worker = localCompute({ worker: fixtureWorker });
    const run = () => worker.run(job, fixtureScope());
    const result = await run();
    expect(await run()).toEqual(result);
    if ("fault" in result) {
        throw new Error(result.fault);
    }
    expect(decodedOutput(pcm, result)).toMatchObject({
        kind: "ok",
        turns: [
            { fromSample: 1001, toSample: 1003 },
            { fromSample: 1002, toSample: 1004 },
        ],
    });
    expect(SafeJSON.stringify(job.submission)).not.toContain(pcm.address.pieceId);
    for (const bad of [
        { actor: "operator" },
        { v: 2 },
        { file: "local" },
        { callback: () => 0 },
        { bytes: 13 },
        { sha256: "f".repeat(64) },
    ]) {
        expect(validateJob({ ...job, submission: { ...job.submission, ...bad } })).toBeFalse();
    }
    const invalid = new Uint8Array(new Float32Array([NaN, 0, 0, 0]).buffer);
    expect(validateJob({ submission: { ...job.submission, sha256: digest(invalid) }, body: invalid })).toBeFalse();
    for (const change of [
        { intent: crypto.randomUUID() },
        { profile: "wrong" },
        { implementationHash: "a".repeat(64) },
        { modelHashes: [] },
        { modelHashes: ["b".repeat(64)] },
        { output: { kind: "turns", overlap: "unknown", turns: [{ first: 0, end: 5, group: 1 }] } },
        { output: { kind: "select", keys: [1] } },
    ]) {
        expect(
            validateResult({ raw: { ...result, ...change }, submission: job.submission, profile: fixtureProfile })
        ).toBeUndefined();
    }
    expect(await worker.run(audioJob(fixturePcm(true), fixtureProfile.id), fixtureScope())).toMatchObject({
        output: { kind: "silence" },
    });
    const missing = turnsWorker(fixtureProfile, { segmentation: "missing", embedding: "missing" });
    expect(await localCompute({ worker: missing }).run(job, fixtureScope())).toMatchObject({ fault: "unavailable" });
    job.body[0]! ^= 1;
    expect(await run()).toMatchObject({ fault: "invalid" });
});

test("a native profile pins the executable and model settings independently of detected speech", async () => {
    const { nativeProfile } = await import("./compute/local");
    const run = {
        backend: "sherpa",
        version: "fixture",
        nativeDigest: "a".repeat(64),
        embeddingDigest: "b".repeat(64),
        segmentationDigest: "c".repeat(64),
        settings: { threads: 1 },
    };
    const other = { ...run, nativeDigest: "d".repeat(64) };
    expect(nativeProfile(run)).toEqual(nativeProfile(other));
    expect(nativeProfile({ ...run, version: "other" })).not.toEqual(nativeProfile(other));
    expect(nativeProfile({ ...run, settings: { threads: 2 } })).not.toEqual(nativeProfile(other));
    expect(nativeProfile({ ...run, embeddingDigest: run.segmentationDigest })).not.toEqual(nativeProfile(other));
});

test("a worker cannot publish after its deadline even if processing delayed the timer", async () => {
    const { audioJob } = await import("./compute/contract");
    const { localCompute } = await import("./compute/local");
    const { fixturePcm, fixtureProfile, fixtureScope } = await import("./testing/compute");
    const job = audioJob(fixturePcm(), fixtureProfile.id);
    let now = Date.now();
    const scope = fixtureScope();
    const worker = localCompute({
        worker: {
            profile: fixtureProfile,
            async execute() {
                now = scope.deadlineMs + 1;
                return { kind: "silence" };
            },
        },
        now: () => now,
    });
    expect(await worker.run(job, scope)).toMatchObject({ fault: "timeout" });
    now = Date.now();
    const thrown = localCompute({
        worker: {
            profile: fixtureProfile,
            async execute() {
                now = scope.deadlineMs + 1;
                throw new Error("the worker failed after its deadline");
            },
        },
        now: () => now,
    });
    expect(await thrown.run(job, scope)).toMatchObject({ fault: "timeout" });
});

test("overlap in the verified portion of a clipped line withholds attribution without claiming full coverage", async () => {
    const { fixtureWindow } = await import("./testing/compute");
    const { makeCall, ordinary } = await import("./testing/scenarios");
    const { DetectedRoute } = await import("./engine/diarization/DetectedRoute");
    const { RecordingEvidence } = await import("./engine/diarization/RecordingEvidence");
    const { VerifiedPcm } = await import("./engine/signal/VerifiedPcm");
    const { pcm: full, clock } = fixtureWindow();
    const pcm = VerifiedPcm.create(full.copySamples({ fromSample: 80000, toSample: 160000 }), {
        ...full.address,
        fromSample: 80000,
    });
    const request = { pcm, lines: [], models: { embedding: "", segmentation: "" }, timeoutMs: 2000 };
    const stop = new AbortController();
    const detector = {
        id: "portable" as const,
        needsProjection: true,
        async detect() {
            stop.abort();
            return {
                kind: "ok" as const,
                pcmDigest: pcm.address.pcmDigest,
                overlap: "unknown" as const,
                turns: [{ fromSample: 80000, toSample: 160000, group: "0" }],
                overlapWarnings: [
                    { fromSample: 80000, toSample: 88000 },
                    { fromSample: 152000, toSample: 160000 },
                ],
            };
        },
    };
    const route = await DetectedRoute.detect(detector, request);
    const during = new AbortController();
    await expect(
        DetectedRoute.detect(
            {
                ...detector,
                async detect() {
                    during.abort();
                    return detector.detect();
                },
            },
            request,
            during.signal
        )
    ).rejects.toThrow();
    const { record, meeting: source } = await makeCall({ scenario: ordinary });
    const check = (windows: number[][]) => {
        const transcript = windows.map(([startSec, endSec]) => ({
            startSec,
            endSec,
            speaker: "Voice",
            text: "I will call.",
        }));
        const meeting = { ...source, transcript };
        return RecordingEvidence.bind({ record, meeting, pcm, clock, route, model: "fixture" }).forMeeting(
            record,
            meeting
        );
    };
    expect(
        check([
            [2, 5],
            [4, 6],
            [6, 8],
            [9, 11],
            [10, 12],
        ])
    ).toEqual([
        { fromSec: 4, toSec: 6 },
        { fromSec: 9, toSec: 11 },
    ]);
    expect(() => check([[4, 6]])).toThrow("No complete transcript line");
    await expect(DetectedRoute.detect(detector, request, stop.signal)).rejects.toThrow();
});

test("a stuck selection release cannot hold the compute slot and revocation during release discards the reply", async () => {
    const { selectionWorker } = await import("./compute/selection");
    const { digest, encode, submissionSchema } = await import("./compute/contract");
    const { fixtureSelectionProfile: profile, fixtureScope } = await import("./testing/compute");
    const { withTimeout } = await import("@genesiscz/utils/async");
    const body = encode({ candidates: [{ key: 0, excerpt: "Example" }] });
    const submission = submissionSchema.parse({
        v: 1,
        profile: profile.id,
        intent: crypto.randomUUID(),
        createdMs: Date.now(),
        bytes: body.length,
        sha256: digest(body),
        spec: { kind: "select", format: "json", choices: 1 },
    });
    let approved = true;
    let releasing = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const worker = selectionWorker({
        profile,
        approved: () => approved,
        async open() {
            return {
                id: profile.id,
                async choose() {
                    return [0];
                },
                dispose() {
                    releasing.resolve();
                    return gate.promise;
                },
            };
        },
    });
    try {
        const first = worker.execute({ submission, body }, { ...fixtureScope(), deadlineMs: Date.now() + 120 });
        await withTimeout(releasing.promise, 500);
        expect(await withTimeout(first, 900)).toMatchObject({ fault: "timeout" });
        releasing = Promise.withResolvers<void>();
        const second = worker.execute({ submission, body }, fixtureScope());
        await withTimeout(releasing.promise, 500);
        approved = false;
        gate.resolve();
        expect(await second).toMatchObject({ fault: "unavailable" });
    } finally {
        gate.resolve();
    }
});

test("synthetic excerpt selection releases its binding on error, cancellation and revocation", async () => {
    const { digest, encode, submissionSchema } = await import("./compute/contract");
    const { localCompute } = await import("./compute/local");
    const { selectionWorker } = await import("./compute/selection");
    const { fixtureScope, fixtureProfile } = await import("./testing/compute");
    const profile = { ...fixtureProfile, id: "selector", kind: "select" as const };
    const body = encode({ candidates: [{ key: 0, excerpt: "An invented excerpt" }] });
    const submission = submissionSchema.parse({
        v: 1,
        profile: profile.id,
        intent: crypto.randomUUID(),
        createdMs: Date.now(),
        bytes: body.length,
        sha256: digest(body),
        spec: { kind: "select", format: "json", choices: 1 },
    });
    for (const stage of ["ok", "bind", "call", "throw", "abort", "dispose", "after"]) {
        const cancel = new AbortController();
        let approved = true;
        let calls = 0;
        let disposals = 0;
        let aborted = false;
        const worker = selectionWorker({
            profile,
            approved: () => approved,
            async open() {
                if (stage === "bind") {
                    approved = false;
                }
                return {
                    id: profile.id,
                    async choose({ signal }) {
                        calls++;
                        if (stage === "throw") {
                            throw new Error("unavailable");
                        }
                        if (stage === "abort") {
                            cancel.abort();
                            aborted = signal.aborted;
                        }
                        if (stage === "call") {
                            approved = false;
                        }
                        return [0];
                    },
                    dispose() {
                        disposals++;
                        if (stage === "dispose") {
                            throw new Error("release failed");
                        }
                        if (stage === "after") {
                            approved = false;
                        }
                    },
                };
            },
        });
        const result = await localCompute({ worker }).run(
            { submission, body },
            { ...fixtureScope(), signal: cancel.signal }
        );
        expect(disposals).toBe(1);
        expect(calls).toBe(stage === "bind" ? 0 : 1);
        expect(aborted).toBe(stage === "abort");
        expect("fault" in result).toBe(stage !== "ok");
    }

    const bound = (dispose: () => Promise<void>, approved: () => boolean, disposeMs?: number) =>
        localCompute({
            worker: selectionWorker({
                profile,
                approved,
                disposeMs,
                open: async () => ({ id: profile.id, choose: async () => [0], dispose }),
            }),
        }).run({ submission, body }, fixtureScope());

    // Approval can go away while an asynchronous teardown is still pending.
    let approved = true;
    const teardown = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const pending = bound(
        () => {
            entered.resolve();
            return teardown.promise;
        },
        () => approved
    );
    await entered.promise;
    approved = false;
    teardown.resolve();
    expect(await pending).toMatchObject({ fault: "unavailable" });

    // A teardown that never settles ends the job, so the host can free its slot.
    const stuck = await bound(
        () => new Promise<void>(() => {}),
        () => true,
        20
    );
    expect(stuck).toMatchObject({ fault: "failed" });
});

test.skipIf(!Bun.which("ffmpeg"))(
    "whole-channel decoding keeps the physical side, refuses excess duration and preserves the short-window cap",
    async () => {
        const { writePcm16, noise, DECODE_RATE } = await import("./testing/signals");
        const files = new TemporaryArtifacts({ prefix: "recording-channel", maxFiles: 1 });
        try {
            const path = files.allocate("wav");
            const frames = DECODE_RATE * 2;
            await writePcm16(path, [noise(frames, 23), new Float32Array(frames)]);
            const left = await converter.toFloat32AudioTrack(path, { channel: 0, maxSec: 2 });
            const right = await converter.toFloat32AudioTrack(path, { channel: 1, maxSec: 2 });
            const streamed = await converter.toFloat32AudioTrack(path, { channel: 0, maxSec: 61 });
            expect(streamed).toEqual(left);
            expect(streamed.buffer.byteLength).toBe(left.byteLength);
            const abort = new AbortController();
            abort.abort();
            await expect(
                converter.toFloat32AudioTrack(path, { channel: 0, maxSec: 61, signal: abort.signal })
            ).rejects.toThrow();
            expect(left.length).toBe(frames);
            expect(right.length).toBe(frames);
            expect(left.some((value) => value !== 0)).toBe(true);
            expect(right.every((value) => value === 0)).toBe(true);
            const { decodeTrack } = await import("./engine/input/RecordingInputs");
            const { modes, substitute } = await import("./engine/modes");
            const { MeetingEngine } = await import("./engine/MeetingEngine");
            const { sha256File } = await import("@genesiscz/utils/fs/hash");
            const piece = { path, sha256: sha256File(path), sourceMeetingId: "fixture", offsetMs: 3000 };
            const own = await decodeTrack({ piece, seat: "mic", channel: 0 });
            const engine = new MeetingEngine(
                substitute(modes.automatic, { operation: "clock", adapter: "piece-drift" })
            );
            const input = {
                sourceRevision: piece.sha256,
                pieceId: piece.sourceMeetingId,
                presentationId: own.clock.presentationId,
                sampleRate: DECODE_RATE,
                source: "source" as const,
                maxErrorSec: 0.0001,
                markers: [0, 1, 2].map((sec) => ({ sample: sec * DECODE_RATE, transcriptSec: 3 + sec * 1.001 })),
            };
            const drift = await decodeTrack({
                piece,
                seat: "mic",
                channel: 0,
                timing: { engine, measurements: [input] },
            });
            expect(drift.clock.binding).toBe("piece-drift");
            expect(drift.pcm.address.pcmDigest).toBe(own.pcm.address.pcmDigest);
            expect(drift.pcm.address.clockMapId).not.toBe(own.pcm.address.clockMapId);
            expect(drift.clock.secPerSample * DECODE_RATE).toBeCloseTo(1.001, 6);
            const fit = (measurements: (typeof input)[]) =>
                decodeTrack({ piece, seat: "mic", channel: 0, timing: { engine, measurements } });
            await expect(fit([])).rejects.toThrow("clock");
            await expect(fit([input, input])).rejects.toThrow("clock");
            await expect(fit([{ ...input, sourceRevision: "f".repeat(64) }])).rejects.toThrow("clock");
            await expect(
                fit([
                    {
                        ...input,
                        markers: input.markers.map((row, i) => (i === 1 ? { ...row, transcriptSec: 4.2 } : row)),
                    },
                ])
            ).rejects.toThrow("clock");
            await expect(converter.toFloat32AudioTrack(path, { channel: 0, maxSec: 1 })).rejects.toThrow("budget");
            const start = await converter.toFloat32AudioTrack(path, { channel: 0, maxSec: 1, longer: "cut" });
            expect(start).toEqual(left.slice(0, DECODE_RATE));
            await expect(converter.toFloat32AudioWindow(path, { channel: 0, fromSec: 0, toSec: 61 })).rejects.toThrow(
                "60 seconds"
            );
        } finally {
            files.dispose();
        }
    }
);
