import { describe, expect, jest, spyOn, test } from "bun:test";
import {
    chmodSync,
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
import { join, relative } from "node:path";
import { withTimeout } from "@genesiscz/utils/async";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { waitForPath } from "@genesiscz/utils/fs/watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { pixelBox } from "@genesiscz/utils/macos/ocr-boxes";
import * as bounded from "@genesiscz/utils/process/bounded-command";
import { readProcessCommand } from "@genesiscz/utils/process-identity";
import * as rm from "@genesiscz/utils/rm";
import { z } from "zod";
import { audioSegmentSchema } from "./audio-session";
import {
    type AxCommandResult,
    type AxCommandRunner,
    neverCapturePlan,
    parseCaptureBlockers,
    quitCaptureBlockers,
    relaunchApps,
} from "./capture-blockers";
import {
    type AudioSource,
    type DisplayEntry,
    OCR_READ_DEFAULTS,
    RECORDER_DISPATCH,
    RecorderControl,
    type RecorderMethod,
    type RecorderState,
    type RecorderStatus,
    type StopAnswer,
} from "./control";
import { DisplayBook } from "./display-book";
import { ChosenDisplays, type DisplayHost, PolicyDisplays } from "./display-choice";
import { outputScaleFor, parseDisplayList } from "./displays";
import { FrameOutput, type OcrRow, ocrSinkFor, SidecarOcrSink, sipsJpegWithin } from "./frame-output";
import { readRecordingManifest, renameRecording } from "./library";
import {
    callTimeoutFor,
    isLiveEntryAlive,
    joinWarnings,
    type LiveNotification,
    LiveRecordingServer,
    listLiveRecordings,
    liveEntrySchema,
    liveSocketPath,
    RecorderClient,
    RPC_ERRORS,
    RpcError,
    readLiveRecording,
} from "./live";
import {
    audioArgv,
    captureErrorKind,
    flagsInHelp,
    followFocusSystem,
    NativeFrameRecorder,
    NativeLiveCapture,
    type NativeOptionalFlag,
    nativeArgv,
    parseNativeTrack,
} from "./native";
import { blockInFrame, changedAreas, mergeAreaRead, planRead } from "./ocr-region";
import { PeekabooFrameRecorder, peekabooCaptureError } from "./peekaboo";
import * as processes from "./process";
import { type ScreenRect, type UnrecordableReason, unrecordableReason, type WindowFacts } from "./recordable-window";
import { PieceCaptures, type SessionCapture } from "./session";
import { LibraryRecording, startRecording } from "./start";
import type { PieceTarget } from "./targets";
import {
    CAPTURE_TIMEOUT_GRACE_MS,
    type CaptureBlocker,
    type CapturedFrame,
    CaptureError,
    type CaptureHooks,
    type CaptureRequest,
    type CaptureResult,
    type DisplayInfo,
    FrameRecorder,
    type FrameRecorderSupport,
    type FrameSourceEvent,
    type LiveCapture,
    type LongCapture,
    type MotionBox,
    type ScreenshotPaceEvent,
} from "./types";

test("an unreadable live entry does not break the inventory", () => {
    const dir = mkdtempSync(join(tmpdir(), "unreadable-live-"));
    symlinkSync(join(dir, "gone"), join(dir, "ended.json"));
    expect(listLiveRecordings(dir)).toEqual([]);
});

const axScreens = {
    ok: true,
    screens: [
        {
            displayID: 1,
            index: 0,
            isPrimary: true,
            name: "Built-in",
            position: { x: 0, y: 0 },
            resolution: { width: 2056, height: 1329 },
            scaleFactor: 2,
        },
        {
            displayID: 4,
            index: 1,
            isPrimary: false,
            name: "External",
            position: { x: -410, y: 1329 },
            resolution: { width: 2560, height: 1440 },
            scaleFactor: 1,
        },
    ],
};

const request = (over: Partial<CaptureRequest> = {}): CaptureRequest => ({
    target: { kind: "display", displayId: 4 },
    durationSec: 30,
    activeFps: 1,
    idleFps: 0.1,
    thresholdPercent: 2,
    outDir: "/tmp/piece",
    ...over,
});

describe("displays", () => {
    test("ax-tool's list and peekaboo's envelope give the same displays by id", () => {
        const native = parseDisplayList(axScreens);
        const peekaboo = parseDisplayList({ success: true, data: { screens: axScreens.screens } });

        expect(native).toEqual(peekaboo);
        expect(native.map((display) => [display.id, display.index, display.main])).toEqual([
            [1, 0, true],
            [4, 1, false],
        ]);
    });

    test("a listing that answers after a later one does not replace the displays that one kept", async () => {
        const [builtIn, external] = parseDisplayList(axScreens);
        const answers: Array<PromiseWithResolvers<DisplayInfo[]>> = [];
        class SlowListing extends PeekabooFrameRecorder {
            override displays(): Promise<DisplayInfo[]> {
                const answer = Promise.withResolvers<DisplayInfo[]>();
                answers.push(answer);
                return answer.promise;
            }
        }
        const recorder = new SlowListing();
        const host: DisplayHost = {
            recorder,
            displayBook: new DisplayBook(),
            captures: new PieceCaptures({
                pieceDir: "unused",
                capture: () => Promise.reject(new Error("no capture in this test")),
                request: () => {
                    throw new Error("no capture in this test");
                },
                audio: () => undefined,
                audioOwnership: "single",
                hooks: {},
            }),
            paused: false,
            emit: () => {},
            update: () => {},
            refuseWhileStopping: () => {},
            switchLive: async () => "none",
        };
        const chosen = new ChosenDisplays();
        const policy = new PolicyDisplays("main", { note: () => {} });
        policy.chosen = [external!.id];

        for (const choice of [chosen, policy]) {
            const older = choice.list(host);
            const newer = choice.list(host);
            answers.at(-1)?.resolve([builtIn!, external!]);
            await newer;
            answers.at(-2)?.resolve([builtIn!]);
            await older;
        }

        expect(chosen.known.map((display) => display.id)).toEqual([builtIn!.id, external!.id]);
        const targets = policy.targets(host);
        answers.at(-1)?.reject(new CaptureError("unavailable", "the listing did not answer"));
        expect((await targets).map((target) => target.displayId)).toEqual([external!.id]);
    });

    test("the output scale keeps the long side within the cap and never above the display's own", () => {
        const [builtIn, external] = parseDisplayList(axScreens);

        expect(outputScaleFor(builtIn!, 2880)).toBeCloseTo(2880 / 2056);
        expect(outputScaleFor(external!, 2880)).toBe(1);
    });

    test("the recorded displays name the display a capture records now, after its frames moved to another", () => {
        const book = new DisplayBook({
            names: [
                [1, "left"],
                [4, "right"],
            ],
        });
        const capture: SessionCapture = {
            target: { target: { kind: "display", displayId: 1 }, displayId: 1, label: "display 1" },
            startDisplayId: 1,
            controller: new AbortController(),
            streamed: 0,
            audio: false,
            audioSources: [],
            outDir: join(tmpdir(), "d1-0"),
            done: Promise.resolve(),
        };
        const running = new Map([[1, capture]]);
        book.open(capture, 1);
        expect(book.sync(running)).toBe(true);
        expect(book.recorded).toEqual([{ id: 1, name: "left" }]);
        book.open(capture, 4);
        expect(book.sync(running)).toBe(true);
        expect(book.recorded).toEqual([{ id: 4, name: "right" }]);
        expect(book.sync(running)).toBe(false);
    });

    test("a follow-focus capture names no display and opens no span until its first frame names one", () => {
        const book = new DisplayBook({
            names: [
                [1, "left"],
                [4, "right"],
            ],
        });
        const capture = (target: SessionCapture["target"]): SessionCapture => ({
            target,
            startDisplayId: target.displayId,
            controller: new AbortController(),
            streamed: 0,
            audio: false,
            audioSources: [],
            outDir: join(tmpdir(), "d1-0"),
            done: Promise.resolve(),
        });
        const focus = capture({ target: { kind: "follow-focus" }, displayId: 1, label: "the focused display" });

        expect(book.start(focus)).toBe(false);
        expect(book.sync(new Map([[1, focus]]))).toBe(false);
        expect(book.recorded).toBeUndefined();
        expect(book.intervals).toEqual([]);

        // ax-tool started it under the pointer, on display 4: the first frame says so.
        expect(book.open(focus, 4)).toBe(true);
        expect(book.sync(new Map([[1, focus]]))).toBe(true);
        expect(book.recorded).toEqual([{ id: 4, name: "right" }]);
        expect(book.intervals.map((one) => one.displayId)).toEqual([4]);

        // The next piece's capture keeps the recorded display until its own first frame.
        const next = capture({ target: { kind: "follow-focus" }, displayId: 1, label: "the focused display" });
        book.start(next);
        expect(book.sync(new Map([[1, next]]))).toBe(false);
        expect(book.recorded).toEqual([{ id: 4, name: "right" }]);

        const fixed = capture({ target: { kind: "display", displayId: 1 }, displayId: 1, label: "left (1)" });
        expect(book.start(fixed)).toBe(true);
        expect(book.intervals.map((one) => one.displayId)).toEqual([4, 1]);
    });
});

describe("native capture argv", () => {
    const displays = parseDisplayList(axScreens);

    test("frames window exclusions reach ax-tool and a backend without exclusion support refuses capture", async () => {
        const excluded = { ...request(), excludeWindowIds: [91, 105] };
        const flags = flagsInHelp("--display-id --exclude-window-ids");
        const argv = nativeArgv({ request: excluded, flags, displays });
        expect(argv.slice(argv.indexOf("--exclude-window-ids"), argv.indexOf("--exclude-window-ids") + 2)).toEqual([
            "--exclude-window-ids",
            "91,105",
        ]);
        expect(nativeArgv({ request: request(), flags, displays })).not.toContain("--exclude-window-ids");
        expect(() => nativeArgv({ request: excluded, flags: new Set(), displays })).toThrow("--exclude-window-ids");
        const { PeekabooFrameRecorder } = await import("./peekaboo");
        const peekaboo = new PeekabooFrameRecorder();
        const list = spyOn(peekaboo, "displays").mockResolvedValue([]);
        await expect(peekaboo.capture(excluded)).rejects.toThrow("exclude");
        expect(list).not.toHaveBeenCalled();
    });

    test("without the new flags, a display id becomes its current index and the cap an output scale", () => {
        const argv = nativeArgv({ request: request({ maxLongSidePx: 1280 }), flags: new Set(), displays });

        expect(argv.slice(argv.indexOf("--screen-index"), argv.indexOf("--screen-index") + 2)).toEqual([
            "--screen-index",
            "1",
        ]);
        expect(argv).toContain("--output-scale");
        expect(argv[argv.indexOf("--output-scale") + 1]).toBe(String(Number((1280 / 2560).toFixed(4))));
        expect(argv).not.toContain("--display-id");
        expect(argv).toContain("--no-indicator");
    });

    test("with them, the id and the cap go through as they are", () => {
        const flags = flagsInHelp("  --display-id <id>\n  --max-long-side <px>\n  --heartbeat-sec <s>");
        const argv = nativeArgv({ request: request({ maxLongSidePx: 1280, heartbeatSec: 60 }), flags, displays });

        expect(argv).toEqual(expect.arrayContaining(["--display-id", "4", "--max-long-side", "1280"]));
        expect(argv).toEqual(expect.arrayContaining(["--heartbeat-sec", "60"]));
        expect(argv).not.toContain("--screen-index");
        expect(argv).not.toContain("--output-scale");
    });

    test("a display that is gone is display-missing; follow-focus needs the flag", () => {
        const gone = () =>
            nativeArgv({ request: request({ target: { kind: "display", displayId: 9 } }), flags: new Set(), displays });
        const focus = () =>
            nativeArgv({ request: request({ target: { kind: "follow-focus" } }), flags: new Set(), displays });

        expect(gone).toThrow(CaptureError);
        expect(captureKindOf(gone)).toBe("display-missing");
        expect(captureKindOf(focus)).toBe("unavailable");
    });

    test("follow-focus needs macOS 14: Darwin 23 and later follow, Darwin 22 does not", () => {
        expect(followFocusSystem("darwin", "23.0.0")).toBe(true);
        expect(followFocusSystem("darwin", "27.2.0")).toBe(true);
        expect(followFocusSystem("darwin", "22.6.0")).toBe(false);
    });

    test("the help text names a flag only as a whole word", () => {
        expect([...flagsInHelp("--max-mb-total <n>  --quiet-ms <ms>")]).toEqual(["--quiet-ms"]);
        expect([
            ...flagsInHelp("[--frame-source stream|screenshot|auto] [--prefer-tap] ax-tool capture-blockers"),
        ]).toEqual(["--frame-source", "--prefer-tap", "capture-blockers"]);
    });

    test("the frame source: the stream needs no flag, auto is left out by an older ax-tool, screenshot needs the flag", () => {
        const withFlag = flagsInHelp("--display-id --frame-source");
        const without = flagsInHelp("--display-id");
        const argvOf = (frameSource: CaptureRequest["frameSource"], flags: Set<NativeOptionalFlag>) =>
            nativeArgv({ request: request({ frameSource }), flags, displays });

        for (const flags of [withFlag, without]) {
            expect(argvOf("stream", flags)).not.toContain("--frame-source");
            expect(argvOf(undefined, flags)).not.toContain("--frame-source");
        }

        const auto = argvOf("auto", withFlag);
        expect(auto.slice(auto.indexOf("--frame-source"), auto.indexOf("--frame-source") + 2)).toEqual([
            "--frame-source",
            "auto",
        ]);
        expect(argvOf("auto", without)).not.toContain("--frame-source");
        const screenshot = argvOf("screenshot", withFlag);
        expect(screenshot[screenshot.indexOf("--frame-source") + 1]).toBe("screenshot");
        expect(captureKindOf(() => argvOf("screenshot", without))).toBe("unavailable");
    });

    test("error codes win over the message; old messages still map", () => {
        expect(captureErrorKind("display-missing", "x")).toBe("display-missing");
        expect(captureErrorKind(undefined, "--screen-index outside the current display list")).toBe("display-missing");
        expect(captureErrorKind(undefined, "ScreenCaptureKit refused to enumerate content: denied")).toBe(
            "no-permission"
        );
        expect(captureErrorKind("invalid-argument", "display missing")).toBe("failed");
    });
});

function captureKindOf(run: () => unknown): string | undefined {
    try {
        run();
    } catch (error) {
        return error instanceof CaptureError ? error.kind : "other";
    }

    return undefined;
}

describe("native capture over --control-stdin (a fake ax-tool)", () => {
    const fake = join(moduleDir(import.meta), "__fixtures__", "fake-ax-tool.ts");
    const recorder = new NativeFrameRecorder({ axTool: async () => [process.execPath, fake], launch: (argv) => argv });

    test("a failed help probe is retried on the next availability check", async () => {
        const marker = join(mkdtempSync(join(tmpdir(), "help-retry-")), "once");
        const retrying = new NativeFrameRecorder({
            axTool: async () => [process.execPath, fake, `--fixture-help-once=${marker}`],
            launch: (argv) => argv,
        });
        await retrying.available();
        expect(retrying.supports.liveControl).toBe(false);
        await retrying.available();
        expect(retrying.supports.liveControl).toBe(true);
    });

    test("truncated native output still returns frames already written", async () => {
        const broken = new NativeFrameRecorder({
            axTool: async () => [process.execPath, fake, "--fixture-corrupt-output"],
            launch: (argv) => argv,
        });
        const outDir = mkdtempSync(join(tmpdir(), "salvage-capture-"));
        const result = await broken.capture(request({ outDir, durationSec: 1 }));
        expect(result.frames).toHaveLength(1);
        expect(existsSync(result.frames[0].path)).toBe(true);
    });

    test("a deadline without a native reply recovers written frames and still rejects an empty piece", async () => {
        const run = spyOn(processes, "runCaptureProcess").mockResolvedValue({
            exitCode: 137,
            stdout: "",
            stderr: "",
            timedOut: true,
            aborted: false,
        });
        try {
            const outDir = mkdtempSync(join(tmpdir(), "deadline-frames-"));
            const piece = request({ outDir, audio: { sources: ["mic"] } });
            await expect(recorder.capture(piece)).rejects.toMatchObject({ kind: "timeout" });
            const path = join(outDir, "keep-0001.png");
            writeFileSync(path, "saved frame");
            expect(await recorder.capture(piece)).toMatchObject({
                endedEarly: "stream-error",
                frames: [{ path, displayId: 4, reason: "salvaged" }],
            });
        } finally {
            run.mockRestore();
        }
    });

    test("a sound track whose sidecar failed keeps its warnings and has no file", async () => {
        const failing = new NativeFrameRecorder({
            axTool: async () => [process.execPath, fake, "--fixture-failed-audio"],
            launch: (argv) => argv,
        });
        const outDir = mkdtempSync(join(tmpdir(), "failed-audio-"));
        const result = await failing.capture(request({ outDir, durationSec: 1 }));

        expect(result.tracks).toEqual([
            { source: "mic", durationMs: 0, mutedSpans: [], warnings: ["the mic sidecar could not start: disk full"] },
        ]);
    });

    test("a track's start before the first frame passes on as startOffsetMs; an older ax-tool sends none", () => {
        const row = { source: "system", path: "/tmp/audio-system.m4a", durationMs: 30_000, mutedSpans: [] };

        expect(parseNativeTrack({ ...row, startMs: -240 })).toMatchObject({ startOffsetMs: -240 });
        expect(parseNativeTrack(row)).not.toHaveProperty("startOffsetMs");
        expect(parseNativeTrack({ ...row, lostSpans: [[100, 1750]] })).toMatchObject({ lostSpans: [[100, 1750]] });
        expect(parseNativeTrack(row)).not.toHaveProperty("lostSpans");
    });

    test("a capture's frame source and its never-capture apps come back in the result", async () => {
        const dimmer = {
            pid: 7,
            name: "Dimmer",
            bundleId: "com.example.dimmer",
            processLaunch: 1.5,
            windows: 1,
            displays: [4],
        };
        const run = spyOn(processes, "runCaptureProcess").mockResolvedValue({
            exitCode: 0,
            stdout: SafeJSON.stringify({
                ok: true,
                data: {
                    frames: [{ path: "/tmp/piece/keep-0001.png", timestampMs: 0 }],
                    firstFrameEpochMs: 1_794_000_000_000,
                    frameSource: "screenshot",
                    neverCapture: [dimmer],
                    warnings: ["a stream stayed on display 1 beside a never-capture window"],
                },
            }),
            stderr: "",
            timedOut: false,
            aborted: false,
        });
        try {
            const result = await recorder.capture(request({ outDir: mkdtempSync(join(tmpdir(), "frame-source-")) }));
            expect(result.frameSource).toBe("screenshot");
            expect(result.neverCapture).toEqual([dimmer]);
        } finally {
            run.mockRestore();
        }
    });

    test("a capture the deadline cut after it kept frames recorded: it ends as stopped, not as a failed stream", async () => {
        const run = spyOn(processes, "runCaptureProcess").mockResolvedValue({
            exitCode: 0,
            stdout: SafeJSON.stringify({
                ok: true,
                data: {
                    frames: [{ path: "/tmp/piece/keep-0001.png", timestampMs: 0 }],
                    firstFrameEpochMs: 1_794_000_034_000,
                },
            }),
            stderr: "",
            timedOut: true,
            aborted: false,
        });
        try {
            const result = await recorder.capture(request({ outDir: mkdtempSync(join(tmpdir(), "late-capture-")) }));
            expect(result.frames).toHaveLength(1);
            expect(result.endedEarly).toBe("stopped");
        } finally {
            run.mockRestore();
        }
    });

    test("an ax-tool whose help names no capture-blockers answers undefined, not an empty list", async () => {
        expect(await recorder.captureBlockers()).toBeUndefined();
        expect(recorder.supports.captureBlockers).toBe(false);
        expect(recorder.supports.frameSource).toBe(false);
    });

    test("a frame-source event reaches the hook with its apps; an unknown or malformed event changes nothing", () => {
        const seen: FrameSourceEvent[] = [];
        const channel = new NativeLiveCapture(() => undefined, 2, { onFrameSource: (event) => seen.push(event) });
        const dimmer = { pid: 7, name: "Dimmer", bundleId: "com.example.dimmer", windows: 1, displays: [2] };
        channel.receive(SafeJSON.stringify({ event: "frame-source", source: "screenshot", neverCapture: [dimmer] }));
        channel.receive(SafeJSON.stringify({ event: "something-new", value: 1 }));
        channel.receive(SafeJSON.stringify({ event: "frame-source", source: "a-new-source" }));
        channel.receive(SafeJSON.stringify({ event: "frame-source", source: "stream", displayId: 4 }));

        expect(seen).toEqual([
            { source: "screenshot", displayId: 2, neverCapture: [dimmer] },
            { source: "stream", displayId: 4, neverCapture: [] },
        ]);
    });

    test("a screenshot-pace event reaches its hook with the stretch only while there is one", () => {
        const paces: ScreenshotPaceEvent[] = [];
        const channel = new NativeLiveCapture(() => undefined, 2, { onScreenshotPace: (event) => paces.push(event) });
        channel.receive(SafeJSON.stringify({ event: "screenshot-pace", everySec: 8, screenshotSec: 0.812 }));
        channel.receive(SafeJSON.stringify({ event: "screenshot-pace", screenshotSec: 0.05 }));
        channel.receive(SafeJSON.stringify({ event: "screenshot-pace", everySec: 8 }));

        expect(paces).toEqual([{ everySec: 8, screenshotSec: 0.812 }, { screenshotSec: 0.05 }]);
    });

    test("replacing a pending display switch clears its deadline and completes the replacement", async () => {
        const clear = spyOn(globalThis, "clearTimeout");
        try {
            const channel = new NativeLiveCapture(() => undefined, 1, {});
            const replaced = channel.switchDisplay(4).catch((error: unknown) => error);
            const replacement = channel.switchDisplay(9);
            expect(clear).toHaveBeenCalledTimes(1);
            channel.receive(SafeJSON.stringify({ event: "display-switch", from: 1, to: 9 }));
            await replacement;
            expect(await replaced).toMatchObject({ kind: "failed" });
        } finally {
            clear.mockRestore();
        }
    });

    test("a display switch waits for the recorder's own limit, so a slow one is not called a failure", async () => {
        jest.useFakeTimers();
        try {
            const channel = new NativeLiveCapture(() => undefined, 1, {});
            const slow = channel.switchDisplay(4).then(
                () => "switched",
                (error: unknown) => error
            );
            jest.advanceTimersByTime(10_500);
            channel.receive(SafeJSON.stringify({ event: "display-switch", from: 1, to: 4 }));
            expect(await slow).toBe("switched");

            const silent = channel.switchDisplay(9).catch((error: unknown) => error);
            jest.advanceTimersByTime(12_500);
            expect(await silent).toMatchObject({ kind: "timeout" });
        } finally {
            jest.useRealTimers();
        }
    });

    test("frames arrive as they land, a switch moves the running capture, and an abort keeps its frames", async () => {
        expect(await recorder.available()).toEqual({ ok: true });
        expect(recorder.supports.liveControl).toBe(true);

        const outDir = mkdtempSync(join(tmpdir(), "fake-capture-"));
        const streamed: Array<number | undefined> = [];
        const firstFrame = Promise.withResolvers<void>();
        const liveReady = Promise.withResolvers<void>();
        let channel: LiveCapture | undefined;
        const controller = new AbortController();
        const capture = recorder.capture(
            {
                ...request({ outDir, durationSec: 30 }),
                hooks: {
                    onFrame: (frame) => {
                        streamed.push(frame.displayId);
                        firstFrame.resolve();
                    },
                    onLive: (live) => {
                        channel = live;
                        liveReady.resolve();
                    },
                },
            },
            controller.signal
        );
        await withTimeout(
            Promise.all([firstFrame.promise, liveReady.promise]),
            5_000,
            new Error("capture readiness timed out")
        );

        await channel?.switchDisplay(1);
        await channel?.setRates?.(2, 0.5);
        await channel?.setThreshold?.(3);
        await channel?.mute?.("mic", true);
        await channel?.setMic?.("built-in-mic");
        await expect(channel?.setMic?.("nope")).rejects.toMatchObject({ kind: "failed" });
        await expect(channel?.switchDisplay(9)).rejects.toMatchObject({ kind: "display-missing" });
        channel?.pause();
        channel?.resume();
        controller.abort();
        const result = await capture;

        expect(streamed).toEqual([4, 1]);
        expect(result.frames.map((frame) => [frame.displayId, frame.reason])).toEqual([
            [4, "first"],
            [1, "display-switch"],
        ]);
        expect(result.endedEarly).toBe("stopped");
        expect(channel?.setMaxLongSide).toBeDefined();
    });

    test("the input devices come from ax-tool audio-devices, and sound needs the sidecar flags", async () => {
        expect(await recorder.audioDevices()).toEqual({
            inputs: [{ id: "built-in-mic", name: "Built-in Microphone", channels: 1, default: true }],
            outputs: [{ id: "speakers", name: "Speakers", channels: 2, default: true }],
        });
        expect(recorder.supports.audio).toBe(true);
        expect(
            audioArgv(
                request({ audio: { sources: ["mic"], micDeviceId: "built-in-mic" } }),
                flagsInHelp("--audio --mic-device --audio-sidecar")
            )
        ).toEqual(["--audio", "mic", "--mic-device", "built-in-mic", "--audio-sidecar"]);
        expect(() => audioArgv(request({ audio: { sources: ["mic"] } }), new Set())).toThrow(CaptureError);
        expect([...flagsInHelp("mute/unmute | set-mic")]).toEqual(["mute", "set-mic"]);
    });
});

describe("a native capture's start time (a fake ax-tool)", () => {
    const fake = join(moduleDir(import.meta), "__fixtures__", "fake-ax-tool.ts");
    const capturedAt = 1_794_000_000_000;
    const captureWith = (fixture: string) =>
        new NativeFrameRecorder({
            axTool: async () => [process.execPath, fake, `${fixture}=${capturedAt}`],
            launch: (argv) => argv,
        }).capture(request({ outDir: mkdtempSync(join(tmpdir(), "first-frame-time-")), durationSec: 1 }));

    test("startedAtMs is the first frame's capture time from ax-tool, not its PNG's file time", async () => {
        // The PNG lands 800 ms later; the markers use the wall clock, so that file time would put them early.
        expect((await captureWith("--fixture-late-png")).startedAtMs).toBe(capturedAt);
    });

    test("an older ax-tool without that time still counts from the first PNG's file time", async () => {
        expect(Math.round((await captureWith("--fixture-late-png-old")).startedAtMs)).toBe(capturedAt + 800);
    });
});

describe("one ax-tool process per recording (a fake ax-tool with --until-stop)", () => {
    const fake = join(moduleDir(import.meta), "__fixtures__", "fake-ax-tool.ts");

    /** Counts the captures each path starts, and keeps the piece results a long capture hands back. */
    class PathRecorder extends NativeFrameRecorder {
        readonly pieces: CaptureResult[] = [];
        private attached = Promise.withResolvers<void>();
        /** Resolves when the first piece's result is kept. */
        readonly firstKept = Promise.withResolvers<void>();
        /** Holds the end of a piece until the test is where it wants to be, however slow the Mac is. */
        mayRotate?: Promise<void>;
        longs = 0;
        captures = 0;

        constructor(mode?: string, rotateGraceMs?: number) {
            super({
                axTool: async () => [process.execPath, fake, ...(mode ? [mode] : [])],
                launch: (argv) => argv,
                rotateGraceMs,
            });
        }

        /** Resolves when the next piece takes the waiting capture on. */
        takenOn(): Promise<void> {
            this.attached = Promise.withResolvers<void>();
            return withTimeout(this.attached.promise, 5000);
        }

        override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
            this.captures += 1;
            return super.capture(request, signal);
        }

        override async startLong(request: CaptureRequest, signal?: AbortSignal): Promise<LongCapture | undefined> {
            const long = await super.startLong(request, signal);

            if (!long) {
                return undefined;
            }

            this.longs += 1;
            const kept = async (piece: Promise<CaptureResult>) => {
                const result = await piece;
                this.pieces.push(result);
                this.firstKept.resolve();
                return result;
            };
            return {
                pid: long.pid,
                live: long.live,
                exited: long.exited,
                get outDir() {
                    return long.outDir;
                },
                attach: (piece) => {
                    long.attach(piece);
                    this.attached.resolve();
                },
                fits: (next) => long.fits(next),
                rotate: async (outDir) => {
                    await this.mayRotate;
                    return kept(long.rotate(outDir));
                },
                stop: (options) => kept(long.stop(options)),
            };
        }
    }

    const pieceFiles = (recorder: PathRecorder, folder: string) =>
        recorder.pieces.map((piece) => piece.frames.map((frame) => relative(folder, frame.path)));

    /** At least three pieces, each in its own folder: a slow runner may close one more before the stop. */
    const expectOwnFolders = (recorder: PathRecorder, folder: string) => {
        expect(recorder.pieces.length).toBeGreaterThanOrEqual(3);
        expect(pieceFiles(recorder, folder)).toEqual(
            recorder.pieces.map((_, index) => [`.pieces/d1-${index + 1}/keep-0001.png`])
        );
    };

    /** A library recording whose sound goes in its pieces, not in an `audio-record` session. */
    class PiecesSoundRecording extends LibraryRecording {
        constructor(options: ConstructorParameters<typeof LibraryRecording>[0]) {
            super(options);
            this.config.audioMode = "pieces";
        }
    }

    test("a process that dies at a rotate, refuses it or never answers it keeps its piece's frames, and a new process takes the next piece", async () => {
        // At once: each case waits out a piece and starts processes of its own.
        const run = async (mode: string, rotateGraceMs?: number) => {
            const root = mkdtempSync(join(tmpdir(), "long-capture-"));
            const folder = join(root, "rec");
            const recorder = new PathRecorder(`--fixture-until-stop-${mode}`, rotateGraceMs);
            const recording = await startRecording({ recorder, folder, liveDir: join(root, "live"), pieceSec: 0.2 });

            try {
                // d1-2 was reserved for the rotate the process never took: the next piece gets d1-3. Without an answer to
                // a refusal, or with the default grace, it comes 30 s later.
                const next = join(folder, ".pieces", "d1-3", "keep-0001.png");
                expect(await waitForPath(next, { timeoutMs: 5000 })).toBe(true);
                expect(existsSync(join(folder, ".pieces", "d1-2"))).toBe(false);
            } finally {
                await recording.stop();
            }

            expect(recorder.longs).toBeGreaterThanOrEqual(2);
            expect(pieceFiles(recorder, folder)[0]).toEqual([".pieces/d1-1/keep-0001.png"]);
            return recorder.pieces[0];
        };
        const [died, refused, hung] = await Promise.all([run("dies"), run("refuses"), run("hangs", 100)]);
        expect(died).toMatchObject({ endedEarly: "stream-error", frames: [{ reason: "salvaged" }] });
        expect(refused).toMatchObject({ frames: [{ reason: "first" }] });
        // The watchdog's SIGINT ends a piece that kept frames as stopped, as the deadline of a per-piece capture does.
        expect(hung).toMatchObject({ endedEarly: "stopped", frames: [{ reason: "first" }] });
    });

    test("live changes reach one process while a piece runs and while it waits between two, and every piece goes on in it", async () => {
        const root = mkdtempSync(join(tmpdir(), "long-capture-sound-"));
        const folder = join(root, "rec");
        const recorder = new PathRecorder("--fixture-until-stop", 60_000);
        const firstMayEnd = Promise.withResolvers<void>();
        const secondMayEnd = Promise.withResolvers<void>();
        recorder.mayRotate = firstMayEnd.promise;
        const spawns = spyOn(processes, "runCaptureProcess");
        const sent = spyOn(NativeLiveCapture.prototype as unknown as { send: (command: unknown) => void }, "send");
        const piece = (n: number) =>
            waitForPath(join(folder, ".pieces", `d1-${n}`, "keep-0001.png"), { timeoutMs: 20_000 });

        try {
            const recording = await new PiecesSoundRecording({
                recorder,
                folder,
                liveDir: join(root, "live"),
                pieceSec: 0.1,
                audio: { mic: true },
            }).start();

            try {
                expect(await piece(1)).toBe(true);
                await recording.setSettings({ activeFps: 3, idleFps: 1 });
                expect(await recording.muteAudio("mic", true)).toMatchObject({ muted: { mic: true } });
                // The piece ends only now, while paused: the process waits between two pieces until the resume.
                await recording.pause();
                firstMayEnd.resolve();
                expect(await piece(2)).toBe(true);

                await withTimeout(recorder.firstKept.promise, 5000, new Error("the first piece was not kept in 5 s"));

                // Chosen while muted, the microphone is the one the unmute records.
                expect(await recording.setAudioInput("built-in-mic")).toMatchObject({ micDevice: "built-in-mic" });
                expect(await recording.muteAudio("mic", false)).toMatchObject({ muted: { mic: false } });
                expect(await recording.muteAudio("mic", true)).toMatchObject({ muted: { mic: true } });
                recorder.mayRotate = secondMayEnd.promise;
                const second = recorder.takenOn();
                await recording.resume();
                await second;
                // This piece started without the microphone: the unmute adds it back live, and the next one still fits.
                expect(await recording.muteAudio("mic", false)).toMatchObject({ muted: { mic: false } });
                const third = recorder.takenOn();
                secondMayEnd.resolve();
                await third;
                expect(await piece(3)).toBe(true);
            } finally {
                firstMayEnd.resolve();
                secondMayEnd.resolve();
                await recording.stop();
            }

            const sound = sent.mock.calls.map(([command]) => SafeJSON.stringify(command));
            expect(sound.filter((command) => /mute|mic/.test(command))).toEqual([
                SafeJSON.stringify({ cmd: "mute", source: "mic" }),
                SafeJSON.stringify({ cmd: "set-mic", deviceId: "built-in-mic" }),
                SafeJSON.stringify({ cmd: "unmute", source: "mic" }),
                SafeJSON.stringify({ cmd: "mute", source: "mic" }),
                SafeJSON.stringify({ cmd: "set-mic", deviceId: "built-in-mic" }),
                SafeJSON.stringify({ cmd: "unmute", source: "mic" }),
            ]);
            expect(spawns.mock.calls.map(([options]) => options.argv.includes("--until-stop"))).toEqual([true]);
            expect([recorder.longs, recorder.captures]).toEqual([1, 0]);
            expectOwnFolders(recorder, folder);
        } finally {
            sent.mockRestore();
            spawns.mockRestore();
        }
        // The ceiling only: every step goes on as soon as the one before it is done.
    }, 30_000);

    test("a process whose stderr is read line by line hands over every line and keeps only the end", async () => {
        const lines: string[] = [];
        const run = await processes.runCaptureProcess({
            argv: [
                process.execPath,
                "-e",
                'await Bun.write(Bun.stderr, Array.from({ length: 4000 }, (_, n) => `${n} ${"x".repeat(60)}\\n`).join(""))',
            ],
            launch: (argv) => argv,
            onStderrLine: (line) => lines.push(line),
        });
        expect(lines).toHaveLength(4000);
        expect(run.stderr).toHaveLength(64 * 1024);
        expect(run.stderr.endsWith(`${lines.at(-1)}\n`)).toBe(true);
    });

    describe("a sound command while a capture waits between two pieces or changes hands", () => {
        const on = (displayId: number): PieceTarget => ({
            displayId,
            label: `display ${displayId}`,
            target: { kind: "display", displayId },
        });
        const target = on(1);

        /**
         * Long captures whose `addSource` waits for `answer`. A piece of display 1 lasts 10 ms, one of another display
         * runs until the captures are aborted. Without `sources` the sound is muted.
         */
        function longCaptures(
            options: { fits?: boolean; ownership?: "single" | "every"; sources?: AudioSource[] } = {}
        ) {
            const answer = Promise.withResolvers<void>();
            const firstEnded = Promise.withResolvers<void>();
            const hooks: Array<CaptureHooks | undefined> = [];
            const unmuted: number[] = [];
            const results: number[] = [];
            const result = (): CaptureResult => ({ startedAtMs: 0, frames: [] });
            const piece = { sec: 0.01 };
            const captures = new PieceCaptures({
                pieceDir: mkdtempSync(join(tmpdir(), "lane-sound-")),
                capture: () => Promise.reject(new Error("only long captures in this test")),
                long: async (request) => {
                    const displayId = request.target.kind === "display" ? request.target.displayId : 0;
                    const live: LiveCapture = {
                        switchDisplay: async () => {},
                        pause: () => {},
                        resume: () => {},
                        mute: async () => {},
                        addSource: () => {
                            unmuted.push(displayId);
                            return answer.promise;
                        },
                    };
                    let { outDir } = request;
                    hooks.push(request.hooks);
                    request.hooks?.onLive?.(live);
                    return {
                        pid: 1,
                        live,
                        exited: new Promise<void>(() => {}),
                        get outDir() {
                            return outDir;
                        },
                        attach: (next) => {
                            hooks.push(next.hooks);
                            next.hooks.onLive?.(live);
                        },
                        fits: () => options.fits !== false,
                        rotate: async (next) => {
                            outDir = next;
                            return result();
                        },
                        stop: async () => result(),
                    };
                },
                request: ({ displayId }) => ({
                    activeFps: 1,
                    idleFps: 1,
                    thresholdPercent: 0,
                    durationSec: displayId === 1 ? piece.sec : 60,
                }),
                audio: () => (options.sources ? { sources: options.sources } : undefined),
                audioOwnership: options.ownership ?? "single",
                hooks: {
                    onLevels: () => {},
                    onResult: async (capture) => {
                        results.push(capture.target.displayId);
                        return undefined;
                    },
                    onSettled: () => firstEnded.resolve(),
                },
            });
            /** The next piece runs until the captures are aborted. */
            const nextPiece = () => {
                piece.sec = 60;
                return captures.runPiece([target]);
            };
            return { captures, answer, hooks, nextPiece, unmuted, results, firstEnded: firstEnded.promise };
        }

        test("the waiting capture records the source, so a mute finds it", async () => {
            const { captures, answer } = longCaptures();
            const first = captures.runPiece([target]);
            await Bun.sleep(0);
            const unmuted = captures.unmuteLive("mic", undefined);
            await first;
            expect(captures.soundLanes("mic")).toHaveLength(0);
            answer.resolve();
            expect(await unmuted).toBe(true);
            expect(captures.soundLanes("mic")).toHaveLength(1);
            await captures.close();
        });

        test("the piece that took the capture on records the source, and its levels reach the meter", async () => {
            const { captures, answer, hooks, nextPiece } = longCaptures();
            const first = captures.runPiece([target]);
            await Bun.sleep(0);
            const unmuted = captures.unmuteLive("mic", undefined);
            await first;
            const next = nextPiece();
            answer.resolve();
            expect(await unmuted).toBe(true);
            expect(captures.running.get(1)).toMatchObject({ audio: true, audioSources: ["mic"] });
            expect(hooks.map((one) => typeof one?.onLevels)).toEqual(["function", "function"]);
            captures.abortAll();
            await next;
        });

        test("a new capture that started without the source meanwhile makes the caller restart", async () => {
            const { captures, answer, nextPiece } = longCaptures({ fits: false });
            const first = captures.runPiece([target]);
            await Bun.sleep(0);
            const unmuted = captures.unmuteLive("mic", undefined);
            await first;
            const next = nextPiece();
            answer.resolve();
            expect(await unmuted).toBe(false);
            expect(captures.running.get(1)).toMatchObject({ audio: false, audioSources: [] });
            captures.abortAll();
            await next;
        });

        test("with the sound on every display, a capture that started without the source meanwhile restarts it too", async () => {
            const { captures, answer, nextPiece } = longCaptures({ ownership: "every" });
            const piece = nextPiece();
            await Bun.sleep(0);
            const unmuted = captures.unmuteLive("mic", undefined);
            captures.start(on(2));
            answer.resolve();
            expect(await unmuted).toBe(false);
            captures.abortAll();
            await piece;
        });

        test("a waiting capture keeps the sound: a display added meanwhile records none, and an unmute goes to it alone", async () => {
            const { captures, answer, unmuted, firstEnded } = longCaptures({ sources: ["system"] });
            const piece = captures.runPiece([on(1), on(2)]);
            await firstEnded;
            expect(captures.start(on(4)).audio).toBe(false);
            const unmute = captures.unmuteLive("mic", undefined);
            answer.resolve();
            expect(await unmute).toBe(true);
            expect(unmuted).toEqual([1]);
            captures.abortAll();
            await piece;
        });

        test("a waiting capture whose display the next piece leaves out gives the sound to that piece", async () => {
            const { captures } = longCaptures({ sources: ["system"] });
            await captures.runPiece([on(1)]);
            const next = captures.runPiece([on(2)]);
            expect(captures.running.get(2)?.audio).toBe(true);
            captures.abortAll();
            await next;
        });

        test("a waiting capture that refuses a change after the next piece took it on ends with that piece, once", async () => {
            const { captures, results, nextPiece } = longCaptures({ sources: ["system"] });
            await captures.runPiece([target]);
            const [lane] = captures.soundLanes("system");
            const next = nextPiece();
            lane?.close();
            await next;
            expect(lane).toBeDefined();
            expect(results).toEqual([1, 1]);
        });
    });

    test("the new piece's first frame, sent after the piece event, reaches the piece that attaches next", async () => {
        const root = mkdtempSync(join(tmpdir(), "long-capture-hooks-"));
        const recorder = new NativeFrameRecorder({
            axTool: async () => [process.execPath, fake, "--fixture-until-stop"],
            launch: (argv) => argv,
        });
        const seen: Record<"first" | "second", string[]> = { first: [], second: [] };
        const hooks = (piece: "first" | "second"): CaptureHooks => ({
            onFrame: (frame) => seen[piece].push(relative(root, frame.path)),
        });
        const long = await recorder.startLong(
            request({ target: { kind: "display", displayId: 1 }, outDir: join(root, "p1"), hooks: hooks("first") })
        );

        if (!long) {
            throw new Error("the fake ax-tool names --until-stop");
        }

        try {
            long.attach({ hooks: hooks("first"), durationSec: 30 });
            expect(await waitForPath(join(root, "p1", "keep-0001.png"), { timeoutMs: 5000 })).toBe(true);
            await long.rotate(join(root, "p2"));
            expect(await waitForPath(join(root, "p2", "keep-0001.png"), { timeoutMs: 5000 })).toBe(true);
            await Bun.sleep(100);
            long.attach({ hooks: hooks("second"), durationSec: 30 });
        } finally {
            await long.stop();
        }

        expect(seen).toEqual({ first: ["p1/keep-0001.png"], second: ["p2/keep-0001.png"] });
    });

    test("a long capture started without sound asks for the level meter, so a source an unmute adds shows its levels", async () => {
        const root = mkdtempSync(join(tmpdir(), "long-capture-levels-"));
        const recorder = new NativeFrameRecorder({
            axTool: async () => [process.execPath, fake, "--fixture-until-stop"],
            launch: (argv) => argv,
        });
        const spawns = spyOn(processes, "runCaptureProcess");

        try {
            const long = await recorder.startLong(
                request({
                    target: { kind: "display", displayId: 1 },
                    outDir: join(root, "p1"),
                    hooks: { onLevels: () => undefined },
                })
            );
            await long?.stop();
            const [options] = spawns.mock.calls[0] ?? [];
            expect(options?.argv).toContain("--levels");
            expect(options?.argv).not.toContain("--audio");
        } finally {
            spawns.mockRestore();
        }
    });

    test("an ax-tool whose help names no --until-stop still runs one process per piece", async () => {
        const root = mkdtempSync(join(tmpdir(), "per-piece-capture-"));
        const folder = join(root, "rec");
        const recorder = new PathRecorder();
        const spawns = spyOn(processes, "runCaptureProcess");

        try {
            const recording = await startRecording({ recorder, folder, liveDir: join(root, "live"), pieceSec: 0.5 });

            try {
                const first = join(folder, ".pieces", "d1-1", "keep-0001.png");
                expect(await waitForPath(first, { timeoutMs: 5000 })).toBe(true);
            } finally {
                await recording.stop();
            }

            const [options] = spawns.mock.calls[0]!;
            expect([recorder.longs, recorder.captures]).toEqual([0, 1]);
            expect(options.argv).not.toContain("--until-stop");
            expect(options.timeoutMs).toBe(500 + CAPTURE_TIMEOUT_GRACE_MS);
        } finally {
            spawns.mockRestore();
        }
    });
});

