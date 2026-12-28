import { afterAll, describe, expect, it, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTimeout } from "@genesiscz/utils/async";
import { ui } from "@genesiscz/utils/cli/ui";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { writePidFile } from "@genesiscz/utils/process/pidfile";
import * as priority from "@genesiscz/utils/process/priority";
import { readFrameFolder } from "@genesiscz/utils/recording-editor/source";
import { RecordingHandle } from "@genesiscz/utils/repl/toolsets/recorder";
import type { RecorderSettings } from "@genesiscz/utils/screen-recorder/control";
import type { OcrRow } from "@genesiscz/utils/screen-recorder/frame-output";
import { readRecordingManifest } from "@genesiscz/utils/screen-recorder/library";
import { callRecorder, RecorderClient } from "@genesiscz/utils/screen-recorder/live";
import type { MicrophoneChange } from "@genesiscz/utils/screen-recorder/microphone";
import { NativeFrameRecorder } from "@genesiscz/utils/screen-recorder/native";
import type { CaptureRequest, CaptureResult } from "@genesiscz/utils/screen-recorder/types";
import { Storage } from "@genesiscz/utils/storage/storage";
import { Command } from "commander";
import { parseRereadSince, registerOcrCommand } from "../commands/ocr";
import { registerRecordCommands } from "../commands/record";
import { CallTimeline } from "./call-timeline";
import { loadMeetingContext } from "./engine/context/observations";
import { appendFrameIndex, ocrBacklog, ocrPendingNote, readFrameIndex } from "./frame-index";
import { liveMeetingLevels } from "./levels";
import {
    ensureOcrWorkers,
    FIRST_FRAME_HINT,
    LiveOcrSettings,
    OCR_FAILURES_BEFORE_RESTART,
    OCR_MAX_ATTEMPTS,
    OCR_OUTAGE_BACKOFF_MS,
    OCR_PID_FILE,
    OCR_SETTINGS_FILE,
    runOcrWorker,
} from "./ocr-worker";
import { runRecorder } from "./recorder";
import { meetingLiveId, readRecorderState } from "./recorder-shared";
import { meetingMovieZeroMs, writeMeetingRecordingManifest } from "./recording-manifest";
import { recordingSummary } from "./screen";
import * as screenBoxes from "./screen-boxes";
import { meetingScreen, readScreenRows } from "./screen-boxes";
import { contextScreenIdentifiers, contextSpellingEvidence } from "./screen-leads";
import { showText } from "./show-text";
import { audioRowZeroMs, readAudioRows } from "./sound";

/**
 * Ends a fixture's recording whatever failed before: asks it to stop, signals it, then waits. A recording left
 * running stays in this process for every later test. Each step has a time limit; answers what failed.
 */
async function endRecording(run: {
    running: Promise<unknown>;
    /** The SIGTERM listeners from before the recording started; its own one is the stop that needs no socket. */
    signalsBefore: NodeJS.SignalsListener[];
    stop?: () => Promise<unknown>;
}): Promise<unknown[]> {
    const failures: unknown[] = [];
    const step = async (name: string, work: () => unknown) => {
        try {
            await withTimeout(Promise.resolve(work()), 10_000, new Error(`${name} did not finish`));
        } catch (error) {
            failures.push(error);
        }
    };

    if (run.stop) {
        await step("the stop call", run.stop);
    }

    await step("the stop signal", () => {
        for (const listener of process.listeners("SIGTERM")) {
            if (!run.signalsBefore.includes(listener)) {
                listener("SIGTERM");
            }
        }
    });
    await step("the recording", () => run.running);
    return failures;
}

/** Three frame pieces on a generated sample clock. Each frame releases the corresponding sound segment. */
async function recordSoundTimeline(interrupted: boolean) {
    const store = new MeetingStore(new Storage(interrupted ? "sound-timeline-restart" : "sound-timeline"));
    const zero = Date.now();
    const iso = (offset: number) => new Date(zero + offset).toISOString();
    const record = await store.create(
        { title: "Sound timeline", start: iso(-3500), createdBy: "record" },
        { command: "test", change: "fixture" }
    );
    const folder = store.folder(record.id);
    if (interrupted) {
        // A closed file survived a recorder crash. No frame or sound was kept during the next 2.5 seconds.
        await store.update(record.id, { command: "test", change: "interrupted run" }, (next) => {
            next.recording = { status: "recording", startedAt: iso(-3500), spans: [{ from: iso(-3500) }] };
        });
        mkdirSync(join(folder, "audio"), { recursive: true });
        const file = "audio/earlier-mic.m4a";
        writeFileSync(join(folder, file), "previous file");
        mkdirSync(join(folder, ".piece"), { recursive: true });
        writeFileSync(
            join(folder, ".piece", "sound-events.jsonl"),
            `${SafeJSON.stringify({
                kind: "device",
                source: "mic",
                atMs: zero - 3400,
                untilMs: zero - 3300,
            })}\n`
        );
        writeFileSync(
            join(folder, "audio.jsonl"),
            `${SafeJSON.stringify({
                file,
                source: "mic",
                at: iso(-3500),
                zeroAt: iso(-3500),
                durationMs: 1000,
                mutedSpans: [],
                lostSpans: [[100, 200]],
            })}\n`
        );
    }

    const liveDir = mkdtempSync(join(tmpdir(), "meeting-timeline-live-"));
    const third = Promise.withResolvers<void>();
    const allSound = Promise.withResolvers<void>();
    const requests: CaptureRequest[] = [];
    let starts = 0;
    let segments = 0;
    class TimelineRecorder extends NativeFrameRecorder {
        override startAudioSession(options: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
            starts++;
            return super.startAudioSession({
                ...options,
                onSegment: (row) => {
                    options.onSegment?.(row);
                    if (++segments === 6) {
                        allSound.resolve();
                    }
                },
            });
        }

        override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
            const piece = requests.push(request);
            const path = join(request.outDir, "keep.png");
            writeFileSync(path, "png");
            writeFileSync(join(folder, ".piece", `frame-${piece}`), "");
            if (piece === 3) {
                third.resolve();
                if (signal && !signal.aborted) {
                    await withTimeout(
                        new Promise<void>((resolve) =>
                            signal.addEventListener("abort", () => resolve(), { once: true })
                        ),
                        10_000,
                        new Error("fixture did not receive stop")
                    );
                }
            }
            return {
                startedAtMs: zero + (piece - 1) * 30_000,
                frames: [{ path, atMs: 0, displayId: 1, changePercent: 10, reason: "first" }],
            };
        }
    }
    const recorder = new TimelineRecorder({
        axTool: async () => [
            process.execPath,
            join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
            `--fixture-meeting-timeline=${zero}`,
        ],
        launch: (argv) => argv,
    });
    const capture = meetingsConfigSchema.parse({
        global: {
            capture: {
                displays: "main",
                ...(interrupted ? { recorders: { native: { audio: { mode: "session" } } } } : {}),
            },
        },
    }).global.capture;
    const signalsBefore = process.listeners("SIGTERM");
    const running = runRecorder({
        store,
        meetingId: record.id,
        capture,
        deps: {
            recorder,
            liveDir,
            startOcr: () => undefined,
            notify: async () => {},
            toJpeg: async (_png, jpg) => {
                await Bun.write(jpg, "jpeg");
            },
        },
    });
    let failures: unknown[] = [];
    try {
        await withTimeout(third.promise, 5000, new Error("missing third frame piece"));
        expect(starts).toBe(1);
        expect(requests.map((request) => request.audio)).toEqual([undefined, undefined, undefined]);
        await withTimeout(allSound.promise, 5000, new Error("missing continuous sound"));
    } finally {
        failures = await endRecording({
            running,
            signalsBefore,
            stop: () => callRecorder({ id: meetingLiveId(record.id), method: "stop", dir: liveDir }),
        });
    }

    if (failures.length > 0) {
        throw failures[0];
    }

    return { folder, zero, rows: readAudioRows(folder), frames: store.read(record.id)?.recording?.frames };
}

test("default meeting sound covers two frame piece restarts without a gap", async () => {
    const { rows, folder, zero, frames } = await recordSoundTimeline(false);
    expect(frames).toBe(3);
    for (const source of ["mic", "system"]) {
        const tracks = rows.filter((row) => row.source === source);
        expect(tracks.map((row) => audioRowZeroMs(row) - zero)).toEqual([0, 30_000, 60_000]);
        let samples = 0;
        for (const row of tracks) {
            const pcm = readFileSync(join(folder, row.file));
            expect(pcm.toString("ascii", 0, 4)).toBe("RIFF");
            expect(pcm.readUInt32LE(24)).toBe(16_000);
            expect(pcm.length - 44).toBe(row.durationMs * 16 * 2);
            expect(row.lostSpans ?? []).toEqual([]);
            // Each second has its own sample marker, including either side of both piece boundaries.
            for (let second = 0; second < 30; second++) {
                const marker = samples / 16_000 + second + 1;
                expect(pcm.readInt16LE(44 + second * 32_000)).toBe(source === "mic" ? marker : -marker);
            }
            samples += (pcm.length - 44) / 2;
        }
        expect(samples).toBe(1_440_000);
        out.result(`${source}: ${samples / 16_000}/90 s, 3 pieces, 0 ms missing`);
    }
}, 15_000);

