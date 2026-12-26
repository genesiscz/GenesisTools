import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensurePinnedBinaryAsync } from "@app/control/lib/runner";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { sendNotification } from "@genesiscz/utils/macos/notifications";
import {
    type DisplayPolicy,
    displayPolicySchema,
    languageSettings,
    type MeetingsConfig,
    meetingsConfigSchema,
    type recorderSettings,
} from "@genesiscz/utils/meetings/config";
import {
    type MeetingStore,
    RECORDING_STOP_REASONS,
    recordingDisplaySpanSchema,
} from "@genesiscz/utils/meetings/record";
import { inspectPidFile } from "@genesiscz/utils/process/pidfile";
import { captureBlockersStatusSchema } from "@genesiscz/utils/screen-recorder/capture-blockers";
import type { AudioSource } from "@genesiscz/utils/screen-recorder/control";
import { absoluteFrameName, type JpegConverter, sipsJpeg } from "@genesiscz/utils/screen-recorder/frame-output";
import { liveRecordingId } from "@genesiscz/utils/screen-recorder/live";
import { recordedMicrophoneSchema } from "@genesiscz/utils/screen-recorder/microphone";
import { FRAME_RECORDERS } from "@genesiscz/utils/screen-recorder/recorders";
import type { SoundRetryTiming } from "@genesiscz/utils/screen-recorder/recording";
import { CaptureError, type FrameRecorder } from "@genesiscz/utils/screen-recorder/types";
import { z } from "zod";
import { frameFiles } from "./frame-index";

export const { log } = logger.scoped("meetings-recorder");

/**
 * Consecutive pieces in which every capture failed, after which the recorder gives up on a refused permission, or
 * says once that the capture keeps failing and goes on trying (`captureKeepsTrying`).
 */
export const MAX_FAILURES = 3;
const FAILURE_PAUSE_MS = 5_000;
/** The waits after the 1st, 2nd, 3rd and every later failed piece in a row, in units of the base pause. */
const FAILURE_BACKOFF_STEPS = [1, 2, 6, 12];

/** The wait after the `failures`-th failed piece in a row: with the 5 s base, 5 s, 10 s, 30 s, then every minute. */
export function failureBackoffMs(failures: number, baseMs: number): number {
    const step = FAILURE_BACKOFF_STEPS[Math.min(Math.max(failures, 1), FAILURE_BACKOFF_STEPS.length) - 1] ?? 1;
    return baseMs * step;
}

/**
 * Whether a capture that failed `MAX_FAILURES` times in a row still keeps the meeting's recording: everything but a
 * refused permission passes (an ax-tool being rebuilt exits 127 for a moment, a capture times out, a display wakes).
 * A refused permission needs the user, so the recording ends and says so.
 */
export function captureKeepsTrying(error: unknown): boolean {
    return !(error instanceof CaptureError && error.kind === "no-permission");
}
/** A capture refused for the microphone grant alone (ax-tool: "microphone access is not granted …"). */
export function microphoneRefused(error: unknown): boolean {
    return error instanceof CaptureError && error.kind === "no-permission" && /microphone/i.test(error.message);
}

/** The first frame's OCR finds less text than this: probably only the desktop, so the grant is likely missing. */
export const EMPTY_FRAME_CHARS = 20;
/** How long the socket stays open after the stop answer, so the answer reaches the caller. */
export const STOP_ANSWER_MS = 50;

/** Where the one running recording keeps its pid and its state. */
export function recorderFiles(store: MeetingStore): { pid: string; state: string } {
    return { pid: join(store.root, "recorder.pid"), state: join(store.root, "recorder.json") };
}

/** The live recording of a meeting's recorder, whose socket `record pause|resume|stop|display` and the menu bar call. */
export function meetingLiveId(meetingId: string): string {
    return liveRecordingId("meeting", meetingId);
}

/** Who started a recording. Only the watcher's own recordings end with their call. */
export const RECORDING_STARTERS = ["person", "watcher"] as const;
export type RecordingStarter = (typeof RECORDING_STARTERS)[number];