describe("a failed peekaboo capture", () => {
    test("malformed output preserves the diagnostic fallback", () => {
        expect(peekabooCaptureError(1, '{"broken":', "capture crashed").message).toContain("capture crashed");
        expect(peekabooCaptureError(1, "not json", "permission denied").kind).toBe("no-permission");
    });

    const stderr = "[Visualizer][INFO] Visualizer client forcing mac-app context via PEEKABOO_VISUALIZER_FORCE_APP";

    test("names peekaboo's own error from its JSON, not its log line", () => {
        const stdout = SafeJSON.stringify({
            success: false,
            error: { code: "INVALID_INPUT", message: "Invalid input: Screen index 1 not found" },
            data: null,
        });
        const err = peekabooCaptureError(1, stdout, stderr);

        expect(err.message).toBe("peekaboo exited 1: Invalid input: Screen index 1 not found");
        expect(err.kind).toBe("display-missing");
    });

    test("another error is no missing display, and output without JSON names the real error line, never the log", () => {
        const denied = SafeJSON.stringify({ success: false, error: { message: "Screen Recording permission denied" } });

        expect(peekabooCaptureError(1, denied, stderr).kind).toBe("no-permission");
        expect(peekabooCaptureError(1, "", `${stderr}\nError: No space left on device`).message).toBe(
            "peekaboo exited 1: Error: No space left on device"
        );
        expect(peekabooCaptureError(1, "", stderr).message).toBe(
            "peekaboo exited 1: peekaboo printed no reason (only its log lines; the day log has its whole output)"
        );
    });
});