test("an interrupted recorder writes the uncovered sound span and its reason", async () => {
    const { rows } = await recordSoundTimeline(true);
    expect(rows.find((row) => row.file === "audio/earlier-mic.m4a")).toMatchObject({
        durationMs: 1000,
        lostSpans: [
            [100, 200],
            [1000, 3500],
        ],
        lostSpanReasons: ["microphone input changed", "recorder interrupted"],
    });
    expect(rows.filter((row) => row.source === "system").every((row) => !row.lostSpans?.length)).toBe(true);
}, 15_000);

/** A sound-only recording over the fake tool; `during` gets its handle, the levels it can feed and the notices so far. */
async function soundOnlyRun(
    capture: Record<string, unknown>,
    during: (run: {
        handle: RecordingHandle;
        folder: string;
        levels: (atMs: number, micDb: number, system?: number | null) => void;
        notices: Array<{ title: string; message: string }>;
        argv: string[];
    }) => Promise<void>,
    audio?: Array<"mic" | "system">,
    connect: typeof RecorderClient.connect = (id, options) => RecorderClient.connect(id, options)
) {
    const store = new MeetingStore(new Storage(`sound-only-${crypto.randomUUID()}`));
    const record = await store.create(
        { title: "Sound only", start: new Date().toISOString(), createdBy: "record" },
        { command: "test", change: "fixture" }
    );
    const liveDir = mkdtempSync(join(tmpdir(), "sound-only-live-"));
    const started = Promise.withResolvers<Parameters<NativeFrameRecorder["startAudioSession"]>[0]>();
    const argv: string[] = [];

    class SoundOnly extends NativeFrameRecorder {
        override async startAudioSession(options: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
            const session = await super.startAudioSession(options);
            started.resolve(options);
            return session;
        }
    }

    const notices: Array<{ title: string; message: string }> = [];
    const signalsBefore = process.listeners("SIGTERM");
    const running = runRecorder({
        store,
        meetingId: record.id,
        withoutScreen: "the test records no screen",
        ...(audio ? { audio } : {}),
        capture: meetingsConfigSchema.parse({ global: { capture } }).global.capture,
        deps: {
            recorder: new SoundOnly({
                axTool: async () => [
                    process.execPath,
                    join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
                    "--fixture-microphones",
                ],
                launch: (args) => {
                    argv.push(...args);
                    return args;
                },
            }),
            liveDir,
            notify: async (note) => {
                notices.push(note);
            },
        },
    });
    const folder = store.folder(record.id);
    let handle: RecordingHandle | undefined;
    let failures: unknown[] = [];

    try {
        const options = await withTimeout(started.promise, 15_000, new Error("the sound session did not start"));
        handle = new RecordingHandle(
            await withTimeout(
                connect(meetingLiveId(record.id), { dir: liveDir }),
                10_000,
                new Error("the recording did not answer")
            )
        );
        await during({
            handle,
            folder,
            argv,
            notices,
            levels: (atMs, micDb, system = 0) =>
                options.onLevels?.({
                    atMs,
                    mic: 10 ** (micDb / 20),
                    system,
                    input: "Mac Microphone",
                    output: "Out",
                }),
        });
    } finally {
        const open = handle;
        failures = await endRecording({ running, signalsBefore, ...(open ? { stop: () => open.stop() } : {}) });
        open?.client.close();
    }

    if (failures.length > 0) {
        throw failures[0];
    }

    return { folder, store, record: store.read(record.id)! };
}

test("a recording fixture whose connect fails leaves no recording running", async () => {
    const listening = process.listeners("SIGTERM").length;
    const refused = async () => {
        throw new Error("no socket");
    };
    await expect(soundOnlyRun({}, async () => {}, undefined, refused)).rejects.toThrow("no socket");
    expect(process.listeners("SIGTERM")).toHaveLength(listening);
}, 30_000);

test("a meeting keeps the microphones it used, tells each change live, and says why sound is missing", async () => {
    const changes: MicrophoneChange[] = [];
    const { record } = await soundOnlyRun({}, async ({ handle, folder, argv }) => {
        expect(argv[argv.indexOf("--mic-follow") + 1]).toBe("call");
        expect(argv[argv.indexOf("--call-apps") + 1]?.split(",")).toContain("com.microsoft.teams2");
        handle.on("microphone", (change) => changes.push(change as MicrophoneChange));
        await handle.waitFor(() => true);
        expect(await handle.audio.microphone()).toMatchObject({ name: "Mac Microphone", reason: "default" });

        for (const [index, name] of ["Headphones", undefined, "Mac Microphone"].entries()) {
            writeFileSync(join(folder, ".piece", `microphone-${index + 1}`), "");
            await handle.waitFor(() => changes.length === index + 1, { timeoutMs: 15_000 });
            expect((await handle.audio.microphone())?.name).toBe(name);
        }
    });
    expect(changes.map(({ microphone, cause }) => [microphone?.id ?? null, cause])).toEqual([
        ["pods", undefined],
        [null, "Headphones went away"],
        ["built-in-mic", "Headphones went away"],
    ]);
    expect(record.recording?.microphones).toEqual([
        expect.objectContaining({ id: "built-in-mic", transport: "built-in", reason: "default" }),
        expect.objectContaining({ id: "pods", name: "Headphones", transport: "bluetooth", reason: "call" }),
        expect.objectContaining({ id: "built-in-mic", reason: "gone" }),
    ]);
    expect(record.recording?.warning).toContain("Headphones went away");
    expect(showText(record)).toContain("microphone: Recorded with Mac Microphone (the default input of this Mac).");
}, 60_000);

test("the microphone test chooses as a recording does, so it opens no Bluetooth microphone first and says so", async () => {
    const argv: string[] = [];
    const recorder = new NativeFrameRecorder({
        axTool: async () => [
            process.execPath,
            join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
        ],
        launch: (args) => {
            argv.push(...args);
            return args;
        },
    });
    const warned: string[] = [];
    const result = await liveMeetingLevels({ seconds: 1, recorder, onWarning: (text) => warned.push(text) });
    expect(argv[argv.indexOf("--mic-follow") + 1]).toBe("call");
    expect(argv[argv.indexOf("--call-apps") + 1]?.split(",")).toContain("com.microsoft.teams2");
    expect(warned).toEqual([expect.stringContaining("This tests Built-in Microphone, as a recording does now")]);
    expect(result.warnings).toEqual(warned);
});

test("a microphone that hears the person very quietly is marked, and one notice says so", async () => {
    /** Speech is loud and soft in turn; `minutes` of it, 100 ms a block. */
    const speak = (levels: (atMs: number, db: number) => void, fromMs: number, minutes: number, db: number) => {
        for (let block = 0; block < minutes * 600; block++) {
            levels(fromMs + block * 100, block % 10 < 5 ? db : db - 30);
        }
    };
    const zero = Date.parse("2026-11-03T12:00:00.000Z");
    const minute = 60_000;

    for (const [action, posted, spans] of [
        ["notify", 1, 2],
        ["store", 0, 2],
        ["off", 0, 0],
    ] as const) {
        const seen: Array<{ title: string }> = [];
        const { record } = await soundOnlyRun({ quietMicrophone: action }, async ({ levels, notices }) => {
            speak(levels, zero, 4, -20);
            speak(levels, zero + 4 * minute, 5, -45);
            speak(levels, zero + 9 * minute, 3, -20);
            speak(levels, zero + 12 * minute, 3, -45);
            seen.push(...notices);
        });
        expect(seen.map(({ title }) => title)).toEqual(
            Array(posted).fill("The microphone of this Mac hears you very quietly.")
        );
        expect(record.recording?.quietSpans?.map(({ from, to, dropDb }) => [from, to, dropDb]) ?? []).toEqual(
            [
                ["2026-11-03T12:04:00.000Z", "2026-11-03T12:09:00.000Z", 25],
                ["2026-11-03T12:12:00.000Z", "2026-11-03T12:15:00.000Z", 25],
            ].slice(0, spans)
        );
    }
}, 60_000);

test("a recording of the microphone alone still marks a quiet microphone", async () => {
    const zero = Date.parse("2026-11-03T12:00:00.000Z");
    const { record } = await soundOnlyRun(
        {},
        async ({ levels }) => {
            for (let block = 0; block < 7 * 600; block++) {
                const db = block < 4 * 600 ? -20 : -45;
                levels(zero + block * 100, block % 10 < 5 ? db : db - 30, null);
            }
        },
        ["mic"]
    );
    expect(record.recording?.quietSpans).toHaveLength(1);
}, 60_000);

// Each wait ends on its event; the bound only has to outlast a loaded full-suite run, where 5 s was too short.
const SOUND_STEP_MS = 15_000;