const recorderStateSchema = z.object({
    meetingId: z.string(),
    pid: z.number(),
    startedAt: z.string(),
    /** Absent in a state from before 2026-12-26. */
    startedBy: z.enum(RECORDING_STARTERS).optional(),
    /** The display policy (an index for a recorder from before the policies). */
    display: displayPolicySchema,
    backend: z.string().optional(),
    displays: z.array(z.object({ id: z.number(), name: z.string() })).optional(),
    /** When each display was captured so far, for `meetings screen` while the recording runs. */
    displaySpans: z.array(recordingDisplaySpanSchema).optional(),
    paused: z.boolean().optional(),
    frames: z.number(),
    bytes: z.number(),
    lastFrameAt: z.string().optional(),
    warning: z.string().optional(),
    withoutScreen: z.string().optional(),
    sound: z
        .discriminatedUnion("path", [
            z.object({ path: z.literal("session"), sources: z.array(z.enum(["mic", "system"])) }),
            z.object({ path: z.literal("pieces"), since: z.string().optional(), reason: z.string().optional() }),
        ])
        .optional(),
    /** The microphone that records now; absent when none does. */
    microphone: recordedMicrophoneSchema.optional(),
    stopReason: z.enum(RECORDING_STOP_REASONS).optional(),
    /** The never-capture windows the recording found, the path frames and sound take, and the apps it quit. */
    captureBlockers: captureBlockersStatusSchema.optional(),
    /** The apps to start again at the recording's end. A state that nobody retired still owes them: its recorder died. */
    quitApps: z
        .array(z.object({ name: z.string(), bundleId: z.string().optional(), path: z.string().optional() }))
        .optional(),
});
export type RecorderState = z.infer<typeof recorderStateSchema>;

/** Whether the recorder that runs now is the one just started for this meeting: live, and its state written after the start. */
export function recorderAcknowledged(options: {
    current: { running: boolean; state?: RecorderState };
    meetingId: string;
    startedAfter: number;
}): boolean {
    const { current, meetingId, startedAfter } = options;
    return (
        current.running &&
        current.state?.meetingId === meetingId &&
        Date.parse(current.state.startedAt) >= startedAfter &&
        (!current.state.withoutScreen || (current.state.sound?.path === "session" && !current.state.stopReason))
    );
}

export function readRecorderState(store: MeetingStore): { running: boolean; state?: RecorderState } {
    const files = recorderFiles(store);
    const running = inspectPidFile(files.pid).status === "live";
    const parsed = existsSync(files.state)
        ? recorderStateSchema.safeParse(SafeJSON.parse(readFileSync(files.state, "utf8")))
        : undefined;
    return { running, ...(parsed?.success ? { state: parsed.data } : {}) };
}

/** Still frames can stay unchanged; only this meeting's recorder-state heartbeat extends their known activity. */
export function lastRecordingActivity(store: MeetingStore, meetingId: string): number | undefined {
    const files = [join(store.folder(meetingId), "frames")];
    if (readRecorderState(store).state?.meetingId === meetingId) {
        files.push(recorderFiles(store).state);
    }
    const activity = files.filter(existsSync).map((file) => statSync(file).mtimeMs);
    return activity.length > 0 ? Math.max(...activity) : undefined;
}

/** Sends the stop only while the running recorder is the owner's run (its meeting and start), else undefined. */
export function requestRecorderStop<T>(
    store: MeetingStore,
    owner: { meeting?: string; startedAt?: string },
    send: () => T
): T | undefined {
    const current = readRecorderState(store);

    if (
        !current.running ||
        (owner.meeting !== undefined && current.state?.meetingId !== owner.meeting) ||
        (owner.startedAt !== undefined && current.state?.startedAt !== owner.startedAt)
    ) {
        return undefined;
    }

    return send();
}

/** `2026-11-05T13-29-23-502Z-d4.jpg`: the frame's UTC time with its date, so resumed days and DST hours stay distinct. */
export function frameName(at: Date, displayId: number): string {
    return absoluteFrameName(at, displayId);
}