/** A recorder kind for the socket tests: pause and resume with their refusals, and a slow display list. */
class TestControl extends RecorderControl {
    readonly kind = "meeting";
    readonly methods: readonly RecorderMethod[] = ["status", "pause", "resume", "stop", "displays.list", "jobs.list"];
    state: RecorderState = "recording";
    server?: LiveRecordingServer;

    async status(): Promise<RecorderStatus> {
        return { kind: this.kind, title: "Planning", state: this.state, displays: [], frames: 0 };
    }

    async pause(): Promise<{ state: RecorderState }> {
        if (this.state === "paused") {
            throw new RpcError(RPC_ERRORS.alreadyPaused, "already paused");
        }

        this.state = "paused";
        this.server?.update({ state: this.state });
        return { state: this.state };
    }

    async resume(): Promise<{ state: RecorderState }> {
        this.state = "recording";
        return { state: this.state };
    }

    async stop(): Promise<StopAnswer> {
        return { state: "stopped", outcome: "requested" };
    }

    override async listDisplays(): Promise<DisplayEntry[]> {
        await Bun.sleep(20);
        return [];
    }
}

describe("recording markers", () => {
    test("marker.add reaches addMarker with a trimmed label, refuses an empty one, and is unsupported by default", async () => {
        const plain = new TestControl();
        await expect(RECORDER_DISPATCH["marker.add"](plain, { label: "x" })).rejects.toThrow("marker.add");

        const marking = new TestControl();
        marking.addMarker = async (label: string) => ({ atMs: 1200, label });
        expect(await RECORDER_DISPATCH["marker.add"](marking, { label: "  login done " })).toEqual({
            atMs: 1200,
            label: "login done",
        });
        await expect((async () => RECORDER_DISPATCH["marker.add"](marking, { label: "  " }))()).rejects.toThrow(
            "1 to 80 characters"
        );
    });
});

describe("renaming a recording", () => {
    test("only the title changes, an unknown key survives, and an empty title or a plain folder is refused", () => {
        const folder = mkdtempSync(join(tmpdir(), "gt-rec-rename-"));
        const manifest = {
            version: 1,
            id: "rec-1",
            title: "old",
            startedAt: "2026-11-04T05:00:00.000Z",
            displays: [],
            settings: { markers: [{ atMs: 5, label: "a" }] },
            frames: [],
            warnings: [],
            extra: { kept: true },
        };
        writeFileSync(join(folder, "recording.json"), SafeJSON.stringify(manifest));

        expect(renameRecording(folder, "  New name ").title).toBe("New name");
        const saved = SafeJSON.parse(readFileSync(join(folder, "recording.json"), "utf8"), { strict: true });
        expect(saved).toEqual({ ...manifest, title: "New name" });
        expect(() => renameRecording(folder, " ")).toThrow("1 to 120 characters");
        expect(() => renameRecording(mkdtempSync(join(tmpdir(), "gt-rec-plain-")), "x")).toThrow("no recording.json");
    });
});

test("mutations from two clients share one recorder queue", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const control = new TestControl();
    let calls = 0;
    control.pause = async () => {
        calls += 1;
        if (control.state !== "recording") {
            throw new RpcError(RPC_ERRORS.alreadyPaused, "already paused");
        }
        entered.resolve();
        await release.promise;
        control.state = "paused";
        return { state: "paused" };
    };
    const dir = mkdtempSync(join(tmpdir(), "live-queue-"));
    chmodSync(dir, 0o755);
    const server = new LiveRecordingServer({ id: "queue", kind: "meeting", title: "Fixture", control, dir });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(liveSocketPath(dir, "queue")).mode & 0o777).toBe(0o600);
    const first = await RecorderClient.connect("queue", { dir });
    const second = await RecorderClient.connect("queue", { dir });
    try {
        const one = first.pause();
        await withTimeout(entered.promise, 1000, new Error("first pause did not start"));
        // A pending `expect(two).rejects` would block this test until two settles (bun 1.4.2), so it keeps the error.
        const two = second.pause().then(
            () => undefined,
            (error: unknown) => error
        );
        await Bun.sleep(20);
        expect(calls).toBe(1);
        release.resolve();
        await one;
        expect(await two).toBeInstanceOf(Error);
        expect(String(await two)).toContain("already paused");
        expect(calls).toBe(2);
        expect(await second.resume()).toEqual({ state: "recording" });
    } finally {
        release.resolve();
        first.close();
        second.close();
        server.close();
    }
});

describe("live recordings", () => {
    test("warnings join as sentences, never with a dangling '.;', and nothing is cut", () => {
        expect(
            joinWarnings([
                "The continuous sound did not start at 12:50 (audio-record did not become ready). The sound is recorded inside the screen pieces; sound between two pieces can be missing.",
                "capture failed 3 times in a row: the capture stream failed; it keeps trying",
                "kept 2 sound file(s) a capture left behind",
                "  ",
                "is it slow?",
            ])
        ).toBe(
            "The continuous sound did not start at 12:50 (audio-record did not become ready). The sound is recorded inside the screen pieces; sound between two pieces can be missing. Capture failed 3 times in a row: the capture stream failed; it keeps trying. Kept 2 sound file(s) a capture left behind. Is it slow?"
        );
        expect(joinWarnings([])).toBeUndefined();
        expect(joinWarnings(["", " ; "])).toBeUndefined();
    });

    test("a discard waits as long as a stop for the post-processing; other calls keep the short deadline", () => {
        const short = callTimeoutFor("pause", undefined);
        expect(callTimeoutFor("discard", undefined)).toBe(callTimeoutFor("stop", {}));
        expect(callTimeoutFor("discard", undefined)).toBeGreaterThan(short);
        expect(callTimeoutFor("stop", { wait: false })).toBe(short);
    });

    test("closing inside stop removes discovery immediately and delivers the final answer", async () => {
        const dir = mkdtempSync(join(tmpdir(), "live-rec-close-"));
        const control = new TestControl();
        const server = new LiveRecordingServer({ id: "closing", kind: "meeting", title: "Closing", dir, control });
        control.stop = async () => {
            server.close("requested");
            expect(existsSync(join(dir, "closing.json"))).toBe(false);
            expect(existsSync(server.current.socket)).toBe(false);
            return { state: "stopped", outcome: "requested" };
        };
        const client = await RecorderClient.connect("closing", { dir });
        try {
            expect(await client.stop()).toEqual({ state: "stopped", outcome: "requested" });
        } finally {
            client.close();
            server.close();
        }
    });

    test("an entry and its socket answer JSON-RPC calls, send events to subscribers, and go when it closes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "live-rec-"));
        const control = new TestControl();
        const server = new LiveRecordingServer({
            id: "meeting-m1",
            kind: "meeting",
            title: "Planning",
            displays: [{ id: 1, name: "Built-in" }],
            dir,
            control,
        });
        control.server = server;

        expect(listLiveRecordings(dir).map((entry) => [entry.id, entry.state, entry.pid])).toEqual([
            ["meeting-m1", "recording", process.pid],
        ]);
        expect(readLiveRecording("meeting-m1", dir)?.socket).toBe(join(dir, "meeting-m1.sock"));

        const client = await RecorderClient.connect("meeting-m1", { dir });
        const events: LiveNotification[] = [];
        const ended = Promise.withResolvers<void>();
        await client.subscribe(
            (event) => {
                events.push(event);

                if (event.event === "ended") {
                    ended.resolve();
                }
            },
            ["state", "warning", "ended"]
        );

        expect(client.kind).toBe("meeting");
        expect(client.methods).toEqual(control.methods);
        expect(await client.status()).toMatchObject({ kind: "meeting", state: "recording" });
        expect(await client.pause()).toEqual({ state: "paused" });
        await expect(client.pause()).rejects.toMatchObject({ code: RPC_ERRORS.alreadyPaused });
        await expect(client.discard()).rejects.toMatchObject({ code: RPC_ERRORS.unsupported });
        await expect(client.call("nonsense")).rejects.toMatchObject({ code: RPC_ERRORS.methodNotFound });
        expect(await client.stop()).toEqual({ state: "stopped", outcome: "requested" });
        expect(await client.listJobs()).toEqual([]);

        server.update({ frames: 3, warning: "a note" });
        server.update({
            warnings: ["the sound did not start at 12:50 (x). It is in the pieces.", "capture failed; it keeps trying"],
        });
        expect(readLiveRecording("meeting-m1", dir)).toMatchObject({
            warning: "The sound did not start at 12:50 (x). It is in the pieces. Capture failed; it keeps trying.",
            warnings: ["the sound did not start at 12:50 (x). It is in the pieces.", "capture failed; it keeps trying"],
        });
        server.update({ warning: undefined });
        const saved = SafeJSON.parse(readFileSync(join(dir, "meeting-m1.json"), "utf8"), { strict: true });

        expect(saved).toMatchObject({ version: 1, state: "paused", frames: 3, controls: [...control.methods] });
        expect(saved).not.toHaveProperty("warning");
        expect(saved).not.toHaveProperty("warnings");

        server.close("requested");
        await withTimeout(ended.promise, 2_000, new Error("ended event timed out"));

        expect(events.map((event) => event.event)).toEqual(["state", "warning", "warning", "warning", "ended"]);
        expect(events.filter((event) => event.event === "warning").map((event) => event.params)).toEqual([
            { warning: "a note", warnings: ["a note"] },
            {
                warning: "The sound did not start at 12:50 (x). It is in the pieces. Capture failed; it keeps trying.",
                warnings: [
                    "the sound did not start at 12:50 (x). It is in the pieces.",
                    "capture failed; it keeps trying",
                ],
            },
            { warning: null, warnings: [] },
        ]);
        expect(existsSync(join(dir, "meeting-m1.json"))).toBe(false);
        expect(existsSync(join(dir, "meeting-m1.sock"))).toBe(false);
        await expect(RecorderClient.connect("meeting-m1", { dir })).rejects.toThrow(/No running recording/);
    });

    test("several requests in one write get one answer each, in their order", async () => {
        const dir = mkdtempSync(join(tmpdir(), "live-rec-"));
        const server = new LiveRecordingServer({
            id: "batch",
            kind: "meeting",
            title: "Batch",
            dir,
            control: new TestControl(),
        });
        let received = "";
        const answered = Promise.withResolvers<void>();
        const socket = await Bun.connect({
            unix: server.current.socket,
            socket: {
                data: (_socket, chunk) => {
                    received += new TextDecoder().decode(chunk);

                    if (received.split("\n").filter(Boolean).length >= 3) {
                        answered.resolve();
                    }
                },
            },
        });
        socket.write(
            '{"jsonrpc":"2.0","id":1,"method":"subscribe"}\n{"jsonrpc":"2.0","id":2,"method":"displays.list"}\r\n{"jsonrpc":"2.0","id":3,"method":"status"}\n'
        );
        await withTimeout(answered.promise, 2_000, new Error("batch replies timed out"));

        const ids = received
            .split("\n")
            .filter(Boolean)
            .map((line) => z.object({ id: z.number() }).parse(SafeJSON.parse(line, { strict: true })).id);
        socket.end();
        server.close();

        expect(ids).toEqual([1, 2, 3]);
    });

    test("an entry whose process is gone is not listed, and a socket nobody listens on counts as gone", async () => {
        const dir = mkdtempSync(join(tmpdir(), "live-rec-"));
        const entry = (id: string, pid: number) =>
            SafeJSON.stringify({
                version: 1,
                id,
                kind: "meeting",
                title: "",
                pid,
                // Now: an entry older than its process reads as a recycled pid.
                startedAt: new Date().toISOString(),
                state: "recording",
                socket: join(dir, `${id}.sock`),
            });
        writeFileSync(join(dir, "gone.json"), entry("gone", 999_999));
        writeFileSync(join(dir, "stale.json"), entry("stale", process.pid));

        expect(listLiveRecordings(dir).map((one) => one.id)).toEqual(["stale"]);
        await expect(RecorderClient.connect("stale", { dir })).rejects.toThrow(/does not answer/);
    });

    test("a socket path too long for macOS falls back to a hash of the id", () => {
        const path = liveSocketPath(`/tmp/${"x".repeat(60)}`, "meeting-2026-11-03_15-00-a-long-meeting-title");

        expect(Buffer.byteLength(path)).toBeLessThanOrEqual(103);
        expect(path).toMatch(/[0-9a-f]{16}\.sock$/);
    });
});