test("native sound mode and each fallback reach live status, the meeting record and recorder-last.json", async () => {
    for (const [mode, fixture, reason] of [
        ["pieces", "--fixture-audio-three", undefined],
        ["session", "--fixture-audio-three", undefined],
        ["session", "--fixture-audio-session-dies-at-start", "could not split system audio at the segment boundary"],
        [
            "session",
            "--fixture-audio-session-dies-later",
            "the system writer stopped accepting samples; the sound session already restarted within the last minute",
        ],
        ["session", "--fixture-audio-session-restart-fails", "could not split system audio at the segment boundary"],
        ["session", "--fixture-no-audio-session", "the native recorder has no audio-record command"],
    ] as const) {
        const customHome = mkdtempSync(join(tmpdir(), "meeting-sound-status-"));
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: customHome }, async () => {
            const store = new MeetingStore();
            const record = await store.create(
                { title: "Sound fixture", start: "2026-11-02T14:00:00.000Z", createdBy: "record" },
                { command: "test", change: "fixture" }
            );
            const secondFrame = Promise.withResolvers<void>();
            const thirdFrame = Promise.withResolvers<void>();
            const restarted = Promise.withResolvers<void>();
            const failsDuringCapture =
                fixture === "--fixture-audio-session-dies-later" || fixture === "--fixture-audio-session-restart-fails";
            const requests: CaptureRequest[] = [];
            class FixtureRecorder extends NativeFrameRecorder {
                sessionStarts = 0;

                override async startAudioSession(options: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
                    this.sessionStarts += 1;
                    const session = await super.startAudioSession(options);
                    if (this.sessionStarts === 2) {
                        restarted.resolve();
                    }
                    return session;
                }

                override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
                    const piece = requests.push(request);
                    const controller = new AbortController();
                    const abort = () => controller.abort();
                    signal?.addEventListener("abort", abort, { once: true });
                    if (signal?.aborted) {
                        abort();
                    }

                    try {
                        return await super.capture(
                            {
                                ...request,
                                hooks: {
                                    ...request.hooks,
                                    onFrame: (frame) => {
                                        request.hooks?.onFrame?.(frame);
                                        if (piece === 2) {
                                            secondFrame.resolve();
                                        }
                                        if (piece === 1 || (piece === 2 && !failsDuringCapture)) {
                                            controller.abort();
                                        } else if (piece >= 3) {
                                            thirdFrame.resolve();
                                        }
                                    },
                                },
                            },
                            controller.signal
                        );
                    } finally {
                        signal?.removeEventListener("abort", abort);
                    }
                }
            }

            const recorder: FixtureRecorder = new FixtureRecorder({
                axTool: async () => [
                    process.execPath,
                    join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
                    fixture,
                ],
                launch: (argv) =>
                    failsDuringCapture && argv.includes("audio-record")
                        ? [...argv, "--fixture-fail-when", join(customHome, `fail-session-${recorder.sessionStarts}`)]
                        : argv,
            });
            const capture = meetingsConfigSchema.parse({
                global: { capture: { displays: "main", recorders: { native: { audio: { mode } } } } },
            }).global.capture;
            const signalsBefore = process.listeners("SIGTERM");
            const running = runRecorder({
                store,
                meetingId: record.id,
                capture,
                deps: {
                    recorder,
                    pieceSec: 1,
                    startOcr: () => undefined,
                    toJpeg: async (_png, jpg) => {
                        await Bun.write(jpg, "jpeg");
                    },
                    notify: async () => {
                        throw new Error("sound fallback must not send a notification");
                    },
                },
            });
            const dim = spyOn(ui, "dim").mockImplementation(() => undefined);
            const result = spyOn(out, "result").mockImplementation(() => undefined);
            let failures: unknown[] = [];
            try {
                if (failsDuringCapture) {
                    await withTimeout(
                        secondFrame.promise,
                        SOUND_STEP_MS,
                        new Error("missing second frame before failure")
                    );
                    writeFileSync(join(customHome, "fail-session-1"), "");
                    if (fixture === "--fixture-audio-session-dies-later") {
                        await withTimeout(restarted.promise, SOUND_STEP_MS, new Error("sound session did not restart"));
                        // An unchanged mute waits for the replacement to become the recording's active session.
                        await callRecorder({
                            id: meetingLiveId(record.id),
                            method: "audio.mute",
                            params: { source: "mic", muted: false },
                        });
                        writeFileSync(join(customHome, "fail-session-2"), "");
                    }
                }
                await withTimeout(thirdFrame.promise, SOUND_STEP_MS, new Error(`missing third piece for ${fixture}`));
                const current = readRecorderState(store);
                const sound = current.state?.sound;
                expect(current.running).toBe(true);
                // A session that dies while it records is started again once (P16d decision 2); one that never
                // starts, or a tool with no session, falls back at once.
                expect(recorder.sessionStarts).toBe(
                    mode === "pieces"
                        ? 0
                        : fixture === "--fixture-audio-session-dies-later" ||
                            fixture === "--fixture-audio-session-restart-fails"
                          ? 2
                          : 1
                );
                expect(sound).toEqual(
                    reason
                        ? { path: "pieces", since: expect.any(String), reason }
                        : mode === "session"
                          ? { path: "session", sources: ["mic", "system"] }
                          : { path: "pieces" }
                );
                const program = () => {
                    const command = new Command();
                    registerRecordCommands(command);
                    return command;
                };
                await program().parseAsync(["record", "status"], { from: "user" });
                const expected =
                    sound?.path === "session"
                        ? "Sound: continuous session (mic, system)"
                        : sound?.since && reason
                          ? `Sound: inside the screen pieces since ${new Date(sound.since).toTimeString().slice(0, 5)}, the continuous session stopped: ${reason}`
                          : "Sound: inside the screen pieces (the setting)";
                expect(dim.mock.calls.flat()).toContain(expected);
                await program().parseAsync(["record", "status", "--json"], { from: "user" });
                expect(SafeJSON.parse(String(result.mock.calls.at(-1)?.[0]))).toMatchObject({ state: { sound } });
                expect(requests.at(-1)?.audio?.sources).toEqual(
                    mode === "session" && !reason ? undefined : ["mic", "system"]
                );
            } finally {
                dim.mockRestore();
                result.mockRestore();
                failures = await endRecording({
                    running,
                    signalsBefore,
                    stop: () => callRecorder({ id: meetingLiveId(record.id), method: "stop" }),
                });
            }

            if (failures.length > 0) {
                throw failures[0];
            }
            const last = SafeJSON.parse(readFileSync(join(store.folder(record.id), "recorder-last.json"), "utf8"));
            const saved = new MeetingStore().read(record.id);
            if (reason) {
                expect(last).toMatchObject({ sound: { path: "pieces", reason, since: expect.any(String) } });
                expect(saved?.recording?.warning).toBe(last.warning);
                // One note per restart and one per fall back (P16d decision 2).
                expect(
                    saved?.recording?.warning?.match(/The continuous sound (stopped|did not start) at/g)
                ).toHaveLength(
                    fixture === "--fixture-audio-session-dies-later" ||
                        fixture === "--fixture-audio-session-restart-fails"
                        ? 2
                        : 1
                );
                expect(saved?.recording?.warning).toContain(reason);
            } else {
                expect(last.warning).toBeUndefined();
                expect(saved?.recording?.warning).toBeUndefined();
            }
        });
    }
}, 120_000);