/** The frames a recording holds on disk, their size, and the count per display (from the `-d<id>` of the name). */
export function framesOnDisk(framesDir: string): { frames: number; bytes: number; perDisplay: Map<number, number> } {
    const files = frameFiles(readdirSync(framesDir));
    const perDisplay = new Map<number, number>();

    for (const name of files) {
        const id = name.match(/-d(\d+)\.[a-z]+$/i)?.[1];

        if (id) {
            perDisplay.set(Number(id), (perDisplay.get(Number(id)) ?? 0) + 1);
        }
    }

    return {
        frames: files.length,
        bytes: files.reduce((sum, name) => sum + statSync(join(framesDir, name)).size, 0),
        perDisplay,
    };
}

/**
 * The recording ended on failed captures or an error. Its record, its state file and its notice are written already;
 * the rejection makes the recorder process (`record run`) report the failure too.
 */
export class RecorderFailedError extends Error {
    constructor(readonly state: RecorderState) {
        super(state.warning ?? `the recording stopped: ${state.stopReason}`);
        this.name = "RecorderFailedError";
    }
}

export interface RecorderNote {
    title: string;
    message: string;
    open?: string;
}

/** What the recorder uses beside the store, so a test can replace each part. */
export interface RecorderDeps {
    scheduleLevels: (sample: (atMs: number) => void, intervalMs: number) => () => void;
    recorder: FrameRecorder;
    toJpeg: JpegConverter;
    /** Starts the meeting's OCR worker (a process of its own); the recorder never waits on it or fails by it. */
    startOcr: (store: MeetingStore, meetingId: string) => void;
    notify: (note: RecorderNote) => Promise<void>;
    /** Where the live recording entry goes (the genesis-tools root's `recordings/live/` by default). */
    liveDir?: string;
    pieceSec: number;
    /** When the continuous sound is tried again after it failed; unset: the times of the shared recorder. */
    soundRetry?: SoundRetryTiming;
    failurePauseMs: number;
    /** How long the stop waits for the sound left in the piece folders (30 s by default). */
    salvageDeadlineMs?: number;
}

export function defaultOcrLanguages(): string[] {
    return languageSettings(meetingsConfigSchema.parse({})).ocr;
}

/** The recorder's own parts; `runRecorder` adds the OCR worker start (`ocr-worker.ts` reads the recorder state). */
export function defaultDeps(capture: MeetingsConfig["global"]["capture"]): Omit<RecorderDeps, "startOcr"> {
    return {
        scheduleLevels(sample, intervalMs) {
            const timer = setInterval(() => sample(Date.now()), intervalMs);
            return () => clearInterval(timer);
        },
        recorder: frameRecorderFor(capture),
        toJpeg: sipsJpeg,
        notify: async (note) => {
            await sendNotification({ ...note, group: "meetings" }).catch((err: unknown) =>
                log.warn({ err }, "notification failed")
            );
        },
        pieceSec: capture.pieceSec,
        failurePauseMs: FAILURE_PAUSE_MS,
    };
}

/** The frame recorder the settings choose, with the pinned ax-tool. */
export function frameRecorderFor(capture: MeetingsConfig["global"]["capture"]): FrameRecorder {
    return FRAME_RECORDERS[capture.backend]({
        axTool: async (options) => [await ensurePinnedBinaryAsync(options)],
    });
}

export function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** What `record run` passes the recorder. */
export interface RunRecorderOptions {
    minSeparation?: number;
    store: MeetingStore;
    meetingId: string;
    capture: MeetingsConfig["global"]["capture"];
    /** The Vision OCR languages of the meeting language (`languages.<code>.ocr`); the default language's when omitted. */
    ocrLanguages?: string[];
    /** The live grant read that ruled out frames for this run. */
    withoutScreen?: string;
    /** `person` when omitted. */
    startedBy?: RecordingStarter;
    /** Seconds until a pause of a person's recording is said once; zero or omitted: never. The watcher says it for its own. */
    pauseReminderSec?: number;
    /** Overrides `capture.displays`. */
    display?: DisplayPolicy;
    /** Overrides `capture.recorders.<backend>.audio.sources`. */
    audio?: AudioSource[];
    deps?: Partial<RecorderDeps>;
}

/** The recorder's own keys of a capture request (`capture.recorders.<backend>`), without its sound and never-capture handling. */
export type NativeKeys = Omit<ReturnType<typeof recorderSettings>, "audio" | "neverCapture">;