describe("a live entry whose pid a later process took", () => {
    const entry = (startedAt: Date, pidCommand?: string) =>
        liveEntrySchema.parse({
            version: 1,
            id: "recycled",
            kind: "video",
            title: "t",
            pid: process.pid,
            ...(pidCommand ? { pidCommand } : {}),
            startedAt: startedAt.toISOString(),
            state: "recording",
            socket: "/tmp/none.sock",
        });

    test("reads as gone when its process started after the entry, with or without a command", () => {
        const hourAgo = new Date(Date.now() - 3_600_000);
        expect(isLiveEntryAlive(entry(hourAgo))).toBe(false);
        expect(isLiveEntryAlive(entry(hourAgo, readProcessCommand(process.pid) ?? undefined))).toBe(false);
    });

    test("reads as alive when its process started before the entry", () => {
        expect(isLiveEntryAlive(entry(new Date()))).toBe(true);
    });
});

describe("library recording frames", () => {
    /** Two frames per piece, then waits out the piece (or the stop). */
    class PieceRecorder extends FrameRecorder {
        readonly id = "native" as const;
        readonly supports: FrameRecorderSupport = {
            followFocus: false,
            displayId: true,
            motionBoxes: false,
            heartbeat: false,
            liveControl: false,
            parallelCaptures: true,
            audio: false,
            frameSource: false,
            captureBlockers: false,
        };
        readonly framesSeenAtCapture: number[] = [];
        folder = "";

        async available(): Promise<{ ok: true }> {
            return { ok: true };
        }

        async displays(): Promise<DisplayInfo[]> {
            return [{ id: 1, index: 0, name: "left", main: true, widthPt: 64, heightPt: 40, scale: 1 }];
        }

        async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
            const startedAtMs = Date.now();
            this.framesSeenAtCapture.push(readdirSync(join(this.folder, "frames")).length);
            mkdirSync(request.outDir, { recursive: true });
            const frames: CaptureResult["frames"] = [];

            for (const atMs of [0, 10]) {
                const path = join(request.outDir, `keep-${atMs}.png`);
                writeFileSync(path, "png");
                frames.push({ path, atMs, displayId: 1, changePercent: 12.5, reason: atMs === 0 ? "first" : "change" });
            }

            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, request.durationSec * 1000);
                signal?.addEventListener("abort", () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
            return { startedAtMs, frames };
        }
    }

    test("frames stay in the pieces until the stop, then move to frames/ as elapsed-ms names in the manifest", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-lib-frames-"));
        const recorder = new PieceRecorder();
        recorder.folder = join(root, "rec");
        const recording = await startRecording({
            recorder,
            folder: recorder.folder,
            liveDir: join(root, "live"),
            maxDurationSec: 0.5,
            pieceSec: 0.2,
        });
        expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 3_000 })).toBe(true);
        const answer = await recording.stop();
        const files = readdirSync(join(recording.folder, "frames")).sort();
        const manifest = readRecordingManifest(recording.folder)!;

        expect(answer).toMatchObject({ state: "stopped", outcome: "done", frames: files.length });
        expect(recorder.framesSeenAtCapture.every((count) => count === 0)).toBe(true);
        expect(files.length).toBeGreaterThanOrEqual(2);
        expect(files.every((name) => /^\d{8}-d1\.png$/.test(name))).toBe(true);
        expect(manifest.frames.map((frame) => frame.file)).toEqual(files.map((name) => `frames/${name}`));
        expect(manifest.frames[0]).toMatchObject({ displayId: 1, changePercent: 12.5, reason: "first" });
        expect(manifest.frames.map((frame) => frame.atMs)).toEqual(files.map((name) => Number(name.slice(0, 8))));
        expect(existsSync(join(recording.folder, ".pieces"))).toBe(false);
        expect(files.some((name) => name.endsWith(".ocr.json"))).toBe(false);
    });
    test("a rename while it records keeps its title through the recorder's final manifest", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-lib-rename-"));
        const recorder = new PieceRecorder();
        recorder.folder = join(root, "rec");
        const recording = await startRecording({
            recorder,
            folder: recorder.folder,
            liveDir: join(root, "live"),
            maxDurationSec: 30,
            pieceSec: 0.2,
            title: "Start",
        });
        // A marker writes recording.json while it records; a rename needs one.
        await recording.addMarker("first");
        expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 3_000 })).toBe(true);
        renameRecording(recording.folder, "Renamed");
        await recording.addMarker("second");
        await recording.stop();
        expect(readRecordingManifest(recording.folder)?.title).toBe("Renamed");
    });

    test("flush per piece: JPEG frames and their ocr.jsonl rows exist while it records, under wall-clock names", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-lib-piece-"));
        const recorder = new PieceRecorder();
        recorder.folder = join(root, "rec");
        const converted: number[] = [];
        const recording = await startRecording({
            recorder,
            folder: recorder.folder,
            liveDir: join(root, "live"),
            maxDurationSec: 0.5,
            pieceSec: 0.2,
            ocr: { enabled: true, minChars: 5 },
            ocrSink: "jsonl",
            frames: { format: "jpeg", jpegQuality: 0.6, naming: "wall-clock", flush: "piece" },
            deps: {
                convert: async (_source, target, quality) => {
                    converted.push(quality);
                    writeFileSync(target, "jpeg");
                },
                recognize: async () => ({
                    text: "Sprint board",
                    blocks: [{ text: "Sprint board", confidence: 1, bounds: { x: 0, y: 0, width: 1, height: 1 } }],
                }),
            },
        });
        expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 3_000 })).toBe(true);
        await recording.stop();
        const files = readdirSync(join(recording.folder, "frames")).sort();
        const rows = readFileSync(join(recording.folder, "ocr.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => SafeJSON.parse(line, { strict: true }));

        expect(recorder.framesSeenAtCapture.slice(1).every((count) => count > 0)).toBe(true);
        expect(files.every((name) => /^\d{2}-\d{2}-\d{2}-\d{3}-d1\.jpg$/.test(name))).toBe(true);
        expect(converted.every((quality) => quality === 0.6)).toBe(true);
        expect(rows.map((row: { file: string }) => row.file).sort()).toEqual(files.map((name) => `frames/${name}`));
        expect(rows[0]).toMatchObject({ displayId: 1, changePercent: 12.5, text: "Sprint board" });
        expect(readRecordingManifest(recording.folder)!.frames.map((frame) => frame.file)).toEqual(
            files.map((name) => `frames/${name}`)
        );
    });

    test("frames whose OCR failed are counted in the stop answer, not only noted", async () => {
        // The defect: a frame's OCR timed out after 60 s and the recording still said only "done" (review 2026-11-06).
        const root = mkdtempSync(join(tmpdir(), "gt-lib-ocr-fail-"));
        const recorder = new PieceRecorder();
        recorder.folder = join(root, "rec");
        const recording = await startRecording({
            recorder,
            folder: recorder.folder,
            liveDir: join(root, "live"),
            maxDurationSec: 0.5,
            pieceSec: 0.2,
            ocr: { enabled: true, minChars: 5 },
            ocrSink: "jsonl",
            frames: { flush: "piece" },
            deps: {
                recognize: async () => {
                    throw new Error("Request vision.ocr timed out after 60000ms");
                },
            },
        });
        expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 3_000 })).toBe(true);
        const answer = await recording.stop();
        const frames = readdirSync(join(recording.folder, "frames")).length;

        expect(frames).toBeGreaterThan(0);
        expect(answer.ocrFailed).toBe(frames);
        expect(answer.notes?.some((note) => note.startsWith("OCR failed for "))).toBe(true);
    });

    /** Each `running` and `done` of a finalize step, as a subscriber of the recording's socket sees them. */
    async function finalizeSteps(id: string, dir: string) {
        const steps: string[] = [];
        const client = await RecorderClient.connect(id, { dir });
        await client.subscribe(
            (event) => {
                const params = event.params as { step: string; unit: string; message?: string };

                if (params.unit === "steps" && (params.message === "running" || params.message === "done")) {
                    steps.push(`${params.step} ${params.message}`);
                }
            },
            ["progress"]
        );
        return { steps, client };
    }

    test("characterization (finish): captures, then frames, then manifest; a later stop names the same job, or waits for its answer", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-lib-finish-"));
        const recorder = new PieceRecorder();
        recorder.folder = join(root, "rec");
        const liveDir = join(root, "live");
        const recording = await startRecording({ recorder, folder: recorder.folder, liveDir, pieceSec: 0.2 });
        expect(await waitForPath(liveSocketPath(liveDir, recording.id), { timeoutMs: 3_000 })).toBe(true);
        const { steps, client } = await finalizeSteps(recording.id, liveDir);
        // Over the socket: its answer comes after the progress events, in the same stream.
        const answer = await client.stop();
        // Later stops get the same job: without waiting its id, waiting its answer.
        const early = await recording.stop({ wait: false });
        const again = await recording.stop();
        const jobs = await recording.listJobs();
        client.close();

        expect(early).toEqual({ state: "stopping", job: answer.job });
        expect(answer).toEqual({
            state: "stopped",
            outcome: "done",
            job: expect.any(String),
            frames: readdirSync(join(recording.folder, "frames")).length,
            notes: [],
        });
        expect(again).toEqual(answer);
        expect(jobs).toMatchObject([{ id: early.job, kind: "finalize", state: "done" }]);
        expect(steps).toEqual([
            "captures running",
            "captures done",
            "frames running",
            "frames done",
            "manifest running",
            "manifest done",
        ]);
        expect(listLiveRecordings(liveDir)).toEqual([]);
    });

    test("characterization (finish): a failed frames step fails the stop, skips the manifest and still closes the socket", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-lib-finish-fail-"));
        const recorder = new PieceRecorder();
        recorder.folder = join(root, "rec");
        const liveDir = join(root, "live");
        const recording = await startRecording({
            recorder,
            folder: recorder.folder,
            liveDir,
            pieceSec: 0.2,
            frames: { format: "jpeg", jpegQuality: 0.6, naming: "elapsed", flush: "finish" },
            deps: {
                convert: async () => {
                    throw new Error("sips failed: disk full");
                },
            },
        });
        expect(await waitForPath(liveSocketPath(liveDir, recording.id), { timeoutMs: 3_000 })).toBe(true);
        const { steps, client } = await finalizeSteps(recording.id, liveDir);
        const failed = await client.stop().catch((error: unknown) => error);
        const jobs = await recording.listJobs();
        client.close();

        expect(failed).toBeInstanceOf(Error);
        expect((failed as Error).message).toContain("disk full");
        expect(jobs).toMatchObject([
            { kind: "finalize", state: "failed", error: expect.stringContaining("disk full") },
        ]);
        expect(steps).toEqual(["captures running", "captures done", "frames running"]);
        expect(listLiveRecordings(liveDir)).toEqual([]);
    });
});

describe("frame output", () => {
    test("a JPEG conversion that hangs ends at its deadline with the reason, instead of holding the recording", async () => {
        const run = bounded.boundedCommand;
        const commands: string[][] = [];
        // A sleep stands in for a sips that never returns; the runner's deadline and group kill stay real.
        const hung = spyOn(bounded, "boundedCommand").mockImplementation((options) => {
            commands.push(options.command);
            return run({ ...options, command: ["sleep", "5"] });
        });
        const startedAt = Date.now();

        try {
            await expect(sipsJpegWithin(300)("frame.png", "frame.jpg", 0.75)).rejects.toThrow(
                "sips did not end within 0.3 s for frame.png"
            );
            expect(Date.now() - startedAt).toBeLessThan(3_000);
            expect(commands).toEqual([
                ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "75", "frame.png", "--out", "frame.jpg"],
            ]);
        } finally {
            hung.mockRestore();
        }
    });

    const frameIn = (dir: string) => {
        const path = join(dir, "keep.png");
        writeFileSync(path, "png");
        return { path, atMs: 0, displayId: 2, changePercent: 3, reason: "change" };
    };

    test("a kept frame passes the live tile choice to its recognizer", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-frame-tiles-"));
        const choices: unknown[] = [];
        const output = new FrameOutput({
            folder: dir,
            naming: "elapsed",
            format: { kind: "original" },
            ocr: {
                settings: () => ({
                    enabled: true,
                    languages: ["en-US"],
                    minChars: 0,
                    ...OCR_READ_DEFAULTS,
                    read: "tiles",
                }),
                sink: { write: () => {} },
                recognize: async (_image, _languages, options) => {
                    choices.push(options);
                    return { text: "", blocks: [] };
                },
            },
        });
        await output.keep(frameIn(dir), { atMs: 1000, originMs: 0, displayId: 2 });
        expect(choices).toEqual([{ read: "tiles" }]);
    });

    test("a sidecar is written only for a read with minChars or more; OCR off still gives the jsonl sink a row", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-frame-out-"));
        let enabled = true;
        const recognize = async () => ({ text: "abc", blocks: [] });
        const sidecar = new FrameOutput({
            folder: dir,
            naming: "elapsed",
            format: { kind: "original" },
            ocr: {
                settings: () => ({ enabled, languages: ["en-US"], minChars: 4, ...OCR_READ_DEFAULTS }),
                sink: new SidecarOcrSink(),
                recognize,
            },
        });
        const kept = await sidecar.keep(frameIn(dir), { atMs: 5_000, originMs: 1_000, displayId: 2 });

        expect(kept).toMatchObject({
            file: "frames/00004000-d2.png",
            elapsedMs: 4_000,
            bytes: 3,
            read: { text: "abc" },
        });
        expect(existsSync(`${kept.path}.ocr.json`)).toBe(false);

        const jsonl = new FrameOutput({
            folder: dir,
            naming: "elapsed",
            format: { kind: "original" },
            ocr: {
                settings: () => ({ enabled, languages: ["en-US"], minChars: 0, ...OCR_READ_DEFAULTS }),
                sink: ocrSinkFor("jsonl", dir),
                recognize,
            },
        });
        enabled = false;
        const quiet = await jsonl.keep(frameIn(dir), { atMs: 6_000, originMs: 1_000, displayId: 2 });

        expect(quiet.read).toBeUndefined();
        expect(SafeJSON.parse(readFileSync(join(dir, "ocr.jsonl"), "utf8"), { strict: true })).toEqual({
            file: "frames/00005000-d2.png",
            at: new Date(6_000).toISOString(),
            displayId: 2,
            changePercent: 3,
            reason: "change",
            text: "",
            blocks: [],
        });
    });

    test("kept frames, their frames folder and the OCR file are owner-only, an older 0755 folder included", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-frame-out-"));
        mkdirSync(join(dir, "frames"), { mode: 0o755 });
        chmodSync(join(dir, "frames"), 0o755);
        const output = new FrameOutput({
            folder: dir,
            naming: "elapsed",
            format: { kind: "original" },
            ocr: {
                settings: () => ({ enabled: true, languages: ["en-US"], minChars: 0, ...OCR_READ_DEFAULTS }),
                sink: ocrSinkFor("jsonl", dir),
                recognize: async () => ({ text: "abc", blocks: [] }),
            },
        });
        const kept = await output.keep(frameIn(dir), { atMs: 5_000, originMs: 1_000, displayId: 2 });

        expect(statSync(join(dir, "frames")).mode & 0o777).toBe(0o700);
        expect(statSync(kept.path).mode & 0o777).toBe(0o600);
        expect(statSync(join(dir, "ocr.jsonl")).mode & 0o777).toBe(0o600);
    });

    test("two frames of one display in the same millisecond keep two files, the second named a millisecond later", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-frame-out-"));
        const rows: string[] = [];
        const output = new FrameOutput({
            folder: dir,
            naming: "wall-clock",
            format: { kind: "jpeg", quality: 0.8 },
            convert: async (source, target) => {
                await Bun.sleep(5);
                writeFileSync(target, readFileSync(source));
            },
            ocr: {
                settings: () => ({ enabled: false, languages: [], minChars: 0, ...OCR_READ_DEFAULTS }),
                sink: { write: (row) => rows.push(row.file) },
            },
        });
        const atMs = new Date(2026, 10, 4, 23, 33, 16, 102).getTime();
        const [first, second] = await Promise.all([
            output.keep(frameIn(dir), { atMs, originMs: atMs, displayId: 4 }),
            output.keep(frameIn(dir), { atMs, originMs: atMs, displayId: 4 }),
        ]);

        expect([first.file, second.file]).toEqual(["frames/23-33-16-102-d4.jpg", "frames/23-33-16-103-d4.jpg"]);
        expect(readdirSync(output.framesDir).sort()).toEqual(["23-33-16-102-d4.jpg", "23-33-16-103-d4.jpg"]);
        expect(rows).toEqual([first.file, second.file]);
        expect(second.at.getTime()).toBe(atMs);
    });
});

/** A PNG holding only its signature, the IHDR chunk with this size, and IEND: enough for a header read of its size. */
function pngHeader(width: number, height: number): Buffer {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "ascii");
    ihdr.writeUInt32BE(width, 8);
    ihdr.writeUInt32BE(height, 12);
    ihdr.writeUInt8(8, 16);
    const iend = Buffer.alloc(12);
    iend.write("IEND", 4, "ascii");
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, iend]);
}

/** A Vision block at a pixel rectangle of a 1000×500 frame (normalized, bottom-left origin, as Vision reports it). */
function blockAt(text: string, x: number, y: number, width: number, height: number) {
    return {
        text,
        confidence: 1,
        bounds: { x: x / 1000, y: 1 - (y + height) / 500, width: width / 1000, height: height / 500 },
    };
}