describe("the continuous sound comes back after the screen pieces took it over", () => {
    /** Records until the continuous sound is back (or `until` says so), and answers the ledger and the journal. */
    async function recordReturn(options: {
        fixture: string;
        preferTap?: boolean;
        during?: (id: string, recorder: { sessionStarts: number }) => Promise<void>;
        returns?: boolean;
    }) {
        const store = new MeetingStore(
            new Storage(`sound-returns-${options.fixture}-${options.during ? "control" : ""}`)
        );
        const meeting = await store.create(
            { title: "Sound returns", start: new Date().toISOString(), createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const folder = store.folder(meeting.id);
        class ReturningRecorder extends NativeFrameRecorder {
            sessionStarts = 0;

            override startAudioSession(request: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
                this.sessionStarts += 1;
                return super.startAudioSession({ ...request, preferTap: options.preferTap });
            }
        }
        const recorder = new ReturningRecorder({
            axTool: async () => [
                process.execPath,
                join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
                options.fixture,
            ],
            launch: (argv) => argv,
        });
        const signalsBefore = process.listeners("SIGTERM");
        const running = runRecorder({
            store,
            meetingId: meeting.id,
            capture: meetingsConfigSchema.parse({ global: { capture: { displays: "main" } } }).global.capture,
            deps: {
                recorder,
                pieceSec: 1,
                // A try that must fail waits its whole proof time, so that one is short.
                soundRetry: {
                    delaysMs: [300],
                    proofMs: options.returns === false ? 1000 : 2500,
                    quietMs: 300,
                    healthyMs: 600_000,
                },
                startOcr: () => undefined,
                toJpeg: async (_png, jpg) => void (await Bun.write(jpg, "jpeg")),
                notify: async () => undefined,
            },
        });
        const id = meetingLiveId(meeting.id);
        const journal = () => {
            const path = join(folder, ".piece", "sound-events.jsonl");
            return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
        };
        const pathIs = async (path: "session" | "pieces", failed?: boolean) => {
            const deadline = Date.now() + SOUND_STEP_MS;
            while (Date.now() < deadline) {
                const sound = readRecorderState(store).state?.sound;
                if (sound?.path === path && (!failed || (sound.path === "pieces" && sound.reason))) {
                    return;
                }
                await Bun.sleep(100);
            }
            throw new Error(`the sound did not reach the ${path}`);
        };
        let changes: Array<Record<string, unknown>> = [];
        let failures: unknown[] = [];
        try {
            await pathIs("pieces", true);
            await options.during?.(id, recorder);
            if (options.returns === false) {
                const deadline = Date.now() + SOUND_STEP_MS;
                while (recorder.sessionStarts < 3 && Date.now() < deadline) {
                    await Bun.sleep(100);
                }
            } else {
                await pathIs("session");
                await Bun.sleep(400);
            }
            changes = journal().map((line) => SafeJSON.parse(line, { strict: true }));
        } finally {
            failures = await endRecording({
                running,
                signalsBefore,
                stop: () => callRecorder({ id, method: "stop" }),
            });
        }
        if (failures.length > 0) {
            throw failures[0];
        }
        const files = readAudioRows(folder).map((row) => {
            const from = audioRowZeroMs(row);
            return { ...row, from, to: from + row.durationMs };
        });
        return { folder, recorder, changes, files, saved: store.read(meeting.id) };
    }

    for (const fixture of ["--fixture-sound-returns", "--fixture-sound-returns-late"]) {
        test(`one owner for each moment of both sources: ${fixture}`, async () => {
            const { folder, recorder, changes, files, saved } = await recordReturn({ fixture });
            const handovers = changes.filter((change) => change.kind === "handover");
            expect(handovers.map((change) => change.source)).toEqual(["mic", "system"]);
            // Each source hands over at its own first sample.
            expect(Number(handovers[1]?.atMs)).toBeLessThan(Number(handovers[0]?.atMs));
            expect(recorder.sessionStarts).toBe(fixture.endsWith("-late") ? 3 : 2);
            for (const source of ["mic", "system"] as const) {
                const own = files.filter((row) => row.source === source).sort((a, b) => a.from - b.from);
                const first = own.find((row) => row.kept === "normal")!;
                const pieces = own.filter((row) => row.kept === undefined && row.durationMs > 0);
                expect(pieces.length).toBeGreaterThan(0);
                expect(handovers.find((change) => change.source === source)?.atMs).toBe(first.from);
                // The last piece ends in the millisecond in which the continuous sound starts: none lost, none doubled.
                expect(pieces.at(-1)!.to).toBe(first.from);
                expect(pieces.at(-1)!.lostSpans ?? []).toEqual([]);
                for (const [index, row] of own.entries()) {
                    expect(own[index + 1]?.from ?? Infinity).toBeGreaterThanOrEqual(row.to);
                }
            }
            // The files of a try that failed are nowhere in the ledger or on disk beside it.
            expect(files.every((row) => existsSync(join(folder, row.file)))).toBe(true);
            expect(files.some((row) => row.kept === "salvaged")).toBe(false);
            expect(saved?.recording?.warning).toContain("The continuous sound records again since");
        }, 60_000);
    }

    test("a tap that gives nothing takes over only while the pieces hear nothing either", async () => {
        const quiet = await recordReturn({ fixture: "--fixture-sound-returns-quiet", preferTap: true });
        const system = quiet.files.filter((row) => row.source === "system");
        expect(quiet.changes.filter((change) => change.kind === "handover")).toMatchObject([
            { source: "mic" },
            { source: "system", quiet: true },
        ]);
        // Nothing played after the handover: that is silence, so no sound is called lost there.
        expect(system.at(-1)?.lostSpans ?? []).toEqual([]);

        const deaf = await recordReturn({ fixture: "--fixture-sound-returns-deaf", preferTap: true, returns: false });
        expect(deaf.recorder.sessionStarts).toBeGreaterThanOrEqual(3);
        expect(deaf.changes.some((change) => change.kind === "handover")).toBe(false);
        expect(deaf.files.length).toBeGreaterThan(0);
        expect(deaf.files.every((row) => row.kept === undefined)).toBe(true);
    }, 90_000);

    test("a mute and a pause end a try, and the next one starts with them", async () => {
        const { changes, files } = await recordReturn({
            fixture: "--fixture-sound-returns",
            during: async (id, recorder) => {
                const deadline = Date.now() + SOUND_STEP_MS;
                while (recorder.sessionStarts < 2 && Date.now() < deadline) {
                    await Bun.sleep(10);
                }
                await callRecorder({ id, method: "audio.mute", params: { source: "mic", muted: true } });
                await callRecorder({ id, method: "pause" });
                await Bun.sleep(300);
                await callRecorder({ id, method: "resume" });
            },
        });
        const mute = changes.find((change) => change.kind === "mute");
        const handover = changes.find((change) => change.kind === "handover");
        expect(Number(handover?.atMs)).toBeGreaterThan(Number(mute?.atMs));
        expect(files.filter((row) => row.kept === "normal").length).toBeGreaterThan(0);
    }, 60_000);
});

const folder = mkdtempSync(join(tmpdir(), "gt-test-meeting-manifest-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const record = {
    id: "2026-03-02_10-00-meeting",
    title: "Weekly sync",
    recording: {
        startedAt: "2026-03-02T09:00:00.000Z",
        stoppedAt: "2026-03-02T09:30:00.000Z",
        displays: [{ id: 2, name: "Side", frames: 2 }],
    },
} as unknown as MeetingRecord;

describe("saved screen evidence", () => {
    it("verified reading drops an OCR row the frame index does not hold", () => {
        const dir = mkdtempSync(join(folder, "unindexed-"));
        writeFileSync(
            join(dir, "ocr.jsonl"),
            `${SafeJSON.stringify({ file: "frames/f1-d1.jpg", at: "2026-03-02T09:00:01.000Z", displayId: 1, text: "Roadmap", blocks: [] })}\n`
        );

        expect(readScreenRows(dir).rows[0]?.text).toBe("Roadmap");
        expect(readScreenRows(dir, true).rows[0]).toMatchObject({ text: "", blocks: [], pending: true });
    });

    it("verified reading keeps a row whose frame the pass has renamed in the index alone", () => {
        const dir = mkdtempSync(join(folder, "half-renamed-"));
        const at = "2026-03-02T09:00:01.000Z";
        const indexed = { file: "frames/f1-d1.webp", at, displayId: 1, focusedDisplayId: 2, changePercent: 100 };
        const read = { file: "frames/f1-d1.jpg", at, displayId: 1, text: "Roadmap", blocks: [] };
        writeFileSync(join(dir, "frames.jsonl"), `${SafeJSON.stringify({ ...indexed, reason: "change" })}\n`);
        writeFileSync(join(dir, "ocr.jsonl"), `${SafeJSON.stringify(read)}\n`);

        const { rows, pending } = readScreenRows(dir, true);
        expect(pending).toBe(0);
        expect(rows).toEqual([{ ...read, focusedDisplayId: 2 }]);
    });

    it("places saved frames on the transcript's zero, not on the stored recording clock", async () => {
        const store = new MeetingStore(new Storage("meetings"));
        const id = "2026-03-02_10-00-context";
        const saved = {
            id,
            context: [],
            items: [],
            participants: [],
            sources: { wisprflow: { meetingId: "planning" } },
            recording: { clock: { source: "wisprflow", startedAt: "2026-03-02T09:00:00.000Z" } },
        } as unknown as MeetingRecord;
        mkdirSync(store.folder(id), { recursive: true });
        writeFileSync(join(store.folder(id), "ocr.jsonl"), "");
        const read = spyOn(screenBoxes, "readScreenRecord").mockImplementation(() => {
            throw new Error("stop after the zero is chosen");
        });

        const timeline = spyOn(CallTimeline, "forRecord").mockResolvedValue({
            zeroMs: 12_000,
        } as unknown as CallTimeline);

        try {
            await loadMeetingContext({
                store,
                record: saved,
                meeting: { sourceMeetingId: "planning", transcript: [], folders: [] } as unknown as Parameters<
                    typeof loadMeetingContext
                >[0]["meeting"],
                config: meetingsConfigSchema.parse({}),
                mode: "stored-ocr",
            });
            expect(read.mock.calls.map(([options]) => options.zeroMs)).toEqual([12_000]);
        } finally {
            timeline.mockRestore();
            read.mockRestore();
        }
    });

    it("corroborates a dotted identifier as one spelling and never by a fragment of it", () => {
        const seen = [{ text: "QueueRetry.v2 failed.", confidence: 0.95, atSec: 4 }] as unknown as Parameters<
            typeof contextSpellingEvidence
        >[0];

        expect(contextSpellingEvidence(seen, "QueueRetry.v2")).toBeDefined();
        expect(contextSpellingEvidence(seen, "QueueRetry")).toBeUndefined();
    });

    it.each([
        ["Open VoiceSampler.ts now", ["VoiceSampler"]],
        ["await queueRetry.enqueueAll()", ["queueRetry", "enqueueAll"]],
    ])("reads the identifiers of a file name and of a member call: %s", (text, names) => {
        const observation = { text, confidence: 0.95, atSec: 4 } as unknown as Parameters<
            typeof contextScreenIdentifiers
        >[0];

        expect(contextScreenIdentifiers(observation)).toEqual(names);

        for (const name of names) {
            expect(contextSpellingEvidence([observation], name)).toBeDefined();
        }
    });
});

describe("a meeting's screen recording as a recorder recording", () => {
    it("gives nothing for a meeting without frames", () => {
        expect(writeMeetingRecordingManifest(folder, record)).toBeUndefined();
    });

    it("lists every frame at its time from ocr.jsonl, in order, for the editor's frame reader", () => {
        mkdirSync(join(folder, "frames"));
        writeFileSync(join(folder, "frames", "10-00-05-000-d2.jpg"), "x");
        writeFileSync(join(folder, "frames", "10-00-01-500-d2.jpg"), "x");
        writeFileSync(
            join(folder, "ocr.jsonl"),
            [
                {
                    file: "frames/10-00-05-000-d2.jpg",
                    at: "2026-03-02T09:00:05.000Z",
                    displayId: 2,
                    changePercent: 12.5,
                    reason: "change",
                    text: "b",
                },
                { file: "frames/10-00-01-500-d2.jpg", at: "2026-03-02T09:00:01.500Z", displayId: 2, text: "a" },
            ]
                .map((row) => SafeJSON.stringify(row))
                .join("\n")
        );

        writeMeetingRecordingManifest(folder, record);
        const manifest = readRecordingManifest(folder);

        expect(manifest?.title).toBe("Weekly sync");
        expect(manifest?.frames.map((frame) => [frame.file, frame.atMs, frame.displayId])).toEqual([
            ["frames/10-00-01-500-d2.jpg", 1500, 2],
            ["frames/10-00-05-000-d2.jpg", 5000, 2],
        ]);
        expect(readFrameFolder(folder).map((frame) => frame.atUs)).toEqual([1_500_000, 5_000_000]);
        // A row the recorder wrote with its change percent keeps it; an older row without one reads 0.
        expect(manifest?.frames.map((frame) => [frame.changePercent, frame.reason])).toEqual([
            [0, "change"],
            [12.5, "change"],
        ]);
    });

    it("puts the record's markers into settings.markers on the frames' axis, also when an earlier run's frame is time 0", () => {
        const markers = [
            { at: "2026-03-02T09:00:03.250Z", label: "intro" },
            { at: "2026-03-02T09:10:00.000Z", label: "second start" },
        ];
        const marked = { ...record, recording: { ...record.recording, markers } } as MeetingRecord;
        // A later start: the movie still begins at the first frame of the first run.
        const restarted = {
            ...marked,
            recording: { ...marked.recording, startedAt: "2026-03-02T09:09:00.000Z" },
        } as MeetingRecord;

        expect(writeMeetingRecordingManifest(folder, marked)?.settings.markers).toEqual([
            { atMs: 3250, label: "intro" },
            { atMs: 600_000, label: "second start" },
        ]);
        expect(meetingMovieZeroMs(folder, "2026-03-02T09:00:00.000Z")).toBe(Date.parse("2026-03-02T09:00:00.000Z"));
        expect(writeMeetingRecordingManifest(folder, restarted)?.settings.markers).toEqual([
            { atMs: 1750, label: "intro" },
            { atMs: 598_500, label: "second start" },
        ]);
        expect(meetingMovieZeroMs(folder, "2026-03-02T09:09:00.000Z")).toBe(Date.parse("2026-03-02T09:00:01.500Z"));
        expect(writeMeetingRecordingManifest(folder, record)?.settings).toEqual({
            source: "meeting",
            meetingId: record.id,
        });
    });
});

describe("a meeting's ocr.jsonl after an interrupted run", () => {
    it("skips a cut-off row and a non-object row, and dates that frame by its file", () => {
        const cut = mkdtempSync(join(tmpdir(), "gt-test-meeting-manifest-cut-"));

        try {
            mkdirSync(join(cut, "frames"));
            writeFileSync(join(cut, "frames", "10-00-01-500-d2.jpg"), "x");
            writeFileSync(join(cut, "frames", "10-00-05-000-d2.jpg"), "x");
            const fileAt = new Date("2026-03-02T09:00:07.000Z");
            utimesSync(join(cut, "frames", "10-00-05-000-d2.jpg"), fileAt, fileAt);
            writeFileSync(
                join(cut, "ocr.jsonl"),
                [
                    SafeJSON.stringify({
                        file: "frames/10-00-01-500-d2.jpg",
                        at: "2026-03-02T09:00:01.500Z",
                        displayId: 2,
                    }),
                    "null",
                    '{"file":"frames/10-00-05-000-d2.jpg","at":"2026-03-02T09:00:0',
                ].join("\n")
            );

            expect(meetingMovieZeroMs(cut, "2026-03-02T09:00:00.000Z")).toBe(Date.parse("2026-03-02T09:00:00.000Z"));
            writeMeetingRecordingManifest(cut, record);
            expect(readRecordingManifest(cut)?.frames.map((frame) => [frame.file, frame.atMs])).toEqual([
                ["frames/10-00-01-500-d2.jpg", 1500],
                ["frames/10-00-05-000-d2.jpg", 7000],
            ]);
        } finally {
            rmSync(cut, { recursive: true, force: true });
        }
    });
});

describe("the frame index and the OCR worker (two phases)", () => {
    const settings: RecorderSettings["ocr"] = {
        enabled: true,
        languages: ["en-US"],
        minChars: 0,
        threshold: 5,
        skipTextless: false,
        region: "frame",
        read: "frame",
        tilePx: 960,
    };
    let stores = 0;

    /** A meeting with `frames` kept on disk and listed in its index; `ocr` rows already written, if any. */
    async function meetingWith(
        frames: Array<{ name: string; at: string; changePercent?: number; reason?: string; focusedDisplayId?: number }>
    ) {
        stores += 1;
        const store = new MeetingStore(new Storage(`meetings-ocr-worker-${process.pid}-${stores}`));
        const created = await store.create(
            { title: "OCR fixture", start: "2026-11-11T14:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const dir = store.folder(created.id);
        mkdirSync(join(dir, "frames"), { recursive: true });
        const add = (frame: (typeof frames)[number]) => {
            writeFileSync(join(dir, "frames", frame.name), "jpeg");
            appendFrameIndex(dir, {
                file: `frames/${frame.name}`,
                at: new Date(frame.at),
                displayId: 1,
                focusedDisplayId: frame.focusedDisplayId,
                changePercent: frame.changePercent ?? 40,
                reason: frame.reason ?? "change",
                motionBoxes: [],
            });
        };

        for (const frame of frames) {
            add(frame);
        }

        return { store, id: created.id, dir, add };
    }

    /** A recognizer that throws `failures(path, call)` times for a frame, then reads its name back as the text. */
    function fakeEngine(fails: (file: string, attempt: number) => boolean) {
        const attempts = new Map<string, number>();
        const engine = {
            reads: [] as string[],
            restarts: 0,
            recognize: async (image: string) => {
                const name = image.split("/").at(-1) ?? image;
                const attempt = (attempts.get(name) ?? 0) + 1;
                attempts.set(name, attempt);
                engine.reads.push(name);

                if (fails(name, attempt)) {
                    throw new Error("TextRecognition.CRImageReaderError error 1");
                }

                return { text: `text of ${name}`, blocks: [] };
            },
            restart: () => {
                engine.restarts += 1;
            },
        };
        return engine;
    }

    it("reads along with a recording at a lower priority, and at the normal one when asked by hand", async () => {
        const record = await new MeetingStore().create(
            { title: "OCR priority", start: "2026-11-11T14:00:00.000Z", createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const yields = spyOn(priority, "yieldAtLeast").mockImplementation(() => undefined);
        const result = spyOn(out, "result").mockImplementation(() => undefined);

        try {
            for (const flags of [[], ["--follow"]]) {
                const program = new Command();
                registerOcrCommand(program);
                await program.parseAsync(["ocr", record.id, "--json", ...flags], { from: "user" });
                expect(yields.mock.calls).toEqual(flags.length > 0 ? [[10]] : []);
            }

            expect(result).toHaveBeenCalledTimes(2);
        } finally {
            yields.mockRestore();
            result.mockRestore();
        }
    });

    function rows(dir: string): OcrRow[] {
        return readFileSync(join(dir, "ocr.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => SafeJSON.parse(line, { strict: true }));
    }

    it("derives the index of a meeting from before frames.jsonl from ocr.jsonl, and prefers the index line", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-test-frame-index-"));

        try {
            writeFileSync(
                join(dir, "ocr.jsonl"),
                `${[
                    { file: "frames/b-d2.jpg", at: "2026-03-02T09:00:05.000Z", text: "old" },
                    { file: "frames/a-d1.jpg", at: "2026-03-02T09:00:01.000Z", displayId: 1, changePercent: 3 },
                ]
                    .map((row) => SafeJSON.stringify(row))
                    .join("\n")}\n`
            );
            expect(readFrameIndex(dir).map((row) => [row.file, row.displayId, row.changePercent])).toEqual([
                ["frames/a-d1.jpg", 1, 3],
                ["frames/b-d2.jpg", 2, 0],
            ]);

            appendFrameIndex(dir, {
                file: "frames/c-d1.jpg",
                at: new Date("2026-03-02T09:00:03.000Z"),
                displayId: 1,
                changePercent: 9,
                reason: "change",
                motionBoxes: [[1, 2, 3, 4]],
            });
            expect(readFrameIndex(dir).map((row) => row.file)).toEqual([
                "frames/a-d1.jpg",
                "frames/c-d1.jpg",
                "frames/b-d2.jpg",
            ]);
            expect(ocrBacklog(dir).map((row) => row.file)).toEqual(["frames/c-d1.jpg"]);

            // A row cut after its file name (a crash, a full disk) is no OCR of that frame, and neither is the
            // cut row the next append ran onto.
            const ocr = join(dir, "ocr.jsonl");
            const before = readFileSync(ocr, "utf8");
            writeFileSync(ocr, `${before}{"file":"frames/c-d1.jpg","results":[{"te`);
            expect(ocrBacklog(dir).map((row) => row.file)).toEqual(["frames/c-d1.jpg"]);

            // A cut that happens to end on a closing brace is no row either: its objects are not all closed.
            writeFileSync(ocr, `${before}{"file":"frames/c-d1.jpg","blocks":[{"text":"x","bounds":{"x":1}\n`);
            expect(ocrBacklog(dir).map((row) => row.file)).toEqual(["frames/c-d1.jpg"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("dates a frame that has no OCR row yet by its index line in the manifest", async () => {
        const meeting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:02.000Z" }]);
        const zero = Date.parse("2026-11-11T14:00:00.000Z");
        writeMeetingRecordingManifest(meeting.dir, {
            ...record,
            recording: { startedAt: "2026-11-11T14:00:00.000Z" },
        } as unknown as MeetingRecord);

        expect(existsSync(join(meeting.dir, "ocr.jsonl"))).toBe(false);
        expect(readRecordingManifest(meeting.dir)?.frames.map((frame) => [frame.file, frame.atMs])).toEqual([
            ["frames/f1-d1.jpg", Date.parse("2026-11-11T14:00:02.000Z") - zero],
        ]);
    });

    it("keeps display focus when OCR finishes and when the recorder manifest is reopened", async () => {
        const meeting = await meetingWith([{ name: "focused.jpg", at: "2026-11-11T14:00:01Z", focusedDisplayId: 2 }]);
        await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine: fakeEngine(() => false) });
        expect(readScreenRows(meeting.dir).rows[0]?.focusedDisplayId).toBe(2);
        writeMeetingRecordingManifest(meeting.dir, meeting.store.read(meeting.id)!);
        expect(readRecordingManifest(meeting.dir)?.frames[0]?.focusedDisplayId).toBe(2);
    });

    it("retries a read that throws, starts a fresh helper, writes a failed row when the next frame reads, retries it once reads work, and --retry-failed reads it again in place", async () => {
        const meeting = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
            { name: "f3-d1.jpg", at: "2026-11-11T14:00:03.000Z" },
        ]);
        // f1 fails twice (no restart), f2 fails on the old and on the fresh helper.
        const stuck = fakeEngine((name, attempt) => (name === "f1-d1.jpg" && attempt <= 2) || name === "f2-d1.jpg");
        const first = await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine: stuck });

        // f2's first round, then its automatic second round after f3 read: a frame that read is the control.
        expect(first).toMatchObject({ status: "done", read: 3, reread: 1, failed: 2, restarts: 2, outages: 0 });
        expect(stuck.reads.filter((name) => name === "f2-d1.jpg")).toHaveLength(4 * OCR_FAILURES_BEFORE_RESTART);
        expect(rows(meeting.dir).map((row) => [row.file, row.text, row.failed, row.attempts])).toEqual([
            ["frames/f1-d1.jpg", "text of f1-d1.jpg", undefined, undefined],
            ["frames/f2-d1.jpg", "", "TextRecognition.CRImageReaderError error 1", 2],
            ["frames/f3-d1.jpg", "text of f3-d1.jpg", undefined, undefined],
        ]);
        expect(existsSync(join(meeting.dir, OCR_PID_FILE))).toBe(false);

        const working = fakeEngine(() => false);
        const retried = await runOcrWorker({
            store: meeting.store,
            meetingId: meeting.id,
            settings,
            engine: working,
            retryFailed: true,
        });

        expect(retried).toMatchObject({ read: 0, reread: 1, failed: 0 });
        expect(working.reads).toEqual(["f2-d1.jpg"]);
        expect(rows(meeting.dir).map((row) => [row.file, row.text, row.failed])).toEqual([
            ["frames/f1-d1.jpg", "text of f1-d1.jpg", undefined],
            ["frames/f2-d1.jpg", "text of f2-d1.jpg", undefined],
            ["frames/f3-d1.jpg", "text of f3-d1.jpg", undefined],
        ]);
    });

    it("completed OCR outage waits release their abort listeners", async () => {
        const meeting = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
        ]);
        const controller = new AbortController();
        const add = spyOn(controller.signal, "addEventListener");
        const remove = spyOn(controller.signal, "removeEventListener");
        let down = true;
        let waits = 0;
        const engine = fakeEngine((name, attempt) => !(name === "f1-d1.jpg" && attempt === 1) && down);
        const realTimeout = globalThis.setTimeout;
        const fastTimeout = Object.assign((...timerArgs: Parameters<typeof setTimeout>) => {
            const [callback, delay, ...args] = timerArgs;
            if (OCR_OUTAGE_BACKOFF_MS.some((ms) => ms === delay)) {
                waits += 1;
                return realTimeout(() => {
                    down = waits < 2;
                    callback(...args);
                }, 0);
            }
            return realTimeout(callback, delay, ...args);
        }, realTimeout);
        const timers = spyOn(globalThis, "setTimeout").mockImplementation(fastTimeout);
        try {
            const result = await runOcrWorker({
                store: meeting.store,
                meetingId: meeting.id,
                settings,
                engine,
                follow: true,
                pollMs: 100,
                recording: () => false,
                signal: controller.signal,
                failureNotices: "off",
            });
            expect(result).toMatchObject({ read: 2, failed: 0, outages: 1 });
            expect(waits).toBe(2);
            const added = add.mock.calls.filter(([name]) => name === "abort").map(([, listener]) => listener);
            const removed = remove.mock.calls.filter(([name]) => name === "abort").map(([, listener]) => listener);
            expect(added.length).toBeGreaterThanOrEqual(2);
            expect(new Set(removed)).toEqual(new Set(added));
        } finally {
            timers.mockRestore();
            add.mockRestore();
            remove.mockRestore();
        }
    });

    for (const failureNotices of ["failing-and-recovered", "failing", "off"] as const) {
        it(`waits out an OCR outage on the same frame with notices ${failureNotices} and writes no failed row`, async () => {
            const meeting = await meetingWith([
                { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
                { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
                { name: "f3-d1.jpg", at: "2026-11-11T14:00:03.000Z" },
            ]);
            let down = true;
            // f1 reads once; then every read fails, also of f1 (the control), until the second wait ends.
            const engine = fakeEngine((name, attempt) => !(name === "f1-d1.jpg" && attempt === 1) && down);
            const sleeps: number[] = [];
            const notices: string[] = [];
            const result = await runOcrWorker({
                store: meeting.store,
                meetingId: meeting.id,
                settings,
                engine,
                follow: true,
                pollMs: 100,
                recording: () => false,
                failureNotices,
                notify: (note) => {
                    notices.push(note.message);
                },
                sleep: async (ms) => {
                    sleeps.push(ms);
                    down = sleeps.length < 2;
                },
            });

            expect(sleeps).toEqual([OCR_OUTAGE_BACKOFF_MS[0], OCR_OUTAGE_BACKOFF_MS[1]]);
            expect(result).toMatchObject({ read: 3, failed: 0, outages: 1 });
            expect(rows(meeting.dir).map((row) => [row.text, row.failed])).toEqual([
                ["text of f1-d1.jpg", undefined],
                ["text of f2-d1.jpg", undefined],
                ["text of f3-d1.jpg", undefined],
            ]);
            expect(notices).toEqual(
                {
                    "failing-and-recovered": [
                        "Text reading (OCR) fails on this Mac; frames are kept and are read when it works again.",
                        "Text reading works again.",
                    ],
                    failing: [
                        "Text reading (OCR) fails on this Mac; frames are kept and are read when it works again.",
                    ],
                    off: [],
                }[failureNotices]
            );
        });
    }

    it("gives a bad frame at most 3 rounds of reads, each after reads worked again, and a frame that reads on a later round gets its text", async () => {
        const meeting = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
            { name: "f3-d1.jpg", at: "2026-11-11T14:00:03.000Z" },
        ]);
        const round = 2 * OCR_FAILURES_BEFORE_RESTART;
        // f2 never reads; f3 fails as f2's probe and in its own first round, then reads.
        const engine = fakeEngine(
            (name, attempt) => name === "f2-d1.jpg" || (name === "f3-d1.jpg" && attempt <= round + 1)
        );
        const run = () =>
            runOcrWorker({
                store: meeting.store,
                meetingId: meeting.id,
                settings,
                engine,
                sleep: async () => {
                    throw new Error("no outage here: f1 reads as the control");
                },
            });
        const rowOf = (file: string) => rows(meeting.dir).find((row) => row.file === file);

        await run();
        expect(rowOf("frames/f2-d1.jpg")).toMatchObject({ failed: expect.any(String), attempts: 2 });
        expect(rowOf("frames/f3-d1.jpg")).toMatchObject({ text: "text of f3-d1.jpg" });
        expect(rowOf("frames/f3-d1.jpg")?.failed).toBeUndefined();

        meeting.add({ name: "f4-d1.jpg", at: "2026-11-11T14:00:04.000Z" });
        await run();
        expect(rowOf("frames/f2-d1.jpg")).toMatchObject({ attempts: OCR_MAX_ATTEMPTS });

        meeting.add({ name: "f5-d1.jpg", at: "2026-11-11T14:00:05.000Z" });
        const before = engine.reads.filter((name) => name === "f2-d1.jpg").length;
        await run();
        expect(engine.reads.filter((name) => name === "f2-d1.jpg")).toHaveLength(before);
        expect(rows(meeting.dir).map((row) => row.file)).toEqual([
            "frames/f1-d1.jpg",
            "frames/f2-d1.jpg",
            "frames/f3-d1.jpg",
            "frames/f4-d1.jpg",
            "frames/f5-d1.jpg",
        ]);
    });

    it("goes on where ocr.jsonl ends, with the last row as the display's previous read", async () => {
        const meeting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine: fakeEngine(() => false) });
        // Below the OCR threshold: the frame keeps the previous text, which only the written row can give.
        meeting.add({ name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z", changePercent: 1 });
        meeting.add({ name: "f3-d1.jpg", at: "2026-11-11T14:00:03.000Z" });
        const engine = fakeEngine(() => false);
        const resumed = await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine });

        expect(resumed.read).toBe(2);
        expect(engine.reads).toEqual(["f3-d1.jpg"]);
        expect(rows(meeting.dir).map((row) => [row.file, row.text, row.skipped])).toEqual([
            ["frames/f1-d1.jpg", "text of f1-d1.jpg", undefined],
            ["frames/f2-d1.jpg", "text of f1-d1.jpg", "below-threshold"],
            ["frames/f3-d1.jpg", "text of f3-d1.jpg", undefined],
        ]);
    });

    it("ends a row torn by a crash before it appends: the next row starts on a line of its own and reads", async () => {
        const meeting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine: fakeEngine(() => false) });
        const ocr = join(meeting.dir, "ocr.jsonl");
        // A crash in the middle of f2's append: its row has no end and no line end.
        writeFileSync(ocr, `${readFileSync(ocr, "utf8")}{"file":"frames/f2-d1.jpg","at":"2026-11-11T14:0`);
        meeting.add({ name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" });
        const resumed = await runOcrWorker({
            store: meeting.store,
            meetingId: meeting.id,
            settings,
            engine: fakeEngine(() => false),
        });

        expect(resumed.read).toBe(1);
        expect(readScreenRows(meeting.dir).rows.map((row) => [row.file, row.text])).toEqual([
            ["frames/f1-d1.jpg", "text of f1-d1.jpg"],
            ["frames/f2-d1.jpg", "text of f2-d1.jpg"],
        ]);
    });

    it("gives a lone frame that never reads, with no other frame to check Vision on, a failed row after its rounds", async () => {
        const meeting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        const sleeps: number[] = [];
        const result = await runOcrWorker({
            store: meeting.store,
            meetingId: meeting.id,
            settings,
            engine: fakeEngine(() => true),
            failureNotices: "off",
            sleep: async (ms) => {
                sleeps.push(ms);

                if (sleeps.length > 10) {
                    throw new Error("the worker waits on a lone unreadable frame without end");
                }
            },
        });

        expect(sleeps).toEqual(OCR_OUTAGE_BACKOFF_MS.slice(0, OCR_MAX_ATTEMPTS));
        expect(result).toMatchObject({ read: 1, failed: 1 });
        expect(rows(meeting.dir).map((row) => [row.file, row.failed !== undefined])).toEqual([
            ["frames/f1-d1.jpg", true],
        ]);
    });

    it("--reread-empty-since reads the empty rows from that time again and leaves the earlier ones", async () => {
        const meeting = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
            { name: "f3-d1.jpg", at: "2026-11-11T14:00:03.000Z" },
        ]);
        writeFileSync(
            join(meeting.dir, "ocr.jsonl"),
            `${["f1-d1.jpg", "f2-d1.jpg", "f3-d1.jpg"]
                .map((name, i) =>
                    SafeJSON.stringify({
                        file: `frames/${name}`,
                        at: `2026-11-11T14:00:0${i + 1}.000Z`,
                        displayId: 1,
                        changePercent: 40,
                        reason: "change",
                        text: "",
                        blocks: [],
                    })
                )
                .join("\n")}\n`
        );
        const engine = fakeEngine(() => false);
        const result = await runOcrWorker({
            store: meeting.store,
            meetingId: meeting.id,
            settings,
            engine,
            rereadEmptySince: new Date("2026-11-11T14:00:02.000Z"),
        });

        expect(result).toMatchObject({ read: 0, reread: 2 });
        expect(rows(meeting.dir).map((row) => row.text)).toEqual(["", "text of f2-d1.jpg", "text of f3-d1.jpg"]);
    });

    it("--retry-failed with --reread-empty-since on WebP frames keeps every row read from the original JPEG", async () => {
        // After the frame pass the JPEGs are gone and the rows name the WebPs, but their text was read from the JPEGs.
        const jpegRead = (text: string): Partial<OcrRow> => ({
            text,
            blocks: [{ text, confidence: 0.98, bounds: { x: 10, y: 20, width: 300, height: 24 } }],
        });
        const frames: Array<[string, Partial<OcrRow>]> = [
            ["f1-d1.webp", jpegRead("Quarterly roadmap, read from the JPEG")],
            ["f2-d1.webp", { failed: "TextRecognition.CRImageReaderError error 1", attempts: OCR_MAX_ATTEMPTS }],
            ["f3-d1.webp", {}],
            ["f4-d1.webp", jpegRead("Action items, read from the JPEG")],
        ];
        const meeting = await meetingWith(frames.map(([name], i) => ({ name, at: `2026-11-11T14:00:0${i + 1}.000Z` })));
        const before = frames.map(([name, read], i) =>
            SafeJSON.stringify({
                file: `frames/${name}`,
                at: `2026-11-11T14:00:0${i + 1}.000Z`,
                displayId: 1,
                changePercent: 40,
                reason: "change",
                text: "",
                blocks: [],
                ...read,
            })
        );
        writeFileSync(join(meeting.dir, "ocr.jsonl"), `${before.join("\n")}\n`);
        const engine = fakeEngine(() => false);
        const result = await runOcrWorker({
            store: meeting.store,
            meetingId: meeting.id,
            settings,
            engine,
            retryFailed: true,
            rereadEmptySince: new Date(0),
        });
        const after = readFileSync(join(meeting.dir, "ocr.jsonl"), "utf8").trim().split("\n");

        expect([after[0], after[3]]).toEqual([before[0], before[3]]);
        expect(after[1]).not.toBe(before[1]);
        expect(after[2]).not.toBe(before[2]);
        expect(engine.reads).toEqual(["f2-d1.webp", "f3-d1.webp"]);
        expect(result).toMatchObject({ read: 0, reread: 2, failed: 0 });
        expect(rows(meeting.dir).map((row) => [row.file, row.text, row.failed])).toEqual([
            ["frames/f1-d1.webp", "Quarterly roadmap, read from the JPEG", undefined],
            ["frames/f2-d1.webp", "text of f2-d1.webp", undefined],
            ["frames/f3-d1.webp", "text of f3-d1.webp", undefined],
            ["frames/f4-d1.webp", "Action items, read from the JPEG", undefined],
        ]);
    });

    it("leaves a meeting a live worker holds alone", async () => {
        const meeting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        writePidFile(join(meeting.dir, OCR_PID_FILE));

        try {
            const engine = fakeEngine(() => false);
            const result = await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine });

            expect(result).toMatchObject({ status: "busy", holder: process.pid, read: 0 });
            expect(engine.reads).toEqual([]);
        } finally {
            rmSync(join(meeting.dir, OCR_PID_FILE), { force: true });
        }
    });

    it("--follow reads frames as the recorder lists them and ends once the recorder stopped and the backlog is read", async () => {
        const meeting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        let checks = 0;
        const result = await runOcrWorker({
            store: meeting.store,
            meetingId: meeting.id,
            settings,
            engine: fakeEngine(() => false),
            follow: true,
            pollMs: 100,
            recording: () => {
                checks += 1;

                if (checks === 2) {
                    // The recorder keeps a last frame and stops before the worker looks again.
                    meeting.add({ name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" });
                    return false;
                }

                return checks < 2;
            },
        });

        expect(result.read).toBe(2);
        expect(rows(meeting.dir).map((row) => row.file)).toEqual(["frames/f1-d1.jpg", "frames/f2-d1.jpg"]);
    });

    it("a written row counts as done by its file, with numeric-string bounds or blocks that do not parse; no second row", async () => {
        const meeting = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
            { name: "f3-d1.jpg", at: "2026-11-11T14:00:03.000Z", changePercent: 1 },
        ]);
        // As the recorder and DarwinKit wrote them: bounds and confidence as numeric strings.
        const stringBounds = SafeJSON.stringify({
            file: "frames/f1-d1.jpg",
            at: "2026-11-11T14:00:01.000Z",
            displayId: 1,
            changePercent: 40,
            reason: "change",
            text: "old text",
            blocks: [
                {
                    text: "old text",
                    confidence: "0.5",
                    bounds: { height: "0.0097", x: "0.1099", y: "0.2", width: "0.3" },
                },
            ],
        });
        const oddBlocks = SafeJSON.stringify({
            file: "frames/f2-d1.jpg",
            at: "2026-11-11T14:00:02.000Z",
            displayId: 1,
            text: "",
            blocks: [{ text: "x", bounds: "nope" }],
        });
        writeFileSync(join(meeting.dir, "ocr.jsonl"), `${stringBounds}\n${oddBlocks}\n`);
        const engine = fakeEngine(() => false);
        const result = await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine });
        const lines = readFileSync(join(meeting.dir, "ocr.jsonl"), "utf8").trim().split("\n");

        expect(result.read).toBe(1);
        expect(engine.reads).toEqual([]);
        expect(lines.slice(0, 2)).toEqual([stringBounds, oddBlocks]);
        // The string-bounds row is the display's previous read: the frame below the threshold keeps its text.
        expect(rows(meeting.dir)[2]).toMatchObject({
            file: "frames/f3-d1.jpg",
            text: "old text",
            skipped: "below-threshold",
        });

        const again = await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine });
        expect(again.read).toBe(0);
        expect(readFileSync(join(meeting.dir, "ocr.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    });

    it("reads the recording's live OCR settings before each frame, without a restart", async () => {
        const meeting = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
        ]);
        const live = new LiveOcrSettings(join(meeting.dir, OCR_SETTINGS_FILE));
        live.write(settings);
        const engine = fakeEngine(() => false);
        const recognize = engine.recognize;
        engine.recognize = async (image: string) => {
            const read = await recognize(image);
            // `record set --ocr-min-chars 100` while the first frame is read: the second frame keeps no text.
            live.write({ ...settings, minChars: 100 });
            return read;
        };
        await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine });

        expect(rows(meeting.dir).map((row) => row.text)).toEqual(["text of f1-d1.jpg", ""]);
    });

    it("a first frame with almost no text says why in recording.ocrWarning, which show lists", async () => {
        const meeting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        const engine = fakeEngine(() => false);
        engine.recognize = async () => ({ text: "desktop", blocks: [] });
        await runOcrWorker({ store: meeting.store, meetingId: meeting.id, settings, engine });
        const saved = meeting.store.read(meeting.id);

        expect(saved?.recording?.ocrWarning).toBe(FIRST_FRAME_HINT);
        expect(recordingSummary(saved!)).toContain(`OCR warning: ${FIRST_FRAME_HINT}`);
    });

    it("screen readers list a frame without OCR yet as pending, and count it", async () => {
        const meeting = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
        ]);
        const before = readScreenRows(meeting.dir);

        expect(before.pending).toBe(2);
        expect(ocrPendingNote(before.pending)).toBe("OCR pending (2 frames waiting)");
        expect(ocrPendingNote(1)).toBe("OCR pending (1 frame waiting)");

        writeFileSync(
            join(meeting.dir, "ocr.jsonl"),
            `${SafeJSON.stringify({ file: "frames/f1-d1.jpg", at: "2026-11-11T14:00:01.000Z", displayId: 1, text: "Roadmap", blocks: [] })}\n`
        );
        const after = readScreenRows(meeting.dir);

        expect(after.pending).toBe(1);
        expect(after.rows.map((row) => [row.file, row.text, row.pending])).toEqual([
            ["frames/f1-d1.jpg", "Roadmap", undefined],
            ["frames/f2-d1.jpg", "", true],
        ]);

        const record = meeting.store.read(meeting.id)!;
        const screen = await meetingScreen({ store: meeting.store, record, match: "roadmap" });
        expect(screen.pending).toBe(1);
        expect(screen.frames.map((frame) => frame.file)).toEqual(["frames/f1-d1.jpg"]);
    });

    it("--reread-empty-since takes a local time of the meeting's day or a full date", () => {
        const start = "2026-11-11T14:00:00.000Z";
        const local = parseRereadSince("15:56", { start });

        expect([local?.getDate(), local?.getHours(), local?.getMinutes()]).toEqual([new Date(start).getDate(), 15, 56]);
        expect(parseRereadSince("2026-11-11T14:56:00.000Z", { start })?.toISOString()).toBe("2026-11-11T14:56:00.000Z");
        expect(parseRereadSince("soon", { start })).toBeUndefined();
        for (const raw of ["24:00", "25:10", "15:75", "15:56:99", "23:59:60"]) {
            expect(parseRereadSince(raw, { start })).toBeUndefined();
        }
        const lastSecond = parseRereadSince("23:59:59", { start });
        expect([lastSecond?.getHours(), lastSecond?.getMinutes(), lastSecond?.getSeconds()]).toEqual([23, 59, 59]);
    });

    it("a local OCR reread time before the meeting start refers to the next calendar day", () => {
        const start = new Date(2026, 10, 11, 23, 30);
        const expected = new Date(2026, 10, 12, 0, 20);
        expect(parseRereadSince("00:20", { start: start.toISOString() })?.getTime()).toBe(expected.getTime());
        expect(parseRereadSince("23:45", { start: start.toISOString() })?.getTime()).toBe(
            new Date(2026, 10, 11, 23, 45).getTime()
        );
        const absolute = new Date(2026, 10, 11, 0, 20).toISOString();
        expect(parseRereadSince(absolute, { start: start.toISOString() })?.toISOString()).toBe(absolute);
    });

    it("ensureOcrWorkers starts a worker only for a recent meeting with frames that have no OCR row", async () => {
        const waiting = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        const read = await meetingWith([{ name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" }]);
        await runOcrWorker({ store: read.store, meetingId: read.id, settings, engine: fakeEngine(() => false) });
        const now = new Date("2026-11-11T15:00:00.000Z");
        const startedWaiting: string[] = [];
        const startedRead: string[] = [];

        await ensureOcrWorkers(waiting.store, { now, start: (id) => startedWaiting.push(id) });
        await ensureOcrWorkers(read.store, { now, start: (id) => startedRead.push(id) });
        await ensureOcrWorkers(waiting.store, {
            now: new Date("2026-11-20T15:00:00.000Z"),
            start: (id) => startedWaiting.push(`late ${id}`),
        });

        expect(startedWaiting).toEqual([waiting.id]);
        expect(startedRead).toEqual([]);
    });

    it("an ended meeting's failed rows start a worker at most every 10 minutes, and a run with no new frame retries them once reads work", async () => {
        const ended = await meetingWith([
            { name: "f1-d1.jpg", at: "2026-11-11T14:00:01.000Z" },
            { name: "f2-d1.jpg", at: "2026-11-11T14:00:02.000Z" },
        ]);
        // f2 is bad in the first run (f1 reads, so the outage check calls it bad), then reads on its retry.
        await runOcrWorker({
            store: ended.store,
            meetingId: ended.id,
            settings,
            engine: fakeEngine((file) => file === "f2-d1.jpg"),
            sleep: async () => {},
            notify: () => {},
        });
        const failedRows = () =>
            readFileSync(join(ended.store.folder(ended.id), "ocr.jsonl"), "utf8")
                .trim()
                .split("\n")
                .filter((line) => line.includes('"failed"')).length;
        const before = failedRows();
        const started: string[] = [];
        const at = (min: number) => new Date(Date.parse("2026-11-11T15:00:00.000Z") + min * 60_000);

        await ensureOcrWorkers(ended.store, { now: at(0), start: (id) => started.push(id) });
        await ensureOcrWorkers(ended.store, { now: at(5), start: (id) => started.push(id) });
        await ensureOcrWorkers(ended.store, { now: at(11), start: (id) => started.push(id) });

        expect(before).toBeGreaterThan(0);
        expect(started).toEqual([ended.id, ended.id]);

        const retry = fakeEngine(() => false);
        await runOcrWorker({
            store: ended.store,
            meetingId: ended.id,
            settings,
            engine: retry,
            sleep: async () => {},
            notify: () => {},
        });

        expect(failedRows()).toBe(0);
        expect(retry.reads).toContain("f2-d1.jpg");
    });
});

describe("a meeting's recording while the frame pass settles", () => {
    it("lists a capture once when the index names its WebP and the original is still there", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-test-meeting-settling-"));
        mkdirSync(join(dir, "frames"));
        writeFileSync(join(dir, "frames", "10-00-01-500-d2.jpg"), "x");
        writeFileSync(join(dir, "frames", "10-00-01-500-d2.webp"), "x");
        writeFileSync(
            join(dir, "frames.jsonl"),
            `${SafeJSON.stringify({ file: "frames/10-00-01-500-d2.webp", at: "2026-03-02T09:00:01.500Z", displayId: 2, changePercent: 100, reason: "first" })}\n`
        );

        try {
            const manifest = writeMeetingRecordingManifest(dir, record);
            expect(manifest?.frames.map((frame) => frame.file)).toEqual(["frames/10-00-01-500-d2.webp"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