describe("OCR read savings: which kept frames are read", () => {
    const size = () => ({ width: 1000, height: 500 });
    const previous = [blockAt("Agenda", 100, 50, 200, 20)];
    const on = { threshold: 1, skipTextless: true, region: "frame" } as const;

    test("a frame without a previous read, without motion facts, or not a change is read whole", () => {
        const change = { changePercent: 0.2, reason: "change", motionBoxes: [[600, 300, 40, 40]] as MotionBox[] };

        expect(planRead({ frame: change, settings: on, previous: undefined, size })).toEqual({ kind: "frame" });
        expect(
            planRead({ frame: { ...change, motionBoxes: undefined }, settings: on, previous, size }),
            "a streamed frame has no change percent: it is never skipped"
        ).toEqual({ kind: "frame" });
        expect(planRead({ frame: { ...change, reason: "first" }, settings: on, previous, size })).toEqual({
            kind: "frame",
        });
        expect(planRead({ frame: { ...change, reason: "display-switch" }, settings: on, previous, size })).toEqual({
            kind: "frame",
        });
    });

    test("a change below the OCR threshold skips; the default threshold 0 never does", () => {
        const frame = { changePercent: 0.5, reason: "change", motionBoxes: [[100, 50, 16, 16]] as MotionBox[] };

        expect(planRead({ frame, settings: on, previous, size })).toEqual({ kind: "skip", reason: "below-threshold" });
        expect(
            planRead({ frame: { ...frame, reason: "heartbeat", motionBoxes: [] }, settings: on, previous, size })
        ).toEqual({
            kind: "skip",
            reason: "below-threshold",
        });
        expect(planRead({ frame, settings: OCR_READ_DEFAULTS, previous, size })).toEqual({ kind: "frame" });
    });

    test("only a changed area with no text before is checked, padded and inside the frame", () => {
        const at = (motionBoxes: MotionBox[]) => ({ changePercent: 3, reason: "change", motionBoxes });

        expect(planRead({ frame: at([[600, 300, 40, 40]]), settings: on, previous, size })).toEqual({
            kind: "area",
            areas: [{ x: 576, y: 276, width: 88, height: 88 }],
            checkTextless: true,
            readArea: false,
        });
        expect(planRead({ frame: at([[980, 490, 16, 16]]), settings: on, previous, size })).toEqual({
            kind: "area",
            areas: [{ x: 956, y: 466, width: 44, height: 34 }],
            checkTextless: true,
            readArea: false,
        });
        expect(planRead({ frame: at([[250, 60, 16, 16]]), settings: on, previous, size }), "text was there").toEqual({
            kind: "frame",
        });
        expect(planRead({ frame: at([[0, 0, 800, 400]]), settings: on, previous, size }), "most of the frame").toEqual({
            kind: "frame",
        });
        expect(
            planRead({ frame: at([[600, 300, 40, 40]]), settings: { ...on, skipTextless: false }, previous, size })
        ).toEqual({
            kind: "frame",
        });
    });

    test("a skipped frame keeps the previous text of its display and says why in its row", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-frame-skip-"));
        const rows: OcrRow[] = [];
        const calls: string[] = [];
        let cropText = "";
        const output = new FrameOutput({
            folder: dir,
            naming: "elapsed",
            format: { kind: "original" },
            crop: async (_source, target, box) => {
                calls.push(`crop ${box.x},${box.y},${box.width}x${box.height}`);
                writeFileSync(target, pngHeader(box.width, box.height));
            },
            ocr: {
                settings: () => ({ enabled: true, languages: ["en-US"], minChars: 0, ...on }),
                sink: { write: (row) => rows.push(row) },
                recognize: async (image, _languages, options) => {
                    const crop = image.includes("gt-ocr-crop-");
                    calls.push(`${crop ? "crop" : "frame"} read ${options?.level ?? "accurate"}`);
                    return crop
                        ? { text: cropText, blocks: cropText ? [blockAt(cropText, 0, 0, 10, 10)] : [] }
                        : {
                              text: `Agenda ${calls.length}`,
                              blocks: [blockAt(`Agenda ${calls.length}`, 100, 50, 200, 20)],
                          };
                },
            },
        });
        let n = 0;
        const keep = (frame: Omit<CapturedFrame, "path" | "atMs">, displayId = 2) => {
            const path = join(dir, `in-${++n}.png`);
            writeFileSync(path, pngHeader(1000, 500));
            return output.keep({ path, atMs: 0, ...frame }, { atMs: 1_000 * n, originMs: 0, displayId });
        };

        await keep({ changePercent: 100, reason: "first", motionBoxes: [] });
        const small = await keep({ changePercent: 0.4, reason: "change", motionBoxes: [[100, 50, 16, 16]] });
        await keep({ changePercent: 4, reason: "change", motionBoxes: [[600, 300, 40, 40]] });
        cropText = "New";
        await keep({ changePercent: 4, reason: "change", motionBoxes: [[600, 300, 40, 40]] });
        await keep({ changePercent: 0.4, reason: "change", motionBoxes: [[100, 50, 16, 16]] }, 4);

        expect(calls).toEqual([
            "frame read accurate",
            "crop 576,276,88x88",
            "crop read fast",
            "crop 576,276,88x88",
            "crop read fast",
            "frame read accurate",
            "frame read accurate",
        ]);
        expect(rows.map((row) => [row.displayId, row.text, row.skipped])).toEqual([
            [2, "Agenda 1", undefined],
            [2, "Agenda 1", "below-threshold"],
            [2, "Agenda 1", "no-text"],
            [2, "Agenda 6", undefined],
            [4, "Agenda 7", undefined],
        ]);
        expect(rows[1]?.blocks).toEqual(rows[0]?.blocks ?? []);
        expect(small.read?.text).toBe("Agenda 1");
        expect(readdirSync(tmpdir()).filter((name) => name.startsWith(`gt-ocr-crop-${process.pid}-`))).toEqual([]);
    });

    test("scattered changes stay apart areas, overlapping ones join, and at most four are read", () => {
        // Two corners of the frame: their joined box would be the whole frame, the two areas are under 1% of it.
        const corners = changedAreas({
            boxes: [
                [0, 0, 16, 16],
                [976, 476, 16, 16],
            ],
            previous: [],
            size: size(),
        });

        expect(corners).toEqual([
            { x: 0, y: 0, width: 40, height: 40 },
            { x: 952, y: 452, width: 48, height: 48 },
        ]);
        expect(
            planRead({
                frame: {
                    changePercent: 3,
                    reason: "change",
                    motionBoxes: [
                        [0, 0, 16, 16],
                        [976, 476, 16, 16],
                    ],
                },
                settings: { threshold: 0, skipTextless: false, region: "changed" },
                previous,
                size,
            })
        ).toEqual({ kind: "area", areas: corners, checkTextless: false, readArea: true });
        expect(
            changedAreas({
                boxes: [
                    [100, 100, 16, 16],
                    [130, 100, 16, 16],
                ],
                previous: [],
                size: size(),
            })
        ).toEqual([{ x: 76, y: 76, width: 94, height: 64 }]);

        const six = changedAreas({
            boxes: [0, 1, 2, 3, 4, 5].map((index): MotionBox => [index * 160, 200, 16, 16]),
            previous: [],
            size: size(),
        });

        expect(six).toHaveLength(4);
        expect(six.reduce((sum, box) => sum + box.width * box.height, 0)).toBeLessThan(0.5 * 1000 * 500);
    });

    test("a read of a crop moves its blocks into the whole frame's coordinates", () => {
        const moved = blockInFrame(
            { text: "New", confidence: 1, bounds: { x: 0.25, y: 0.5, width: 0.5, height: 0.2 } },
            { x: 500, y: 200, width: 200, height: 100 },
            { width: 1000, height: 500 }
        );

        expect(pixelBox(moved.bounds, { width: 1000, height: 500 })).toEqual({
            x: 550,
            y: 230,
            width: 100,
            height: 20,
        });
    });

    test("an area read replaces the lines inside the area, keeps the rest, and drops cut-off copies at its edge", () => {
        const previous = {
            text: "Agenda\nOld\nEdge",
            blocks: [
                blockAt("Agenda", 100, 50, 200, 20),
                blockAt("Old", 550, 230, 100, 20),
                blockAt("Edge", 640, 270, 200, 20),
            ],
        };
        // The crop at (500, 200), 200×100: "New" where "Old" was, and "Edg", the cut-off left part of "Edge".
        const read = {
            text: "New\nEdg",
            blocks: [
                { text: "New", confidence: 1, bounds: { x: 0.25, y: 0.5, width: 0.5, height: 0.2 } },
                { text: "Edg", confidence: 1, bounds: { x: 0.7, y: 0.1, width: 0.3, height: 0.2 } },
            ],
        };
        const merged = mergeAreaRead({
            previous,
            area: { x: 500, y: 200, width: 200, height: 100 },
            read,
            size: { width: 1000, height: 500 },
        });

        expect(merged.text).toBe("Agenda\nNew\nEdge");
        expect(merged.blocks.map((block) => pixelBox(block.bounds, { width: 1000, height: 500 }))).toEqual([
            { x: 100, y: 50, width: 200, height: 20 },
            { x: 550, y: 230, width: 100, height: 20 },
            { x: 640, y: 270, width: 200, height: 20 },
        ]);
        expect(
            mergeAreaRead({ previous, area: { x: 0, y: 400, width: 100, height: 100 }, read, size: size() }).text
        ).toBe("Agenda\nOld\nEdge\nNew\nEdg");
    });

    test("with region changed, an area that touches a line grows to hold the whole line and is read alone", async () => {
        const changed = { threshold: 0, skipTextless: false, region: "changed" } as const;

        expect(
            planRead({
                frame: { changePercent: 3, reason: "change", motionBoxes: [[250, 60, 16, 16]] },
                settings: changed,
                previous,
                size,
            })
        ).toEqual({
            kind: "area",
            areas: [{ x: 100, y: 36, width: 200, height: 64 }],
            checkTextless: false,
            readArea: true,
        });

        const dir = mkdtempSync(join(tmpdir(), "gt-frame-area-"));
        const rows: OcrRow[] = [];
        const calls: string[] = [];
        const output = new FrameOutput({
            folder: dir,
            naming: "elapsed",
            format: { kind: "original" },
            crop: async (_source, target, box) => {
                calls.push(`crop ${box.x},${box.y},${box.width}x${box.height}`);
                writeFileSync(target, pngHeader(box.width, box.height));
            },
            ocr: {
                settings: () => ({ enabled: true, languages: ["en-US"], minChars: 0, ...changed }),
                sink: { write: (row) => rows.push(row) },
                recognize: async (image, _languages, options) => {
                    const crop = image.includes("gt-ocr-crop-");
                    calls.push(`${crop ? "crop" : "frame"} read fallback ${options?.fastFallback ?? true}`);
                    // The crop's own coordinates: "Agenda 2" fills its middle, as the whole line did in the frame.
                    return crop
                        ? {
                              text: "Agenda 2",
                              blocks: [
                                  {
                                      text: "Agenda 2",
                                      confidence: 1,
                                      bounds: { x: 0, y: 30 / 64, width: 1, height: 20 / 64 },
                                  },
                              ],
                          }
                        : {
                              text: "Agenda\nClock",
                              blocks: [blockAt("Agenda", 100, 50, 200, 20), blockAt("Clock", 900, 10, 80, 20)],
                          };
                },
            },
        });
        let n = 0;
        const keep = (frame: Omit<CapturedFrame, "path" | "atMs">) => {
            const path = join(dir, `in-${++n}.png`);
            writeFileSync(path, pngHeader(1000, 500));
            return output.keep({ path, atMs: 0, ...frame }, { atMs: 1_000 * n, originMs: 0, displayId: 2 });
        };

        await keep({ changePercent: 100, reason: "first", motionBoxes: [] });
        await keep({ changePercent: 3, reason: "change", motionBoxes: [[250, 60, 16, 16]] });
        await keep({ changePercent: 60, reason: "change", motionBoxes: [[0, 0, 1000, 500]] });

        expect(calls).toEqual([
            "frame read fallback true",
            "crop 100,36,200x64",
            "crop read fallback false",
            "frame read fallback true",
        ]);
        expect(rows.map((row) => [row.text, row.regions])).toEqual([
            ["Agenda\nClock", undefined],
            ["Agenda 2\nClock", [[100, 36, 200, 64]]],
            ["Agenda\nClock", undefined],
        ]);
        expect(pixelBox(rows[1]?.blocks[0]?.bounds ?? { x: 0, y: 0, width: 0, height: 0 }, size())).toEqual({
            x: 100,
            y: 50,
            width: 200,
            height: 20,
        });
    });

    test("with the default settings every kept frame is read whole and no row says skipped", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-frame-skip-"));
        const rows: OcrRow[] = [];
        let reads = 0;
        const output = new FrameOutput({
            folder: dir,
            naming: "elapsed",
            format: { kind: "original" },
            crop: async () => {
                throw new Error("no crop with the defaults");
            },
            ocr: {
                settings: () => ({ enabled: true, languages: ["en-US"], minChars: 0, ...OCR_READ_DEFAULTS }),
                sink: { write: (row) => rows.push(row) },
                recognize: async () => ({ text: `read ${++reads}`, blocks: [] }),
            },
        });

        for (const [index, frame] of [
            { changePercent: 100, reason: "first", motionBoxes: [] as MotionBox[] },
            { changePercent: 0.1, reason: "change", motionBoxes: [[600, 300, 40, 40]] as MotionBox[] },
            { changePercent: 0, reason: "heartbeat", motionBoxes: [] as MotionBox[] },
        ].entries()) {
            const path = join(dir, `in-${index}.png`);
            writeFileSync(path, pngHeader(1000, 500));
            await output.keep({ path, atMs: 0, ...frame }, { atMs: 1_000 * (index + 1), originMs: 0, displayId: 2 });
        }

        expect(rows.map((row) => row.text)).toEqual(["read 1", "read 2", "read 3"]);
        expect(rows.every((row) => !("skipped" in row))).toBe(true);
    });
});

/** The structure of a JSON value: each leaf is its type name, an array is the shape of its first item. */
function shapeOf(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.length > 0 ? [shapeOf(value[0])] : [];
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shapeOf(item)]));
    }

    return value === null ? "null" : typeof value;
}

describe("characterization: what a library recording asks its recorder for", () => {
    const left: DisplayInfo = { id: 1, index: 0, name: "left", main: true, widthPt: 64, heightPt: 40, scale: 1 };
    const right: DisplayInfo = { id: 4, index: 1, name: "right", main: false, widthPt: 64, heightPt: 40, scale: 1 };

    /** Each capture: `frames` (two frames) or `empty`, then it waits out its piece or the abort. */
    class ScriptRecorder extends FrameRecorder {
        readonly id = "native" as const;
        readonly requests: CaptureRequest[] = [];
        readonly commands: string[] = [];
        started = Promise.withResolvers<void>();
        /** The live mute command throws. */
        muteFails = false;
        /** Only an unmute fails, on every capture. */
        unmuteFails = false;
        /** The live mute and microphone commands wait for this before they answer. */
        soundGate?: Promise<void>;
        /** The live mute command of this display's capture throws. */
        muteFailsOn?: number;
        /** The device list throws. */
        devicesFail = false;
        /** The live switch throws this. */
        switchFails?: Error;
        /** The live switch waits for this before it answers. */
        switchGate?: Promise<void>;
        private readonly waiters: Array<{ count: number; resolve: () => void }> = [];
        private readonly running = new Map<() => void, number>();

        /** Ends every running capture (or those of one display) as if its piece had run out. */
        finishAll(displayId?: number): void {
            for (const [finish, display] of this.running) {
                if (displayId === undefined || display === displayId) {
                    finish();
                }
            }
        }

        constructor(
            private readonly script: {
                step?: "frames" | "empty";
                audio?: boolean;
                liveSettings?: boolean;
                /** The live channel also mutes and switches the microphone. */
                liveAudio?: boolean;
                /** False: the capture offers no live channel. */
                live?: boolean;
                /** Each capture announces its frame as it lands (`onFrame`). */
                stream?: boolean;
            } = {}
        ) {
            super();
        }

        /** Resolves once `count` captures have started (and offered their live channel). */
        waitFor(count: number): Promise<void> {
            if (this.requests.length >= count) {
                return Promise.resolve();
            }

            const waiter = Promise.withResolvers<void>();
            this.waiters.push({ count, resolve: waiter.resolve });
            return withTimeout(waiter.promise, 3_000);
        }

        override async audioDevices() {
            if (this.devicesFail) {
                throw new Error("ax-tool audio-devices exited 1");
            }

            return {
                inputs: [
                    { id: "built-in-mic", name: "Built-in Microphone", channels: 1, default: true },
                    { id: "desk-mic", name: "Desk Mic", channels: 1, default: false },
                ],
                outputs: [],
            };
        }

        get supports(): FrameRecorderSupport {
            return {
                followFocus: false,
                displayId: true,
                motionBoxes: false,
                heartbeat: false,
                liveControl: true,
                parallelCaptures: true,
                audio: this.script.audio === true,
                frameSource: false,
                captureBlockers: false,
            };
        }

        async available(): Promise<{ ok: true }> {
            return { ok: true };
        }

        async displays(): Promise<DisplayInfo[]> {
            return [left, right];
        }

        async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
            this.requests.push(request);
            const startedAtMs = Date.now();
            const displayId = request.target.kind === "display" ? request.target.displayId : 0;

            if (this.script.live !== false) {
                request.hooks?.onLive?.({
                    switchDisplay: async (id) => {
                        await this.switchGate;

                        if (this.switchFails) {
                            throw this.switchFails;
                        }

                        this.commands.push(`switch ${id}`);
                    },
                    pause: () => this.commands.push(`pause ${displayId}`),
                    resume: () => this.commands.push(`resume ${displayId}`),
                    ...(this.script.liveSettings
                        ? {
                              setRates: async (active: number, idle: number) => {
                                  this.commands.push(`rates ${displayId} ${active} ${idle}`);
                              },
                              setThreshold: async (percent: number) => {
                                  this.commands.push(`threshold ${displayId} ${percent}`);
                              },
                              setMaxLongSide: async (px: number) => {
                                  this.commands.push(`long side ${displayId} ${px}`);
                              },
                          }
                        : {}),
                    ...(this.script.liveAudio
                        ? {
                              mute: async (source: string, muted: boolean) => {
                                  await this.soundGate;

                                  if (
                                      this.muteFails ||
                                      this.muteFailsOn === displayId ||
                                      (!muted && this.unmuteFails)
                                  ) {
                                      throw new Error("the capture did not take the mute");
                                  }

                                  this.commands.push(`${muted ? "mute" : "unmute"} ${displayId} ${source}`);
                              },
                              setMic: async (deviceId: string) => {
                                  await this.soundGate;
                                  this.commands.push(`mic ${displayId} ${deviceId}`);
                              },
                          }
                        : {}),
                });
            }

            this.started.resolve();

            for (const waiter of this.waiters.filter((one) => one.count <= this.requests.length)) {
                this.waiters.splice(this.waiters.indexOf(waiter), 1);
                waiter.resolve();
            }
            mkdirSync(request.outDir, { recursive: true });
            const frames: CaptureResult["frames"] = [];

            if (this.script.step !== "empty") {
                const path = join(request.outDir, "keep-0.png");
                writeFileSync(path, "png");
                frames.push({ path, atMs: 0, displayId, changePercent: 5, reason: "first" });

                if (this.script.stream) {
                    request.hooks?.onFrame?.(frames[0]!);
                }
            }

            await new Promise<void>((resolve) => {
                const finish = () => {
                    clearTimeout(timer);
                    this.running.delete(finish);
                    resolve();
                };
                const timer = setTimeout(finish, request.durationSec * 1000);
                this.running.set(finish, displayId);
                signal?.addEventListener("abort", finish);
            });
            return { startedAtMs, frames };
        }
    }

    const start = (recorder: ScriptRecorder, options: Partial<Parameters<typeof startRecording>[0]> = {}) => {
        const root = mkdtempSync(join(tmpdir(), "gt-lib-char-"));
        return startRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            maxDurationSec: 30,
            pieceSec: 5,
            ...options,
        } as Parameters<typeof startRecording>[0] & { recorder: FrameRecorder });
    };

    test("stage 2: main, all, ids (deduplicated), an index, an unknown id, and follow-focus refused without the recorder's support", async () => {
        const shown = async (displays: "all" | "main" | number[]) => {
            const recording = await start(new ScriptRecorder(), { displays });
            const status = await recording.status();
            await recording.stop();
            return status.displays.map((one) => one.id);
        };

        expect(await shown("main")).toEqual([1]);
        expect(await shown("all")).toEqual([1, 4]);
        expect(await shown([4, 4])).toEqual([4]);
        await expect(start(new ScriptRecorder(), { displays: [99] })).rejects.toMatchObject({
            code: RPC_ERRORS.unknownDisplay,
        });

        const recording = await start(new ScriptRecorder());
        expect((await recording.setDisplayMode(1)).chosen).toEqual([4]);
        // Follow-focus is one capture that follows the focus; a recorder that cannot leaves the choice as it was.
        await expect(recording.setDisplayMode("follow-focus")).rejects.toMatchObject({ code: RPC_ERRORS.unsupported });
        expect((await recording.status()).displays.map((one) => one.id)).toEqual([4]);
        expect((await recording.setDisplayMode("main")).chosen).toEqual([1]);
        await recording.stop();
    });

    test("stage 3: one capture per display per piece, the sound on every capture, numbered outDirs, the piece cut to the time left", async () => {
        const recorder = new ScriptRecorder({ audio: true });
        const recording = await start(recorder, {
            displays: "all",
            audio: { mic: true },
            maxDurationSec: 30,
            pieceSec: 0.4,
        });
        // The second piece's first capture ends the test, not the longest time: at 0.5 s a slow runner (CI) reached
        // that time during the first piece, and no second one came.
        await recorder.waitFor(3);
        await recording.stop();
        expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 5_000 })).toBe(true);
        const shape = recorder.requests.map((request) => ({
            target: request.target,
            outDir: request.outDir.split("/").slice(-2).join("/"),
            audio: request.audio,
            durationSec: request.durationSec,
        }));

        expect(shape.slice(0, 2)).toEqual([
            {
                target: { kind: "display", displayId: 1 },
                outDir: ".pieces/d1-1",
                audio: { sources: ["mic"] },
                durationSec: 0.4,
            },
            {
                target: { kind: "display", displayId: 4 },
                outDir: ".pieces/d4-2",
                audio: { sources: ["mic"] },
                durationSec: 0.4,
            },
        ]);
        expect(shape[2]).toMatchObject({ outDir: ".pieces/d1-3", durationSec: 0.4 });
    });

    test("stage 3: three pieces in a row without a frame end the recording with a warning", async () => {
        const recorder = new ScriptRecorder({ step: "empty" });
        const recording = await start(recorder, { maxDurationSec: 30, pieceSec: 0.05 });
        expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 5_000 })).toBe(true);
        const answer = await recording.stop();

        expect(recorder.requests).toHaveLength(3);
        expect(answer.notes).toContain("three captures in a row recorded nothing; the recording ends");
    });

    test("stage 4: settings change live through every capture, else restart; heartbeat always restarts; pause and resume go live", async () => {
        const live = new ScriptRecorder({ liveSettings: true });
        const recording = await start(live, { displays: "all" });
        await live.started.promise;
        await Bun.sleep(20);

        expect(await recording.setSettings({ activeFps: 3, idleFps: 1, threshold: 4 })).toMatchObject({
            applied: "live",
        });
        expect((await recording.setSettings({ ocr: { minChars: 3 } })).applied).toBe("live");
        expect(await recording.pause()).toEqual({ state: "paused" });
        expect(await recording.resume()).toEqual({ state: "recording" });
        expect(live.commands.sort()).toEqual(
            [
                "rates 1 3 1",
                "rates 4 3 1",
                "threshold 1 4",
                "threshold 4 4",
                "pause 1",
                "pause 4",
                "resume 1",
                "resume 4",
            ].sort()
        );
        expect((await recording.setSettings({ heartbeatSec: 5 })).applied).toBe("restart");
        await recording.stop();

        const plain = new ScriptRecorder();
        const restarted = await start(plain, { displays: "main" });
        await plain.started.promise;
        plain.started = Promise.withResolvers<void>();
        expect((await restarted.setSettings({ activeFps: 3 })).applied).toBe("restart");
        await plain.started.promise;
        await restarted.stop();
        expect(plain.requests.map((request) => request.activeFps)).toEqual([2, 3]);
    });

    test("stage 5 (displays): add, remove and mode restart over the chosen ids, the last display stays, and a live switch moves the running capture", async () => {
        const recorder = new ScriptRecorder();
        const recording = await start(recorder, { displays: "main" });
        await recorder.waitFor(1);

        expect(await recording.listDisplays()).toEqual([
            { ...left, recorded: true },
            { ...right, recorded: false },
        ]);
        expect(await recording.addDisplay(4)).toEqual({ mode: "all", chosen: [1, 4], applied: "restart" });
        await recorder.waitFor(3);
        expect((await recording.status()).displays).toEqual([
            { id: 1, name: "left" },
            { id: 4, name: "right" },
        ]);
        expect(await recording.removeDisplay(1)).toEqual({ mode: "all", chosen: [4], applied: "restart" });
        await recorder.waitFor(4);
        await expect(recording.removeDisplay(4)).rejects.toMatchObject({ code: RPC_ERRORS.lastDisplay });
        await expect(recording.addDisplay(99)).rejects.toMatchObject({ code: RPC_ERRORS.unknownDisplay });
        expect(await recording.switchDisplay(1)).toEqual({ mode: "all", chosen: [1], applied: "live" });
        expect((await recording.status()).displays).toEqual([{ id: 1, name: "left" }]);
        expect(await recording.listDisplays()).toEqual([
            { ...left, recorded: true },
            { ...right, recorded: false },
        ]);
        await recording.stop();

        expect(recorder.commands).toEqual(["switch 1"]);
        expect(recorder.requests.map((request) => request.target)).toEqual([
            { kind: "display", displayId: 1 },
            { kind: "display", displayId: 1 },
            { kind: "display", displayId: 4 },
            { kind: "display", displayId: 4 },
        ]);
    });

    test("stage 6 (sound): a mute and an unmute go live to every capture, an unrecorded source is refused as unsupported, and a microphone switch goes live or restarts", async () => {
        const recorder = new ScriptRecorder({ audio: true, liveAudio: true });
        const recording = await start(recorder, { displays: "all", audio: { mic: true } });
        await recorder.waitFor(2);

        expect(await recording.muteAudio("mic", true)).toMatchObject({
            sources: ["mic"],
            muted: { mic: true, system: false },
        });
        await expect(recording.muteAudio("system", true)).rejects.toMatchObject({ code: RPC_ERRORS.unsupported });
        expect(await recording.setAudioInput("desk-mic")).toMatchObject({ micDevice: "desk-mic" });
        expect(recorder.commands.sort()).toEqual(["mic 1 desk-mic", "mic 4 desk-mic", "mute 1 mic", "mute 4 mic"]);
        expect(await recording.muteAudio("mic", false)).toMatchObject({ muted: { mic: false, system: false } });
        await Bun.sleep(50);
        await recording.stop();

        // Both captures still hold the microphone they were muted on, so the unmute restarts neither.
        expect(recorder.commands.slice(4).sort()).toEqual(["unmute 1 mic", "unmute 4 mic"]);
        expect(recorder.requests.map((request) => request.audio)).toEqual([{ sources: ["mic"] }, { sources: ["mic"] }]);

        const plain = new ScriptRecorder({ audio: true });
        const restarted = await start(plain, { displays: "main", audio: { mic: true } });
        await plain.waitFor(1);
        expect(await restarted.setAudioInput("desk-mic")).toMatchObject({ micDevice: "desk-mic" });
        await plain.waitFor(2);
        await restarted.stop();
        expect(plain.requests.map((request) => request.audio?.micDeviceId)).toEqual([undefined, "desk-mic"]);
    });

    test("sound: an unknown microphone is refused, a failed device list is unsupported, an unmute of a source that is not muted restarts nothing, and a failed live mute changes nothing", async () => {
        const recorder = new ScriptRecorder({ audio: true, liveAudio: true });
        const recording = await start(recorder, { displays: "all", audio: { mic: true } });
        await recorder.waitFor(2);

        await expect(recording.setAudioInput("nope")).rejects.toMatchObject({ code: RPC_ERRORS.unknownDevice });
        expect(await recording.muteAudio("mic", false)).toMatchObject({ muted: { mic: false, system: false } });
        recorder.muteFails = true;
        await expect(recording.muteAudio("mic", true)).rejects.toMatchObject({ code: RPC_ERRORS.internal });
        expect((await recording.getSettings()).audio.muted.mic).toBe(false);
        recorder.devicesFail = true;
        await expect(recording.listAudioDevices()).rejects.toMatchObject({ code: RPC_ERRORS.unsupported });
        await Bun.sleep(50);
        expect(recorder.requests).toHaveLength(2);
        await recording.stop();
    });

    test("sound: an unmute that the captures refuse restarts them, so each new one records the source", async () => {
        const recorder = new ScriptRecorder({ audio: true, liveAudio: true });
        const recording = await start(recorder, { displays: "all", audio: { mic: true } });
        await recorder.waitFor(2);

        await recording.muteAudio("mic", true);
        recorder.unmuteFails = true;
        expect(await recording.muteAudio("mic", false)).toMatchObject({ muted: { mic: false, system: false } });
        await recorder.waitFor(4);
        await recording.stop();

        expect(recorder.requests.slice(2).map((request) => request.audio)).toEqual([
            { sources: ["mic"] },
            { sources: ["mic"] },
        ]);
    });

    test("sound: a capture that started while a mute was out restarts without the source", async () => {
        const recorder = new ScriptRecorder({ audio: true, liveAudio: true });
        const recording = await start(recorder, { displays: "main", audio: { mic: true } });
        await recorder.waitFor(1);

        const gate = Promise.withResolvers<void>();
        recorder.soundGate = gate.promise;
        const muting = recording.muteAudio("mic", true);
        await Bun.sleep(0);
        recorder.finishAll();
        await recorder.waitFor(2);
        gate.resolve();
        expect(await muting).toMatchObject({ muted: { mic: true } });
        await recorder.waitFor(3);
        await recording.stop();

        expect(recorder.requests.map((request) => request.audio)).toEqual([
            { sources: ["mic"] },
            { sources: ["mic"] },
            undefined,
        ]);
    });

    test("sound: a capture that started while a microphone switch was out restarts with the new microphone", async () => {
        const recorder = new ScriptRecorder({ audio: true, liveAudio: true });
        const recording = await start(recorder, { displays: "main", audio: { mic: true } });
        await recorder.waitFor(1);

        const gate = Promise.withResolvers<void>();
        recorder.soundGate = gate.promise;
        const switching = recording.setAudioInput("desk-mic");
        await Bun.sleep(0);
        recorder.finishAll();
        await recorder.waitFor(2);
        gate.resolve();
        expect(await switching).toMatchObject({ micDevice: "desk-mic" });
        await recorder.waitFor(3);
        await recording.stop();

        expect(recorder.requests.map((request) => request.audio?.micDeviceId)).toEqual([
            undefined,
            undefined,
            "desk-mic",
        ]);
    });

    test("sound: a mute that only some captures take restarts every capture, so none stays silent under an unmuted state", async () => {
        const recorder = new ScriptRecorder({ audio: true, liveAudio: true });
        const recording = await start(recorder, { displays: "all", audio: { mic: true } });
        await recorder.waitFor(2);

        recorder.muteFailsOn = 4;
        await expect(recording.muteAudio("mic", true)).rejects.toMatchObject({ code: RPC_ERRORS.internal });
        expect(recorder.commands).toEqual(["mute 1 mic"]);
        expect((await recording.getSettings()).audio.muted.mic).toBe(false);
        await recorder.waitFor(4);
        expect(recorder.requests.slice(2).map((request) => request.audio)).toEqual([
            { sources: ["mic"] },
            { sources: ["mic"] },
        ]);
        await recording.stop();
    });

    test("the live frame count keeps each running capture's streamed frames, the status carries the last frame time, and a frame event says when", async () => {
        const recorder = new ScriptRecorder({ stream: true });
        const recording = await start(recorder, { displays: "all" });
        await recorder.waitFor(2);
        const client = await RecorderClient.connect(recording.id, { dir: join(recording.folder, "..", "live") });
        const events: unknown[] = [];
        await client.subscribe((event) => events.push(event.params), ["frame"]);

        expect(await recording.status()).toMatchObject({ frames: 2, lastFrameAt: expect.any(String) });
        recorder.finishAll(1);
        await Bun.sleep(50);
        expect((await recording.status()).frames).toBe(2);
        expect((await recording.setSettings({ heartbeatSec: 5 })).applied).toBe("restart");
        await recorder.waitFor(4);
        await Bun.sleep(50);
        client.close();
        await recording.stop();

        expect(events).toEqual([
            { displayId: 1, at: expect.any(String), file: expect.stringContaining("keep-0.png") },
            { displayId: 4, at: expect.any(String), file: expect.stringContaining("keep-0.png") },
        ]);
    });

    test("a discard whose move to the trash was refused fails and keeps the folder, instead of answering discarded", async () => {
        const recorder = new ScriptRecorder();
        const recording = await start(recorder);
        await recorder.waitFor(1);
        const refused = spyOn(rm, "moveToTrash").mockReturnValue(null);

        try {
            await expect(recording.discard()).rejects.toThrow("changed before it could be discarded");
            expect(refused).toHaveBeenCalledTimes(1);
            expect(existsSync(recording.folder)).toBe(true);
        } finally {
            refused.mockRestore();
        }
    });

    test("an error in the capture loop ends the library recording by itself, with the finish and the reason in its notes", async () => {
        const recorder = new ScriptRecorder();
        const recording = await start(recorder, { displays: "main" });
        await recorder.waitFor(1);
        // The next capture's folder cannot be made: a file holds its name.
        writeFileSync(join(recording.folder, ".pieces", "d1-2"), "taken");
        recorder.finishAll();

        expect(await withTimeout(recording.finished, 3_000)).toMatchObject({
            state: "stopped",
            outcome: "done",
            notes: [expect.stringContaining("the recording stopped on an error")],
        });
        expect(recorder.requests).toHaveLength(1);
        expect(readRecordingManifest(recording.folder)?.frames).toHaveLength(1);
    });

    test("a live switch answers a missing display as unknownDisplay, and a switch whose capture ended meanwhile restarts instead of reviving it", async () => {
        const recorder = new ScriptRecorder();
        const recording = await start(recorder, { displays: "main" });
        await recorder.waitFor(1);
        recorder.switchFails = new CaptureError("display-missing", "display 4 left");

        await expect(recording.switchDisplay(4)).rejects.toMatchObject({ code: RPC_ERRORS.unknownDisplay });

        recorder.switchFails = undefined;
        const gate = Promise.withResolvers<void>();
        recorder.switchGate = gate.promise;
        const switching = recording.switchDisplay(4);
        recorder.finishAll();
        await recorder.waitFor(2);
        gate.resolve();

        expect(await switching).toEqual({ mode: "all", chosen: [4], applied: "restart" });
        await recorder.waitFor(3);
        await recording.stop();
        expect(recorder.requests.map((request) => request.target)).toEqual([
            { kind: "display", displayId: 1 },
            { kind: "display", displayId: 1 },
            { kind: "display", displayId: 4 },
        ]);
    });

    test("stage 7 (pause): a pause without a live channel ends the piece, no capture starts while paused, and resume starts the next", async () => {
        const recorder = new ScriptRecorder({ live: false });
        const recording = await start(recorder);
        await recorder.waitFor(1);

        expect(await recording.pause()).toEqual({ state: "paused" });
        await Bun.sleep(80);
        expect(recorder.requests).toHaveLength(1);
        expect((await recording.status()).state).toBe("paused");
        await expect(recording.pause()).rejects.toMatchObject({ code: RPC_ERRORS.alreadyPaused });
        expect(await recording.resume()).toEqual({ state: "recording" });
        await recorder.waitFor(2);
        await expect(recording.resume()).rejects.toMatchObject({ code: RPC_ERRORS.notPaused });
        const answer = await recording.stop();

        expect(answer).toMatchObject({ state: "stopped", outcome: "done", frames: 2 });
        await expect(recording.pause()).rejects.toMatchObject({ code: RPC_ERRORS.alreadyStopped });
    });

    test("stage 8 (shapes): the status while it records, and recording.json after", async () => {
        const recorder = new ScriptRecorder();
        const recording = await start(recorder, { displays: "all", title: "Demo" });
        await recorder.waitFor(2);

        expect(await recording.status()).toEqual({
            kind: "library",
            title: "Demo",
            state: "recording",
            displays: [
                { id: 1, name: "left" },
                { id: 4, name: "right" },
            ],
            frames: 0,
            folder: recording.folder,
        });
        await recording.stop();
        const manifest = SafeJSON.parse(readFileSync(join(recording.folder, "recording.json"), "utf8"), {
            strict: true,
        });

        expect(shapeOf(manifest)).toEqual({
            version: "number",
            id: "string",
            title: "string",
            startedAt: "string",
            endedAt: "string",
            displays: [{ id: "number", name: "string" }],
            settings: {
                activeFps: "number",
                idleFps: "number",
                threshold: "number",
                maxLongSide: "number",
                heartbeatSec: "number",
                ocr: {
                    enabled: "boolean",
                    languages: ["string"],
                    minChars: "number",
                    threshold: "number",
                    skipTextless: "boolean",
                    read: "string",
                    region: "string",
                },
                audio: { sources: [], muted: { mic: "boolean", system: "boolean" } },
                tracks: [],
            },
            frames: [
                { file: "string", atMs: "number", displayId: "number", changePercent: "number", reason: "string" },
            ],
            warnings: [],
        });
        expect(manifest.displays).toEqual([
            { id: 1, name: "left" },
            { id: 4, name: "right" },
        ]);
    });

    test("stage 9 (markers): marker.add over the socket at its movie time, a pause included, saved into recording.json at once, refused while paused or stopping", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-lib-marker-"));
        const liveDir = join(root, "live");
        const recorder = new ScriptRecorder();
        const recording = await start(recorder, { liveDir, folder: join(root, "rec") });
        await recorder.waitFor(1);
        const client = await RecorderClient.connect(recording.id, { dir: liveDir });
        const before = Date.now();
        const first = await client.addMarker("login done");
        const after = Date.now();
        const saved = readRecordingManifest(recording.folder);
        await recording.pause();
        const paused = await client.addMarker("while paused").catch((error: unknown) => error);
        await Bun.sleep(150);
        await recording.resume();
        const second = await client.addMarker("after the pause");
        client.close();
        // The socket closes as soon as the finish ends, so the refusal while it stops is asked of the core itself.
        await recording.stop({ wait: false });
        const stopping = await recording.addMarker("too late").catch((error: unknown) => error);
        await recording.stop();
        const manifest = readRecordingManifest(recording.folder);
        const startedMs = recording.startedAt.getTime();

        expect(first.label).toBe("login done");
        expect(first.atMs).toBeGreaterThanOrEqual(before - startedMs);
        expect(first.atMs).toBeLessThanOrEqual(after - startedMs);
        // Saved while it records: the marker, no end time (a reader still sees it record), no frame out of place.
        expect(saved?.endedAt).toBeUndefined();
        expect(saved?.settings.markers).toEqual([first]);
        expect(saved?.frames).toEqual([]);
        expect(paused).toBeInstanceOf(RpcError);
        expect((paused as RpcError).code).toBe(RPC_ERRORS.unsupported);
        expect((paused as RpcError).message).toBe("a marker needs a running recording; this one is paused");
        // The movie holds the last frame through a pause, so the paused time is movie time.
        expect(second.atMs - first.atMs).toBeGreaterThanOrEqual(150);
        expect((stopping as RpcError).code).toBe(RPC_ERRORS.unsupported);
        expect((stopping as RpcError).message).toBe("a marker needs a running recording; this one is stopping");
        expect(recording.markers).toEqual([first, second]);
        expect(manifest?.endedAt).toEqual(expect.any(String));
        expect(manifest?.settings.markers).toEqual([first, second]);
        expect(manifest?.frames.length).toBeGreaterThan(0);
    });
});

test("native settings wait for the preceding command acknowledgement", async () => {
    const sent: string[] = [];
    const live = new NativeLiveCapture(
        (text) => sent.push(text),
        1,
        {},
        new Set(["set-max-long-side", "set-threshold"])
    );
    const resize = live.setMaxLongSide!(1200);
    const threshold = live.setThreshold!(2);
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    live.receive('{"event":"settings"}');
    await resize;
    await Promise.resolve();
    expect(sent).toHaveLength(2);
    live.receive('{"event":"settings"}');
    await threshold;
});

test("malformed native stderr is ignored without losing valid events", () => {
    const frames: string[] = [];
    const live = new NativeLiveCapture(() => undefined, 1, { onFrame: (frame) => frames.push(frame.path) });
    expect(() => live.receive("{unfinished")).not.toThrow();
    live.receive(SafeJSON.stringify({ event: "frame", path: "frame.png", timestampMs: 1, reason: "change" }));
    expect(frames).toEqual(["frame.png"]);
});

test("duplicate live recording ownership does not steal the first socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-owner-"));
    const options = { id: "same", kind: "meeting", title: "Fixture", dir, control: new TestControl() };
    const first = new LiveRecordingServer(options);
    let second: LiveRecordingServer | undefined;

    try {
        expect(() => {
            second = new LiveRecordingServer(options);
        }).toThrow();
        const client = await RecorderClient.connect("same", { dir });

        try {
            expect((await client.status()).title).toBe("Planning");
        } finally {
            client.close();
        }
    } finally {
        second?.close();
        first.close();
    }
});

test("a peekaboo capture that exits 0 but says success false fails, instead of counting as an empty piece", async () => {
    const commands = await import("@genesiscz/utils/process/bounded-command");
    const processes = await import("./process");
    const { PeekabooFrameRecorder } = await import("./peekaboo");
    const list = spyOn(commands, "boundedCommand").mockResolvedValue({
        status: 0,
        stdout: SafeJSON.stringify({ success: true, data: { screens: axScreens.screens } }),
        stderr: "",
        signal: null,
    });
    const run = spyOn(processes, "runCaptureProcess").mockResolvedValue({
        exitCode: 0,
        stdout: SafeJSON.stringify({ success: false, error: { message: "the capture stream stopped" } }),
        stderr: "",
        timedOut: false,
        aborted: false,
    });

    try {
        await expect(new PeekabooFrameRecorder().capture(request())).rejects.toThrow("the capture stream stopped");
    } finally {
        list.mockRestore();
        run.mockRestore();
    }
});

test("native display output cut by its deadline, or empty, is a capture error the recording retries", async () => {
    const commands = await import("@genesiscz/utils/process/bounded-command");
    const late = Object.assign(new Error("Command deadline reached."), { code: "ETIMEDOUT" });
    // The deadline fired, the late JSON was dropped, and the tool still exited 0 (2026-12-03 19:24). The first answer
    // is a readable screen list, so only the deadline can fail it.
    const readable = SafeJSON.stringify({ ok: true, screens: [] });
    const answers = [
        { status: 0, stdout: readable, stderr: "", signal: null, error: late },
        { status: 0, stdout: "", stderr: "", signal: null },
    ];
    const recorder = new NativeFrameRecorder({ axTool: async () => ["/fixture/ax-tool"], launch: (argv) => argv });

    for (const answer of answers) {
        const run = spyOn(commands, "boundedCommand").mockImplementation(async ({ command }) =>
            command.at(-1) === "screens" ? answer : { status: 0, stdout: "", stderr: "", signal: null }
        );

        try {
            const failure = await recorder.displays().catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(CaptureError);
            expect(String(failure)).toContain("error" in answer ? "did not finish" : "printed no JSON");
        } finally {
            run.mockRestore();
        }
    }
});

test("peekaboo display output rejects incomplete JSON as a capture error", async () => {
    const commands = await import("@genesiscz/utils/process/bounded-command");
    const { PeekabooFrameRecorder } = await import("./peekaboo");
    const run = spyOn(commands, "boundedCommand").mockResolvedValue({
        status: 0,
        stdout: "{unfinished",
        stderr: "",
        signal: null,
    });

    try {
        await expect(new PeekabooFrameRecorder().displays()).rejects.toBeInstanceOf(CaptureError);
    } finally {
        run.mockRestore();
    }
});

describe("frame recordings with continuous sound", () => {
    class ModeRecording extends LibraryRecording {
        readonly fellBack = Promise.withResolvers<void>();
        readonly hooks = this.config.hooks;

        constructor(options: ConstructorParameters<typeof LibraryRecording>[0] & { audioMode: "pieces" | "session" }) {
            super(options);
            this.config.audioMode = options.audioMode;
            this.config.hooks.onSoundPath = (sound) => {
                if (sound.path === "pieces" && sound.reason) {
                    this.fellBack.resolve();
                }
            };
        }
    }

    class SessionRecorder extends NativeFrameRecorder {
        readonly requests: CaptureRequest[] = [];
        readonly thirdFrame = Promise.withResolvers<void>();
        readonly restarted = Promise.withResolvers<void>();
        readonly starts: Parameters<NativeFrameRecorder["startAudioSession"]>[0][] = [];
        sessionStarts = 0;

        constructor(mode?: string) {
            super({
                axTool: async () => [
                    process.execPath,
                    join(moduleDir(import.meta), "__fixtures__", "fake-ax-tool.ts"),
                    ...(mode ? [mode] : []),
                ],
                launch: (argv) => argv,
            });
        }

        override async startAudioSession(options: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
            this.sessionStarts += 1;
            this.starts.push(options);
            const session = await super.startAudioSession(options);
            if (this.sessionStarts === 2) {
                this.restarted.resolve();
            }
            return session;
        }

        override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
            this.requests.push(request);
            const count = this.requests.length;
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
                                if (count < 3) {
                                    controller.abort();
                                } else {
                                    this.thirdFrame.resolve();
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

    for (const mode of ["--fixture-audio-session-dies-later", "--fixture-audio-session-restart-fails"]) {
        test(`a second death or refused restart replaces the soundless piece within three seconds: ${mode}`, async () => {
            const root = mkdtempSync(join(tmpdir(), "frames-fallback-deadline-"));
            const audible = Promise.withResolvers<number>();
            let diedAt = 0;
            class LongPieceRecorder extends NativeFrameRecorder {
                override startAudioSession(options: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
                    return super.startAudioSession({
                        ...options,
                        onFailure: (error) => {
                            diedAt = performance.now();
                            options.onFailure?.(error);
                        },
                    });
                }

                override capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
                    if (request.audio?.sources.length && diedAt) {
                        audible.resolve(performance.now() - diedAt);
                    }
                    return super.capture(request, signal);
                }
            }
            const recorder = new LongPieceRecorder({
                axTool: async () => [
                    process.execPath,
                    join(moduleDir(import.meta), "__fixtures__", "fake-ax-tool.ts"),
                    mode,
                ],
                launch: (argv) => argv,
            });
            const recording = await new ModeRecording({
                recorder,
                folder: join(root, "rec"),
                liveDir: join(root, "live"),
                audio: { mic: true },
                audioMode: "session",
            }).start();
            try {
                const elapsed = await withTimeout(
                    audible.promise,
                    3000,
                    new Error(`soundless piece stayed open: ${mode}`)
                );
                expect(elapsed).toBeLessThan(3000);
                expect(recording.soundPath.path).toBe("pieces");
            } finally {
                await recording.stop();
            }
        }, 10_000);
    }

    test("a microphone chosen during a sound session counts as recording only when its take-over arrives", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-chosen-mic-"));
        const recorder = new SessionRecorder("--fixture-audio-three");
        spyOn(recorder, "audioDevices").mockResolvedValue({ inputs: [{ id: "desk-mic", name: "Desk" }] } as Awaited<
            ReturnType<typeof recorder.audioDevices>
        >);
        const startSession = recorder.startAudioSession.bind(recorder);
        spyOn(recorder, "startAudioSession").mockImplementationOnce(async (options) => {
            const session = (await startSession(options))!;
            spyOn(session, "setMic").mockResolvedValue(undefined);
            return session;
        });
        const recording = await new ModeRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true },
            audioMode: "session",
        }).start();
        const changes: unknown[] = [];
        recording.hooks.onAudioChange = (change) => changes.push(change);
        try {
            await withTimeout(recorder.thirdFrame.promise, 5000, new Error("the session did not start"));
            await recording.setAudioInput("desk-mic");
            expect(changes).toMatchObject([{ kind: "device", resumed: false }]);
            const at = new Date().toISOString();
            recorder.starts[0]!.onMicrophone!({
                microphone: { id: "desk-mic", name: "Desk", transport: "usb", reason: "fixed", at },
                at,
            });
            expect(changes[1]).toEqual({
                kind: "device",
                source: "mic",
                atMs: Date.parse(at),
                untilMs: Date.parse(at),
            });
        } finally {
            await recording.stop();
        }
    }, 10_000);

    test("a replacement session launches with the recording's muted and paused state", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-private-restart-"));
        const recorder = new SessionRecorder("--fixture-audio-session-dies-once");
        const recording = await new ModeRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true, system: true },
            audioMode: "session",
        }).start();
        try {
            await recording.muteAudio("mic", true);
            await recording.pause();
            await withTimeout(recorder.restarted.promise, 3000, new Error("paused sound session did not restart"));
            expect(recorder.starts[1]).toMatchObject({ muted: ["mic"], paused: true });
        } finally {
            await recording.stop();
        }
    });

    test("a sound path reported before the first never-capture window stays in the status", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-early-sound-path-"));
        const dimmer = { pid: 11, name: "Dimmer", windows: 1, displays: [1] };
        class EarlyPathRecorder extends SessionRecorder {
            override startAudioSession(options: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
                options.onSystemPath?.("tap");
                return super.startAudioSession(options);
            }

            override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
                const result = await super.capture(request, signal);
                return { ...result, frameSource: "screenshot", neverCapture: [dimmer] };
            }
        }
        const published = Promise.withResolvers<string>();
        class BlockedRecording extends ModeRecording {
            constructor(options: ConstructorParameters<typeof ModeRecording>[0]) {
                super(options);
                this.config.neverCapture = () => ({ action: "fallback", frameSource: "auto", preferTap: true });
                this.config.hooks.onCaptureBlockers = (status) => published.resolve(status.sound);
            }
        }
        const recording = await new BlockedRecording({
            recorder: new EarlyPathRecorder("--fixture-audio-three"),
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { system: true },
            audioMode: "session",
        }).start();
        try {
            expect(await withTimeout(published.promise, 5000, new Error("no blocker status"))).toBe("tap");
        } finally {
            await recording.stop();
        }
    }, 10_000);

    test("pieces mode starts no session and every piece records sound without a warning", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-pieces-mode-"));
        const recorder = new SessionRecorder("--fixture-audio-three");
        const recording = await new ModeRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true, system: true },
            audioMode: "pieces",
        }).start();
        let notes: string[] | undefined;
        try {
            await withTimeout(recorder.thirdFrame.promise, 5000, new Error("three sound pieces did not arrive"));
            expect(recorder.sessionStarts).toBe(0);
            expect(recorder.requests.map((request) => request.audio?.sources)).toEqual([
                ["mic", "system"],
                ["mic", "system"],
                ["mic", "system"],
            ]);
            expect(recording.soundPath).toEqual({ path: "pieces" });
            expect((await recording.status()).warning).toBeUndefined();
        } finally {
            notes = (await recording.stop()).notes;
        }
        expect(notes ?? []).toEqual([]);
    });

    test("frames kept as JPEG come from ax-tool itself, and an ax-tool without the flag still converts its PNGs", async () => {
        for (const [mode, converted] of [
            [undefined, 0],
            ["--fixture-no-frame-jpeg", 1],
        ] as const) {
            const root = mkdtempSync(join(tmpdir(), "frames-own-jpeg-"));
            const recorder = new SessionRecorder(mode);
            const conversions: string[] = [];
            const recording = await startRecording({
                recorder,
                folder: join(root, "rec"),
                liveDir: join(root, "live"),
                frames: { format: "jpeg", jpegQuality: 0.6 },
                deps: {
                    convert: async (source, target) => {
                        conversions.push(source);
                        await Bun.write(target, "converted");
                    },
                },
            });
            await withTimeout(recorder.thirdFrame.promise, 5000, new Error("three pieces did not arrive"));
            await recording.stop();
            expect(recorder.requests[0]?.frameJpegQuality).toBe(0.6);
            const { frames } = readRecordingManifest(recording.folder)!;
            expect(conversions).toHaveLength(converted * frames.length);
            expect(frames.length).toBeGreaterThan(0);
            expect(frames.every(({ file }) => file.endsWith(".jpg") && existsSync(join(recording.folder, file)))).toBe(
                true
            );
        }
    }, 20_000);

    test("both sound modes keep the same screen changes, including a sound piece finalized past its deadline", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-same-screen-"));
        const fake = join(moduleDir(import.meta), "__fixtures__", "fake-ax-tool.ts");
        const recorder = new NativeFrameRecorder({
            axTool: async () => [process.execPath, fake, "--fixture-screen-changes"],
            launch: (argv) => argv,
        });
        const runCapture = processes.runCaptureProcess;
        const run = spyOn(processes, "runCaptureProcess");
        const cases = [
            { mode: "session", late: false },
            { mode: "pieces", late: false },
            { mode: "pieces", late: true },
        ] as const;
        try {
            for (const { mode, late } of cases) {
                if (late) {
                    // The deadline sends SIGINT too. Use the real fixture reply without waiting for the 30 s grace.
                    run.mockImplementationOnce(async (options) => ({ ...(await runCapture(options)), timedOut: true }));
                }
                const folder = join(root, late ? "late-piece" : mode);
                const recording = await new ModeRecording({
                    recorder,
                    folder,
                    liveDir: join(root, "live"),
                    audioMode: mode,
                    audio: { mic: true },
                    pieceSec: 30,
                    fps: 2,
                    idleFps: 0.5,
                    threshold: 4,
                }).start();
                const outDir = join(folder, ".pieces", "d1-1");
                try {
                    expect(await waitForPath(join(outDir, "keep-0003.png"), { timeoutMs: 3000 })).toBe(true);
                    expect(recording.soundPath.path).toBe(mode);
                    const argv = run.mock.calls.at(-1)![0].argv;
                    const flags = ["--duration", "--active-fps", "--idle-fps", "--threshold"];
                    expect(flags.map((flag) => argv[argv.indexOf(flag) + 1])).toEqual(["30", "2", "0.5", "4"]);
                    expect(argv.includes("--audio-sidecar")).toBe(mode === "pieces");
                } finally {
                    await recording.stop();
                }
                const frames = readRecordingManifest(folder)!.frames;
                const firstMs = frames[0]?.atMs ?? 0;
                expect(frames.map((frame) => [frame.atMs - firstMs, frame.reason, frame.changePercent])).toEqual([
                    [0, "first", 100],
                    [1000, "change", 4],
                    [2000, "change", 6],
                ]);
                expect(frames.every((frame) => existsSync(join(folder, frame.file)))).toBe(true);
            }
        } finally {
            run.mockRestore();
        }
    }, 15_000);

    test("sound outlives frame pieces and mute, input, pause and resume do not restart them", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-continuous-"));
        const recorder = new SessionRecorder("--fixture-audio-three");
        const recording = await startRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true, system: true },
        });
        try {
            await withTimeout(recorder.thirdFrame.promise, 5000, new Error("three frame pieces did not arrive"));
            await recording.muteAudio("mic", true);
            await recording.muteAudio("mic", false);
            await recording.setAudioInput("built-in-mic");
            await recording.pause();
            await recording.resume();
            expect(recorder.requests).toHaveLength(3);
            expect(recorder.requests.every((request) => request.audio === undefined)).toBe(true);
            expect(recorder.sessionStarts).toBe(1);
            expect(recording.soundPath).toEqual({ path: "session", sources: ["mic", "system"] });
        } finally {
            await recording.stop();
        }
        const rows = readFileSync(join(recording.folder, "audio.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => audioSegmentSchema.parse(SafeJSON.parse(line, { strict: true })));
        expect(
            rows
                .filter((row) => row.source === "mic")
                .slice(0, 3)
                .map((row) => row.durationMs)
        ).toEqual([60_000, 60_000, 60_000]);
        expect(rows.every((row) => existsSync(join(recording.folder, row.file)))).toBe(true);
    });

    test("a dead sound session restarts immediately while its existing screen piece keeps running", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-sound-restart-"));
        const recorder = new SessionRecorder("--fixture-audio-session-dies-once");
        const recording = await new ModeRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true },
            audioMode: "session",
        }).start();
        let notes: string[] | undefined;
        try {
            await withTimeout(recorder.thirdFrame.promise, 5000, new Error("the screen piece did not start"));
            await withTimeout(recorder.restarted.promise, 3000, new Error("sound did not restart within 3s"));
            expect(recorder.sessionStarts).toBe(2);
            expect(recorder.requests).toHaveLength(3);
            expect(recorder.requests.every((request) => request.audio === undefined)).toBe(true);
            expect(recording.soundPath).toEqual({ path: "session", sources: ["mic"] });
            expect((await recording.status()).warning).toContain("an immediate restart was requested");
        } finally {
            notes = (await recording.stop()).notes;
        }
        expect(notes).toHaveLength(1);
        expect(notes?.[0]).toContain("an immediate restart was requested");
    });

    test("each session fallback keeps recording; a second death within a minute or a refused restart falls back once", async () => {
        // At once: each case is a recording of its own.
        const cases = [
            ["--fixture-audio-session-dies-at-start", "could not split system audio at the segment boundary"],
            [
                "--fixture-audio-session-dies-later",
                "the system writer stopped accepting samples; the sound session already restarted within the last minute",
            ],
            ["--fixture-audio-session-restart-fails", "could not split system audio at the segment boundary"],
            ["--fixture-no-audio-session", "the native recorder has no audio-record command"],
        ] as const;
        const check = async ([mode, reason]: (typeof cases)[number]) => {
            const root = mkdtempSync(join(tmpdir(), "frames-sound-dies-"));
            class FallbackRecorder extends SessionRecorder {
                readonly soundFrame = Promise.withResolvers<void>();

                override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
                    return super.capture(
                        {
                            ...request,
                            hooks: {
                                ...request.hooks,
                                onFrame: (frame) => {
                                    request.hooks?.onFrame?.(frame);
                                    if (request.audio?.sources.length) {
                                        this.soundFrame.resolve();
                                    }
                                },
                            },
                        },
                        signal
                    );
                }
            }
            const recorder = new FallbackRecorder(mode);
            const recording = await new ModeRecording({
                recorder,
                folder: join(root, "rec"),
                liveDir: join(root, "live"),
                audio: { mic: true },
                audioMode: "session",
            }).start();
            let notes: string[] | undefined;
            const retried =
                mode === "--fixture-audio-session-dies-later" || mode === "--fixture-audio-session-restart-fails";
            try {
                await withTimeout(recording.fellBack.promise, 5000, new Error(`sound did not fall back (${mode})`));
                await withTimeout(
                    recorder.soundFrame.promise,
                    3000,
                    new Error(`no sound frame after fallback (${mode})`)
                );
                await withTimeout(
                    recorder.thirdFrame.promise,
                    5000,
                    new Error(`three pieces did not arrive (${mode})`)
                );
                expect(recorder.requests.at(-1)?.audio?.sources).toEqual(["mic"]);
                expect(recording.soundPath).toEqual({ path: "pieces", since: expect.any(String), reason });
                expect(recorder.sessionStarts).toBe(retried ? 2 : 1);
            } finally {
                notes = (await recording.stop()).notes;
            }
            expect(notes).toHaveLength(retried ? 2 : 1);
            const sound = recording.soundPath;
            expect(sound.path).toBe("pieces");
            if (sound.path === "pieces" && sound.since) {
                const at = new Date(sound.since);
                const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
                expect(
                    notes?.filter((note) => note.includes("The sound is recorded inside the screen pieces"))
                ).toEqual([
                    retried
                        ? `The continuous sound stopped at ${time} (${reason}). The sound is recorded inside the screen pieces since then; sound between two pieces can be missing.`
                        : `The continuous sound did not start at ${time} (${reason}). The sound is recorded inside the screen pieces; sound between two pieces can be missing.`,
                ]);
            }
        };
        await Promise.all(cases.map(check));
    }, 15_000);

    test("a startup audio failure uses the first observation time after the writer finishes cleanup", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-startup-failure-time-"));
        const recorder = new SessionRecorder();
        let observedAt = 0;
        const failure = new Error("fixture writer refused at startup");
        const startup = spyOn(recorder, "startAudioSession").mockImplementationOnce(async (options) => {
            const failureTime = Date.now();
            observedAt = failureTime;
            const now = spyOn(Date, "now").mockReturnValue(failureTime);
            try {
                options.onFailure?.(failure);
            } finally {
                now.mockRestore();
            }
            await Bun.sleep(30);
            options.onFailure?.(new Error("fixture writer still closing"));
            throw failure;
        });
        const recording = new ModeRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true },
            audioMode: "session",
        });
        const events: Array<{ atMs: number; reason: string }> = [];
        recording.hooks.onAudioChange = (change) => {
            if (change.kind === "failure") {
                events.push({ atMs: change.atMs, reason: change.reason });
            }
        };
        await recording.start();
        try {
            await withTimeout(recording.fellBack.promise, 3000, new Error("startup did not fall back"));
            expect(startup).toHaveBeenCalledTimes(1);
            expect(events).toEqual([{ atMs: observedAt, reason: failure.message }]);
        } finally {
            startup.mockRestore();
            await recording.stop();
        }
    });

    test("sound fallback cancels a frame capture before its first frame without a third note", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-fallback-before-frame-"));
        const recorder = new SessionRecorder("--fixture-audio-session-restart-fails");
        const recording = new ModeRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true },
            audioMode: "session",
        });
        const run = spyOn(processes, "runCaptureProcess").mockImplementationOnce(async ({ signal }) => {
            // The first capture has spawned, but has no frame or SIGINT handler when fallback cancels it.
            const interrupted = Promise.withResolvers<void>();
            signal!.addEventListener("abort", () => interrupted.resolve(), { once: true });
            writeFileSync(join(recording.folder, ".pieces", "fixture-frame-ready"), "");
            await withTimeout(interrupted.promise, 3000, new Error("fallback did not cancel the soundless capture"));
            return { exitCode: 130, stdout: "", stderr: "", timedOut: false, aborted: true };
        });
        let answer: StopAnswer;
        try {
            await recording.start();
            try {
                await withTimeout(recorder.thirdFrame.promise, 5000, new Error("fallback did not keep recording"));
                expect(recorder.requests.at(-1)?.audio?.sources).toEqual(["mic"]);
            } finally {
                answer = await recording.stop();
            }
        } finally {
            run.mockRestore();
        }
        expect(answer.notes).toEqual([
            expect.stringContaining("an immediate restart was requested"),
            expect.stringContaining("The sound is recorded inside the screen pieces"),
        ]);
    });

    test("a retired sound session drains its file after replacement without publishing another failure", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-retired-sound-"));
        const recorder = new SessionRecorder();
        const recording = new ModeRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true },
            audioMode: "session",
        });
        const replacementReady = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const drained = Promise.withResolvers<void>();
        const failures: string[] = [];
        const inputs: Array<string | null> = [];
        const kept: string[] = [];
        recording.hooks.onSoundPath = (sound) => {
            if (sound.path === "session" && recorder.sessionStarts === 2) {
                replacementReady.resolve();
            }
        };
        recording.hooks.onAudioChange = (change) => {
            if (change.kind === "failure") {
                failures.push(change.reason);
            }
        };
        recording.hooks.onAudioLevels = (block) => inputs.push(block.input);
        recording.hooks.onAudioSegment = (segment) => kept.push(segment.file);
        const startSession = recorder.startAudioSession.bind(recorder);
        spyOn(recorder, "startAudioSession").mockImplementationOnce(async (options) => {
            const session = (await startSession(options))!;
            const stop = session.stop.bind(session);
            spyOn(session, "stop").mockImplementationOnce(async () => {
                await withTimeout(release.promise, 5000, new Error("old session was never released"));
                options.onWarning?.("old writer closing");
                options.onLevels?.({ atMs: Date.now(), mic: 0, system: null, input: "old input", output: null });
                options.onFailure?.(new Error("old writer exited"));
                const result = await stop();
                drained.resolve();
                return result;
            });
            return session;
        });
        await recording.start();
        let answer: StopAnswer;
        try {
            await withTimeout(recorder.thirdFrame.promise, 5000, new Error("first session did not start"));
            recorder.starts[0]!.onFailure!(new Error("writer failed"));
            await withTimeout(replacementReady.promise, 3000, new Error("replacement did not start"));
            release.resolve();
            await withTimeout(drained.promise, 3000, new Error("old session did not drain"));
            expect(failures).toEqual(["writer failed"]);
            expect(inputs).not.toContain("old input");
            expect(recording.soundPath).toEqual({ path: "session", sources: ["mic"] });
            const rows = readFileSync(join(recording.folder, "audio.jsonl"), "utf8").trim().split("\n");
            expect(rows).toHaveLength(1);
            const row = audioSegmentSchema.parse(SafeJSON.parse(rows[0]!, { strict: true }));
            expect(kept).toEqual([row.file]);
            expect(existsSync(join(recording.folder, row.file))).toBe(true);
        } finally {
            release.resolve();
            answer = await recording.stop();
        }
        expect(answer.notes).toEqual([expect.stringContaining("an immediate restart was requested")]);
    }, 10_000);

    /** A recording whose continuous sound failed at its start and is tried again after `delaysMs`. */
    function returningRecording(options: {
        fixture: string;
        delaysMs: number[];
        preferTap?: boolean;
        proofMs?: number;
    }) {
        const root = mkdtempSync(join(tmpdir(), "frames-sound-returns-"));
        class ReturningRecorder extends SessionRecorder {
            override startAudioSession(request: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
                return super.startAudioSession({ ...request, preferTap: options.preferTap });
            }
        }
        class RetryRecording extends ModeRecording {
            constructor(recorder: NativeFrameRecorder) {
                super({
                    recorder,
                    folder: join(root, "rec"),
                    liveDir: join(root, "live"),
                    audio: { mic: true, system: true },
                    audioMode: "session",
                    pieceSec: 0.5,
                });
                const { delaysMs, proofMs = 1500 } = options;
                this.config.soundRetry = { delaysMs, proofMs, quietMs: 200, healthyMs: 300 };
            }
        }
        const recorder = new ReturningRecorder(options.fixture);
        const recording = new RetryRecording(recorder);
        const paths: string[] = [];
        const handovers: string[] = [];
        recording.hooks.onSoundPath = (sound) => paths.push(sound.path);
        recording.hooks.onAudioChange = (change) => {
            if (change.kind === "handover") {
                handovers.push(change.source);
            }
        };
        const until = async (done: () => boolean, what: string) => {
            const deadline = Date.now() + 8000;
            while (!done()) {
                if (Date.now() > deadline) {
                    throw new Error(what);
                }
                await Bun.sleep(20);
            }
        };
        return { recorder, recording, paths, handovers, until };
    }

    test("a quiet tap does not take over while no piece measures the system sound", async () => {
        const { recorder, recording, handovers, until } = returningRecording({
            fixture: "--fixture-sound-returns-quiet",
            delaysMs: [50],
            preferTap: true,
            // The try must fail, and it waits its whole proof time for that.
            proofMs: 700,
        });
        await recording.start();
        try {
            await until(() => recorder.sessionStarts >= 3, "the refused try was not repeated");
            expect(handovers).toEqual([]);
            expect(recording.soundPath.path).toBe("pieces");
        } finally {
            await recording.stop();
        }
    }, 20_000);

    test("a trial that cannot keep its files takes nothing over, and a later try does", async () => {
        const { recorder, recording, paths, handovers, until } = returningRecording({
            fixture: "--fixture-sound-returns",
            delaysMs: [50],
        });
        let pathsAtRefusal: string[] | undefined;
        const startSession = recorder.startAudioSession.bind(recorder);
        spyOn(recorder, "startAudioSession").mockImplementation(async (options) => {
            const session = await startSession(options);
            if (session && recorder.sessionStarts === 2) {
                spyOn(session, "accept").mockImplementation(() => {
                    pathsAtRefusal = [...paths];
                    throw new Error("the ledger refused a row");
                });
            }
            return session;
        });
        await recording.start();
        try {
            await until(() => handovers.length === 2, "no later try took over");
            expect(recorder.sessionStarts).toBe(3);
            expect(pathsAtRefusal).not.toContain("session");
            expect(paths.filter((path) => path === "session")).toHaveLength(1);
        } finally {
            await recording.stop();
        }
    }, 20_000);

    test("a session that recorded well ends the long waits, also when its restart at once dies", async () => {
        const { recorder, recording, paths, handovers, until } = returningRecording({
            fixture: "--fixture-sound-returns",
            delaysMs: [50, 600_000],
        });
        await recording.start();
        try {
            await until(() => handovers.length === 2, "the sound did not come back");
            await Bun.sleep(400);
            recorder.starts[1]!.onFailure!(new Error("writer failed"));
            // The restart announces the path when it begins, and again once the replacement is in use.
            await until(() => paths.filter((path) => path === "session").length === 3, "no restart");
            recorder.starts[2]!.onFailure!(new Error("writer failed again"));
            await until(() => recorder.starts.length === 4, "the next try waited longer than the first delay");
        } finally {
            await recording.stop();
        }
    }, 20_000);

    test("a tool without audio-record leaves sound on every piece and notes the fallback once", async () => {
        const root = mkdtempSync(join(tmpdir(), "frames-piece-sound-"));
        const recorder = new SessionRecorder("--fixture-no-audio-session");
        const recording = await startRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true },
        });
        let notes: string[] | undefined;
        try {
            await withTimeout(recorder.thirdFrame.promise, 5000, new Error("three fallback pieces did not arrive"));
            expect(recorder.requests.map((request) => request.audio?.sources)).toEqual([["mic"], ["mic"], ["mic"]]);
        } finally {
            notes = (await recording.stop()).notes;
        }
        expect(notes?.filter((note) => note.includes("The continuous sound did not start at"))).toHaveLength(1);
        expect(notes?.some((note) => note.includes("seconds are missing"))).toBe(false);
        expect(readRecordingManifest(recording.folder)?.settings?.tracks).toHaveLength(3);
    });
});

describe("never-capture windows (capture-blockers)", () => {
    const dimmer: CaptureBlocker = {
        pid: 11,
        name: "Dimmer",
        bundleId: "com.example.dimmer",
        path: "/Applications/Dimmer.app",
        processLaunch: 785_432_123.5,
        windows: 3,
        displays: [1, 2, 4],
    };
    const shade: CaptureBlocker = {
        pid: 12,
        name: "Shade",
        bundleId: "com.example.shade",
        processLaunch: 9.5,
        windows: 1,
        displays: [2],
    };
    const unnamed: CaptureBlocker = { pid: 13, name: "Unnamed", windows: 1, displays: [1] };

    /** A fake ax-tool runner: `capture-blockers` answers the pids still running, `quit-app` ends the pids that go. */
    function fakeRunner(options: { running: CaptureBlocker[]; leaves: number[]; failLaunch?: string }) {
        const calls: string[][] = [];
        const running = [...options.running];
        const run: AxCommandRunner = async (args): Promise<AxCommandResult> => {
            calls.push(args);

            if (args[0] === "capture-blockers") {
                return { status: 0, stdout: SafeJSON.stringify({ ok: true, apps: running }), stderr: "" };
            }

            if (args[0] === "quit-app") {
                const pid = Number(args[2]);

                if (options.leaves.includes(pid)) {
                    running.splice(
                        running.findIndex((app) => app.pid === pid),
                        1
                    );
                }

                return { status: 0, stdout: SafeJSON.stringify({ ok: true, pid, requestAccepted: true }), stderr: "" };
            }

            if (args.includes(options.failLaunch ?? "\0")) {
                return {
                    status: 1,
                    stdout: SafeJSON.stringify({ ok: false, error: "exact installed application was not found" }),
                    stderr: "",
                };
            }

            return { status: 0, stdout: SafeJSON.stringify({ ok: true }), stderr: "" };
        };
        return { run, calls };
    }

    test("the answer parses with its optional fields; another shape is refused", () => {
        const answer = { ok: true, apps: [dimmer, { pid: 13, name: "Unnamed", windows: 1, displays: [1] }] };
        expect(parseCaptureBlockers(answer)).toEqual([dimmer, unnamed]);
        expect(() => parseCaptureBlockers({ ok: true, apps: [{ name: "no pid" }] })).toThrow();
    });

    test("the plan for each action", () => {
        const quitApps = ["com.example.dimmer"];
        expect(neverCapturePlan({ blockers: [dimmer], action: "ignore", quitApps })).toEqual({
            quit: [],
            frameSource: "stream",
            preferTap: false,
        });
        expect(neverCapturePlan({ blockers: [dimmer], action: "fallback", quitApps })).toEqual({
            quit: [],
            frameSource: "auto",
            preferTap: true,
        });
        expect(neverCapturePlan({ blockers: [], action: "fallback", quitApps })).toEqual({
            quit: [],
            frameSource: "auto",
            preferTap: false,
        });
        // A read that failed: such a window may be there, so screenshots where one is found and the sound by the tap.
        for (const action of ["fallback", "quit"] as const) {
            expect(neverCapturePlan({ blockers: undefined, action, quitApps })).toEqual({
                quit: [],
                frameSource: "auto",
                preferTap: true,
            });
        }
        expect(neverCapturePlan({ blockers: undefined, action: "ignore", quitApps })).toEqual({
            quit: [],
            frameSource: "stream",
            preferTap: false,
        });
        // Only an allow-listed app with a launch time is quit; the rest gets the fallback.
        expect(
            neverCapturePlan({
                blockers: [dimmer, shade, { ...dimmer, pid: 14, processLaunch: undefined }],
                action: "quit",
                quitApps,
            })
        ).toEqual({ quit: [dimmer], frameSource: "auto", preferTap: true });
    });

    test("a quit asks each app, waits for the ones that go, and names the one that stays", async () => {
        const { run, calls } = fakeRunner({ running: [dimmer, shade, unnamed], leaves: [11] });
        const outcome = await quitCaptureBlockers({
            run,
            apps: [dimmer, shade, unnamed],
            pollMs: 1,
            deadlineMs: 30,
            isRunning: () => false,
        });

        expect(outcome.gone.map((app) => app.name)).toEqual(["Dimmer"]);
        expect(outcome.stayed.map((app) => app.name)).toEqual(["Shade", "Unnamed"]);
        expect(calls.filter((args) => args[0] === "quit-app")).toEqual([
            ["quit-app", "--pid", "11", "--launch", "785432123.5"],
            ["quit-app", "--pid", "12", "--launch", "9.5"],
        ]);
    });

    test("an app outside the allow list is never asked to quit", async () => {
        const { run, calls } = fakeRunner({ running: [dimmer, shade], leaves: [11, 12] });
        const plan = neverCapturePlan({ blockers: [dimmer, shade], action: "quit", quitApps: ["com.example.dimmer"] });
        const outcome = await quitCaptureBlockers({
            run,
            apps: plan.quit,
            pollMs: 1,
            deadlineMs: 30,
            isRunning: () => false,
        });

        expect(outcome).toEqual({ gone: [dimmer], stayed: [] });
        expect(calls.some((args) => args[0] === "quit-app" && args[2] === "12")).toBe(false);
    });

    test("an app whose never-capture window went but whose process still runs did not quit", async () => {
        const { run } = fakeRunner({ running: [dimmer], leaves: [11] });
        const outcome = await quitCaptureBlockers({
            run,
            apps: [dimmer],
            pollMs: 1,
            deadlineMs: 30,
            isRunning: (pid) => pid === 11,
        });

        expect(outcome).toEqual({ gone: [], stayed: [dimmer] });
    });

    test("a quit never gives a read more time than the wait has left", async () => {
        const timeouts: number[] = [];
        const run: AxCommandRunner = async (args, { timeoutMs }): Promise<AxCommandResult> => {
            if (args[0] === "capture-blockers") {
                timeouts.push(timeoutMs);
                await Bun.sleep(40);
                return { status: 0, stdout: SafeJSON.stringify({ ok: true, apps: [dimmer] }), stderr: "" };
            }

            return { status: 0, stdout: SafeJSON.stringify({ ok: true }), stderr: "" };
        };
        const outcome = await quitCaptureBlockers({ run, apps: [dimmer], pollMs: 1, deadlineMs: 100 });

        expect(outcome.stayed.map((app) => app.name)).toEqual(["Dimmer"]);
        expect(timeouts.length).toBeGreaterThan(0);
        expect(Math.max(...timeouts)).toBeLessThanOrEqual(100);
        expect(timeouts).toEqual([...timeouts].sort((a, b) => b - a));
    });

    test("a cut ax-tool run says why, instead of no output", async () => {
        const commands = await import("@genesiscz/utils/process/bounded-command");
        const run = spyOn(commands, "boundedCommand").mockImplementation(async ({ command }) =>
            command.at(-1) === "capture-blockers"
                ? { status: 0, stdout: "", stderr: "", signal: null, error: new Error("Command deadline reached.") }
                : { status: 0, stdout: "capture-blockers", stderr: "", signal: null }
        );
        // A path of its own: the flags of a binary are read once per path.
        const recorder = new NativeFrameRecorder({
            axTool: async () => ["/fixture/ax-tool-cut"],
            launch: (argv) => argv,
        });

        try {
            await expect(recorder.captureBlockers()).rejects.toThrow("Command deadline reached.");
        } finally {
            run.mockRestore();
        }
    });

    test("a start again takes the bundle id, else the path, and names the apps that did not start", async () => {
        const { run, calls } = fakeRunner({ running: [], leaves: [], failLaunch: "com.example.shade" });
        const failures = await relaunchApps({
            run,
            apps: [
                { name: "Dimmer", bundleId: "com.example.dimmer" },
                { name: "Local", path: "/Applications/Local.app" },
                { name: "Shade", bundleId: "com.example.shade" },
                { name: "Nowhere" },
            ],
        });

        expect(calls).toEqual([
            ["launch-app", "--bundle-id", "com.example.dimmer", "--background"],
            ["launch-app", "--path", "/Applications/Local.app", "--background"],
            ["launch-app", "--bundle-id", "com.example.shade", "--background"],
        ]);
        expect(failures).toEqual([
            {
                app: { name: "Shade", bundleId: "com.example.shade" },
                reason: "exact installed application was not found",
            },
            { app: { name: "Nowhere" }, reason: "it has no bundle id and no path" },
        ]);
    });
});

describe("unrecordableReason", () => {
    // The one copy of the cases, shared with GenesisKit's RecordableWindowTests.
    const contract = SafeJSON.parse(
        readFileSync(
            join(
                moduleDir(import.meta),
                "../../macos/GenesisKit/Sources/GenesisKitFixtures/Recording/contract-recordable-windows.json"
            ),
            "utf8"
        ),
        { strict: true }
    ) as {
        displays: ScreenRect[];
        cases: { name: string; window: WindowFacts; reason: UnrecordableReason | null }[];
    };

    test("has the cases GenesisKit also passes", () => {
        expect(contract.cases.length).toBeGreaterThanOrEqual(20);
    });

    for (const item of contract.cases) {
        test(item.name, () => {
            expect(unrecordableReason(item.window, contract.displays) ?? null).toBe(item.reason);
        });
    }

    test("an overlay is told apart only when the displays are known", () => {
        const dimmer = contract.cases.find((item) => item.reason === "overlay")?.window;
        expect(dimmer).toBeDefined();
        expect(unrecordableReason(dimmer as WindowFacts)).toBeUndefined();
    });
});
