import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { abortableSleep } from "@genesiscz/utils/async";
import { type JobInfo, JobRegistry, type JobStep } from "@genesiscz/utils/jobs";
import { logger } from "@genesiscz/utils/logger";
import {
    type AudioCaptureChange,
    type AudioSegment,
    type AudioSession,
    type AudioSystemPath,
    type RecorderAudioOptions,
    recordsAudioSession,
} from "./audio-session";
import {
    type CaptureBlockersStatus,
    type NeverCaptureAction,
    type StreamReason,
    streamReason,
    usedFrameSource,
} from "./capture-blockers";
import {
    type AudioDevices,
    type AudioSource,
    type AudioState,
    type DisplayEntry,
    type DisplayMode,
    type DisplaySelection,
    type PauseOptions,
    RecorderControl,
    type RecorderMethod,
    type RecorderSettings,
    type RecorderSettingsPatch,
    type RecorderState,
    type RecorderStatus,
    type RecordingMarker,
    RPC_ERRORS,
    RpcError,
    refuseMarker,
    type SettingsAnswer,
    type StopAnswer,
} from "./control";
import { DisplayBook, type DisplayInterval } from "./display-book";
import type { DisplayChoice } from "./display-choice";
import { type RecordingFinish, runRecordingFinish } from "./finish";
import { type LiveEntry, type LiveEntryChange, type LiveEvent, LiveRecordingServer } from "./live";
import type { MicrophoneChange, MicrophoneFollow } from "./microphone";
import {
    type AudioOwnership,
    PieceCaptures,
    type PieceCapturesOptions,
    type PieceOutcome,
    type SessionCapture,
    type SettingsChange,
    type SettingsScope,
    type SoundLane,
} from "./session";
import type { PieceTarget } from "./targets";
import {
    type CaptureBlocker,
    CaptureError,
    type CaptureRequest,
    type FrameRecorder,
    type FrameSource,
    type LiveCapture,
    MAX_CAPTURE_SECONDS,
    type ScreenshotPaceEvent,
    type UsedFrameSource,
} from "./types";

const { log } = logger.scoped("screen-recorder-recording");

/** When the continuous sound is tried again after the screen pieces took the sound over. */
export interface SoundRetryTiming {
    /** The wait before the first, second, … try; the last one repeats. Each try opens capture streams, so it backs off. */
    delaysMs: readonly number[];
    /** How long a try may take to show the first sample of every source. */
    proofMs: number;
    /** How long the system sound tap may stay without a sample when nothing plays: it gives none until something does. */
    quietMs: number;
    /** A continuous sound that ran this long before it stopped starts again at the first delay. */
    healthyMs: number;
}
const SOUND_RETRY: SoundRetryTiming = {
    delaysMs: [60_000, 120_000, 300_000, 600_000],
    proofMs: 30_000,
    quietMs: 5_000,
    healthyMs: 600_000,
};

/** What a sound session may tell the recording. One on trial keeps its news until it takes the sound over. */
interface SoundGate {
    open: boolean;
    retired: boolean;
    microphone?: MicrophoneChange;
    path?: AudioSystemPath;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * One recording of a frame recorder, run the same way for every kind (the meetings recorder, the library recording):
 * the live socket, the pieces one after the other (pause and resume, the stop, the failure backoff, the piece length)
 * and the ordered finish. A kind plugs in through its `RecorderConfig`: what each piece records, what a piece's outcome
 * means, what it keeps of the frames, and its finish steps.
 */

export interface ManagedRecordingOptions {
    /** Readiness the caller already established, so a capture does not prepare the same recorder twice. */
    readiness?: Promise<void>;
    recorder: FrameRecorder;
    session: ConstructorParameters<typeof LiveRecordingServer>[0];
}

/**
 * Sends a sound change (a mute, a microphone) to the captures waiting between two pieces, so the next piece still fits
 * them. One that cannot take it stops: the next piece then starts a new capture with the new sound. Returns those that
 * took it.
 */
async function changeLanes(
    lanes: readonly SoundLane[],
    change: (live: LiveCapture) => Promise<void> | undefined
): Promise<LiveCapture[]> {
    const took = await Promise.all(
        lanes.map(async (lane) => {
            try {
                const sent = change(lane.live);

                if (!sent) {
                    throw new Error("the waiting capture has no such live command");
                }

                await sent;
                return [lane.live];
            } catch (error) {
                log.debug({ error }, "a waiting capture did not take the sound change; it stops");
                lane.close();
                return [];
            }
        })
    );
    return took.flat();
}

/** The live socket of a recording and the recorder behind it, prepared once. */
export class ManagedRecording {
    readonly live: LiveRecordingServer;
    private readiness?: Promise<void>;

    constructor(private readonly options: ManagedRecordingOptions) {
        this.live = new LiveRecordingServer(options.session);
        this.readiness = options.readiness;
    }

    ready(): Promise<void> {
        this.readiness ??= this.options.recorder.available().then((available) => {
            if (!available.ok) {
                throw new CaptureError(
                    "unavailable",
                    `the ${this.options.recorder.id} recorder is not available: ${available.reason}`
                );
            }
        });
        return this.readiness;
    }

    async capture(...args: Parameters<FrameRecorder["capture"]>): ReturnType<FrameRecorder["capture"]> {
        args[1]?.throwIfAborted();
        await this.ready();
        args[1]?.throwIfAborted();
        return this.options.recorder.capture(...args);
    }

    /** A capture for many pieces, when the recorder keeps its stream across them (`FrameRecorder.startLong`). */
    async long(...args: Parameters<FrameRecorder["startLong"]>): ReturnType<FrameRecorder["startLong"]> {
        args[1]?.throwIfAborted();
        await this.ready();
        args[1]?.throwIfAborted();
        return this.options.recorder.startLong(...args);
    }
}

/** How a piece went for a kind's failure rule: it recorded, it failed, or neither (a pause or a stop came). */
export type PieceVerdict = "recorded" | "failed" | "neither";

/** What a piece came to: its outcome, or the error its planning or the piece threw. */
export interface PieceResult {
    outcome?: PieceOutcome;
    error?: unknown;
}

/** When failed pieces end a recording, and how long it waits after one. */
/** The methods every frame recording serves; a kind adds its own (the library recording's `discard`). */
export const FRAME_RECORDING_METHODS = [
    "status",
    "pause",
    "resume",
    "stop",
    "displays.list",
    "displays.add",
    "displays.remove",
    "displays.switch",
    "displays.mode",
    "jobs.list",
    "audio.list",
    "audio.mute",
    "audio.setInput",
    "marker.add",
    "settings.get",
    "settings.set",
] as const satisfies readonly RecorderMethod[];

/**
 * A verdict rule for the meetings recorder: only a capture that threw a `CaptureError` fails a piece (a missing
 * display included); any other error (a cleanup that fails) ends the recording. A frame that cannot be converted
 * never gets here: the meetings run skips it. A piece cut by a pause or a stop is neither.
 */
export function captureErrorVerdict(piece: PieceResult, now: { paused: boolean; stopping: boolean }): PieceVerdict {
    const { outcome, error } = piece;
    const failure =
        error ?? (outcome && !outcome.recorded && !now.paused && !now.stopping ? outcome.lastError : undefined);

    if (failure === undefined) {
        return outcome?.recorded ? "recorded" : "neither";
    }

    if (failure instanceof CaptureError) {
        return "failed";
    }

    throw failure;
}

/** A verdict rule for the library recording: a piece that kept no frame failed, whatever the cause; an error ends it. */
export function emptyPieceVerdict(piece: PieceResult): PieceVerdict {
    if (piece.error !== undefined) {
        throw piece.error;
    }

    return piece.outcome && piece.outcome.frames > 0 ? "recorded" : "failed";
}

export interface PieceFailureRule {
    /** Failed pieces in a row after which the recording ends, unless `keepTrying` says the failure passes. */
    max: number;
    /** The wait after a failed piece; a stop cuts it short. `backoffMs` replaces it when given. */
    pauseMs: number;
    /** The wait after the `failures`-th failed piece in a row (a growing backoff). */
    backoffMs?(failures: number): number;
    /**
     * Whether `max` failures in a row of this kind still keep the recording: a binary being rebuilt, a capture that
     * timed out. False (or absent) ends the recording through `gaveUp`.
     */
    keepTrying?(error: unknown): boolean;
    /** `max` failures in a row that `keepTrying` keeps: said once per run of failures; `recorded` follows a recovery. */
    struggling?(count: number, error: unknown): Promise<void> | void;
    /** The verdict on a piece. Throwing ends the recording with that error (`hooks.onError`). */
    verdict(piece: PieceResult, now: { paused: boolean; stopping: boolean }): PieceVerdict;
    /** `max` pieces failed in a row, so the recording ends; `error` is the last failure's. */
    gaveUp(count: number, error: unknown): void;
    /** A piece recorded. */
    recorded?(): Promise<void>;
}

/** `14:07`, for a warning a person reads. */
function clockTime(at: Date): string {
    return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** The keys of a capture request a kind adds beside the shared settings (its recorder's own). */
export type PieceRequestExtras = Partial<Omit<CaptureRequest, "target" | "outDir" | "hooks" | "audio" | "durationSec">>;

/** How the live calls of a kind answer where the recorders differ. */
export interface RecorderControlsConfig {
    /**
     * `refused`: once it stops, a second stop and every change are refused. `answered`: a second stop answers with the
     * same finish, and a change still applies.
     */
    whileStopping: "refused" | "answered";
    /** The error code a sound call answers for a source (or the microphone) this recording does not record. */
    unrecordedSource: number;
    settings: {
        scope: SettingsScope;
        /** Which live commands a change needs: `settingsChange` (by value) or `patchChange` (by the keys given). */
        change: (before: RecorderSettings, after: RecorderSettings, patch: RecorderSettingsPatch) => SettingsChange;
    };
}

export interface RecorderHooks {
    onAudioChange?: (change: AudioCaptureChange) => void;
    onSoundPath?: (sound: RecordingSoundPath) => void;
    /** A closed continuous sound file has been kept in the recording's audio ledger. */
    onAudioSegment?: (segment: AudioSegment) => void;
    onAudioLevels?: RecorderAudioOptions["onLevels"];
    onAudioWarning?: (warning: string) => void;
    /** The microphone of the continuous sound: the first one, each change, and that none records. */
    onMicrophone?: (change: MicrophoneChange) => void;
    /** What the status says about never-capture windows changed (`RecorderConfig.neverCapture`). */
    onCaptureBlockers?: (status: CaptureBlockersStatus) => void;
    /** Before the first piece, once the socket listens; a throw ends the recording (`onError`). */
    beforeLoop?: () => Promise<void> | void;
    /** After the last piece, before the finish. */
    afterLoop?: () => Promise<void> | void;
    /** `beforeLoop`, a piece or a verdict threw: the recording ends and finishes. */
    onError?: (error: unknown) => void;
    /** `at`: when the pause was asked for; the running piece converts its frames after that. */
    onPaused?: (at: string, requestedBy: NonNullable<PauseOptions["requestedBy"]> | "control") => void;
    onResumed?: () => void;
    /** After each piece that did not end the recording. */
    afterPiece?: () => void;
    /** The recorded displays changed, or an interval opened or closed (a state file follows them). */
    onDisplays?: () => void;
    /**
     * What the kind does with each capture (its frames, its errors, its files), after the core kept its display
     * intervals.
     */
    captures: Omit<PieceCapturesOptions["hooks"], "onLive">;
}

/** A marker as `marker.add` answers it, with the wall-clock time it was added. */
export interface AddedMarker extends RecordingMarker {
    /** ISO time of the call. */
    at: string;
}

/**
 * Where a kind keeps the markers of `marker.add`. A marker's `atMs` is wall-clock time since the movie's time 0: the
 * proxy shows each frame at its own time and holds it until the next, so a pause stays in the movie as a held frame.
 */
export interface RecorderMarkersConfig {
    /** Wall-clock ms of the movie's time 0, the time the kind's frame times count from. Default: the recording's start. */
    originMs?: () => number;
    /**
     * Saves the marker where the editor reads the recording's own markers, before the call answers, so a crash keeps
     * it. A throw refuses the marker.
     */
    save: (marker: AddedMarker) => Promise<void> | void;
}

export interface RecorderFinishConfig<S> {
    kind: string;
    /** The finish job's id; one is made when it is omitted. */
    id?: string;
    initial: S;
    /**
     * The name of a first step that waits for the captures to end, so the finish (and its job) starts with the stop.
     * Without it the finish starts once the captures have ended.
     */
    capturesStep?: string;
    steps: JobStep<S>[];
    answer: (state: S, job: string) => StopAnswer;
    /** The stop answer when a step threw (it may first save the failure); without it a waiting stop fails. */
    failed?: (error: unknown, job: string) => StopAnswer | Promise<StopAnswer>;
    /** Why the recording ended, for the socket's `ended` event. */
    closeReason: () => string | undefined;
    /**
     * Set: a waiting stop gets the answer at once and the socket closes this long after. Unset: a waiting stop settles
     * once the socket has closed (the socket still delivers the answer).
     */
    closeAfterMs?: number;
}

/** Everything a recorder kind decides; the rest of the run is the core's. */
export interface RecorderConfig<S> {
    kind: string;
    methods: readonly RecorderMethod[];
    recorder: FrameRecorder;
    /** Readiness the caller already established. */
    readiness?: Promise<void>;
    live: {
        id: string;
        title: string;
        folder: string;
        dir?: string;
        /**
         * The displays the entry names, which the kind then keeps up to date. Without it the entry names the displays
         * of the running captures.
         */
        displays?: () => Array<{ id: number; name: string }>;
    };
    /** What an earlier run of the same recording saw: its display intervals and the names of its displays. */
    history?: { intervals?: readonly DisplayInterval[]; names?: Iterable<[number, string]> };
    /** What the captures and the OCR use at the start; `settings.set` changes it while the recording runs. */
    settings: RecorderSettings;
    /** The sound it records; a recorder without sound records none. */
    audio: AudioState;
    /** Unset preserves the shared core's continuous session behavior; Meetings passes its own setting. */
    audioMode?: "pieces" | "session";
    /** Unset: the times of the recorder. */
    soundRetry?: SoundRetryTiming;
    /** The microphone of the continuous sound follows the call or the default input. Unset: it stays. */
    microphoneFollow?: MicrophoneFollow;
    /** Capture only an independent audio session. Never open a display or fall back to frame pieces. */
    soundOnly?: boolean;
    /** SIGTERM and SIGINT stop the recording while its captures run (a recorder process of its own). */
    stopOnSignals?: boolean;
    /** Which displays it records, and what the display calls do. */
    displays: DisplayChoice;
    /**
     * Read after `hooks.beforeLoop`, where a kind can look for never-capture windows first: the frame source of each
     * piece, the sound path of the sound session, and the status the pieces then keep up to date. Unset: the stream.
     */
    neverCapture?: () => NeverCaptureSetup | undefined;
    /** The frames the kind has kept so far; the live count adds those the running captures announced. */
    keptFrames: () => number;
    pieces: {
        dir: string;
        /** The length of one piece; at most `MAX_CAPTURE_SECONDS`. */
        sec: number;
        /** The recording ends by itself this long after its start; without it, it runs until a stop. */
        maxMs?: number;
        audioOwnership: AudioOwnership;
        /** The recorder's own keys of a capture that starts now (read at its start). */
        request?: (settings: RecorderSettings) => PieceRequestExtras;
        failures: PieceFailureRule;
    };
    controls: RecorderControlsConfig;
    markers: RecorderMarkersConfig;
    hooks: RecorderHooks;
    finish: RecorderFinishConfig<S>;
}

/**
 * A kind's configuration written on its own, outside the recording: given the recording it configures, so its hooks
 * reach the recording's jobs, events and display book. `new FrameRecording(definition)` runs it.
 */
export type RecorderDefinition<S> = (recording: FrameRecording<S>) => RecorderConfig<S>;

/** How a recording handles displays with a never-capture window, as its kind decided before the loop. */
export interface NeverCaptureSetup {
    action: NeverCaptureAction;
    /** The frame source of every new piece. */
    frameSource: FrameSource;
    /** The sound session takes the system sound through the Core Audio tap first. */
    preferTap: boolean;
    /** What the status says at the start; unset while there is nothing to say (no blocker, nothing quit). */
    status?: CaptureBlockersStatus;
}

/** Declares a recorder kind's configuration; the identity, so the config is typed where it is written. */
export function defineRecorderConfig<S>(definition: RecorderDefinition<S>): RecorderDefinition<S> {
    return definition;
}

export type RecordingSoundPath =
    | { path: "session"; sources: AudioSource[] }
    | { path: "pieces"; since?: string; reason?: string };

export class FrameRecording<S = unknown> extends RecorderControl {
    readonly kind: string;
    readonly methods: readonly RecorderMethod[];
    readonly startedAt = new Date();
    /** The post-processing jobs (the OCR of a piece, the finish), shown by `jobs.list` and the progress events. */
    readonly jobs: JobRegistry;
    /** The captures of the running piece. */
    readonly captures: PieceCaptures;
    /** Which displays it records and when. */
    readonly displayBook: DisplayBook;
    /** Settles once the finish and the socket's close have ended, whoever stopped the recording. */
    readonly finished: Promise<StopAnswer>;
    private session?: ManagedRecording;
    private phase: RecorderState = "recording";
    private stopRequested = false;
    /** The capture loop has ended: the finish runs, nothing changes any more. */
    private ended = false;
    private wake?: () => void;
    private readonly backoff = new AbortController();
    private pieceSec: number;
    private loop?: Promise<void>;
    private finishing?: RecordingFinish;
    private readonly finishJob: string;
    private readonly answered = Promise.withResolvers<StopAnswer>();
    private readonly completed = Promise.withResolvers<StopAnswer>();
    private current: RecorderSettings;
    private sound: AudioState;
    private soundSession?: AudioSession;
    /** A microphone a person chose whose first sound has not come. */
    private chosenMic?: string;
    private readonly closingSound = new Set<Promise<void>>();
    private capturesReplacedForSound?: Set<SessionCapture>;
    private startingSound?: Promise<void>;
    private lastSoundRestart = -Infinity;
    /** Whether a continuous sound session ever ran, so the fallback note says "stopped" or "did not start". */
    private soundSessionRan = false;
    private readonly soundAbort = new AbortController();
    /** When the running continuous sound took over, for the backoff of the next try (`performance.now()`). */
    private soundSince?: number;
    private soundRetryTimer?: ReturnType<typeof setTimeout>;
    /** Set by a fallback that can pass, unlike a tool without `audio-record`. */
    private soundRetryable = false;
    /** Tries since the continuous sound last ran well; the next delay grows with them. */
    private soundRetries = 0;
    /** The running try of the continuous sound beside the pieces, and how to end it. */
    private soundTrial?: { abort: AbortController; done: Promise<void> };
    /** Mutes, microphone choices and pauses in progress: a try would start with the state of before them. */
    private soundChanging = 0;
    /** When a piece last recorded system sound that is not silence. */
    private pieceHeardSystemAt = -Infinity;
    /** When a piece's meter last measured the system sound, silent or not. Without it, silence proves nothing. */
    private pieceMeteredSystemAt = -Infinity;
    private readonly soundNotes: string[] = [];
    private currentSoundPath: RecordingSoundPath = { path: "pieces" };
    private readonly marked: RecordingMarker[] = [];
    /** The never-capture handling the kind chose before the loop, read once after `beforeLoop`. */
    private neverCaptureSetup?: NeverCaptureSetup;
    private blockers?: CaptureBlockersStatus;
    private reportedSoundPath?: AudioSystemPath;
    /**
     * The frame source each capture target's newest capture reported (a follow-focus capture has one target whatever
     * display it shows), and why it streamed.
     */
    private readonly frameSources = new Map<number, { frames: UsedFrameSource; reason?: StreamReason }>();
    /** The screenshot pace each display's running capture reported last. */
    private readonly screenshotPaces = new Map<number, ScreenshotPaceEvent>();
    protected readonly config: RecorderConfig<S>;

    /** A definition is called once, here; its hooks run only after `open()`. */
    constructor(source: RecorderConfig<S> | RecorderDefinition<S>) {
        super();
        const config = typeof source === "function" ? source(this) : source;
        this.config = config;
        this.kind = config.kind;
        this.methods = config.methods;
        this.jobs = new JobRegistry((event) => this.emit("progress", { ...event }));
        this.finishJob = config.finish.id ?? `${config.finish.kind}-${randomUUID().slice(0, 8)}`;
        this.finished = this.completed.promise;
        void this.finished.catch((error: unknown) =>
            log.warn({ error, id: config.live.id }, "the recording's post-processing failed")
        );
        void this.answered.promise.catch(() => undefined);
        this.pieceSec = this.pieceLength();
        this.current = config.settings;
        this.sound = config.audio;
        this.displayBook = new DisplayBook(config.history);
        const kind = config.hooks.captures;
        this.captures = new PieceCaptures({
            capture: (request, signal) => this.managed().capture(request, signal),
            long: (request, signal) => this.managed().long(request, signal),
            // The last piece stops its long capture instead of rotating it into a folder no piece would take.
            continues: () => !this.stopRequested && this.remainingMs() > 0,
            pieceDir: config.pieces.dir,
            request: () => ({
                activeFps: this.current.activeFps,
                idleFps: this.current.idleFps,
                thresholdPercent: this.current.threshold,
                maxLongSidePx: this.current.maxLongSide,
                ...config.pieces.request?.(this.current),
                ...(this.neverCaptureSetup ? { frameSource: this.neverCaptureSetup.frameSource } : {}),
                durationSec: this.pieceSec,
            }),
            // A muted source is left out of a new capture, so its start-up buffers never reach the file; an unmute adds
            // it live where the recorder can (`LiveCapture.addSource`), else it restarts the captures with it. A
            // capture without the microphone gets no microphone device either.
            audio: () => {
                if (this.currentSoundPath.path === "session") {
                    return undefined;
                }

                const sources = this.sound.sources.filter((source) => !this.sound.muted[source]);
                const micDevice = sources.includes("mic") ? this.sound.micDevice : undefined;
                return config.recorder.supports.audio && sources.length > 0
                    ? { sources, ...(micDevice ? { micDeviceId: micDevice } : {}) }
                    : undefined;
            },
            audioOwnership: config.pieces.audioOwnership,
            hooks: {
                onLevels:
                    config.hooks.onAudioLevels &&
                    ((block) => {
                        if (block.system !== null) {
                            this.pieceMeteredSystemAt = performance.now();
                        }

                        if (block.system) {
                            this.pieceHeardSystemAt = performance.now();
                        }

                        config.hooks.onAudioLevels?.(block);
                    }),
                // The displays first: opening the interval saves the kind's state, which then names every display.
                onStart: (capture) => {
                    this.syncDisplays();

                    if (this.displayBook.start(capture)) {
                        this.config.hooks.onDisplays?.();
                    }

                    // The interval ends when the capture is told to stop, not when its post-processing ends.
                    capture.controller.signal.addEventListener("abort", () => this.closeDisplay(capture), {
                        once: true,
                    });
                    kind.onStart?.(capture);
                },
                onFrame: (capture, frame) => {
                    const displayId = frame.displayId ?? capture.target.displayId;

                    if (!capture.controller.signal.aborted) {
                        this.openDisplay(capture, displayId);
                        this.syncDisplays();
                    }

                    // Frames count as they land; the kind keeps them when the capture returns.
                    const at = new Date().toISOString();
                    capture.streamed += 1;
                    this.update({ frames: this.liveFrames(), lastFrameAt: at });
                    this.emit("frame", { displayId, at, file: frame.path });
                    kind.onFrame?.(capture, frame);
                },
                onLive: (_capture, channel) => {
                    if (this.phase === "paused") {
                        channel.pause();
                    }
                },
                onFrameSource: (capture, event) => {
                    // A capture that streams has no pace; one that takes screenshots reports its own next.
                    if (event.source === "stream") {
                        this.screenshotPaces.delete(capture.target.displayId);
                    }

                    this.noteNeverCapture({
                        target: capture.target.displayId,
                        frames: event.source,
                        reason: streamReason({ seen: event.neverCapture, audio: capture.audio }),
                        apps: event.neverCapture,
                    });
                },
                onScreenshotPace: (capture, event) => {
                    this.screenshotPaces.set(capture.target.displayId, event);
                    this.noteNeverCapture({});
                },
                onResult: async (capture, result) => {
                    this.displayBook.align(capture, result);
                    this.closeDisplay(capture);

                    if (result.frameSource) {
                        this.noteNeverCapture({
                            target: capture.target.displayId,
                            frames: result.frameSource,
                            reason: streamReason({ seen: result.neverCapture ?? [], audio: capture.audio }),
                            apps: result.neverCapture ?? [],
                        });
                    }

                    try {
                        return await kind.onResult?.(capture, result);
                    } finally {
                        // Its frames are the kind's now (kept, or dropped with an error).
                        capture.streamed = 0;
                        this.update({ frames: this.liveFrames() });
                    }
                },
                onError: (capture, error, outcome) => {
                    this.closeDisplay(capture);

                    if (this.screenshotPaces.delete(capture.target.displayId)) {
                        this.noteNeverCapture({});
                    }

                    // A soundless process interrupted before its first frame can exit without a result.
                    if (!this.capturesReplacedForSound?.has(capture)) {
                        kind.onError?.(capture, error, outcome);
                    }
                },
                onSettled: (capture) => {
                    // The capture left `running`: the recorded displays drop it now, not at the next frame.
                    this.syncDisplays();
                    kind.onSettled?.(capture);
                },
            },
        });
    }

    /** The recorded displays follow the running captures. */
    private syncDisplays(): void {
        const before = this.displayBook.recorded?.map((one) => one.id).join(",") ?? "";

        if (!this.displayBook.sync(this.captures.running)) {
            return;
        }

        const recorded = this.displayBook.recorded ?? [];
        log.info({ from: before, to: recorded.map((one) => one.id).join(",") }, "recorded displays changed");

        if (!this.config.live.displays) {
            this.update({ displays: recorded });
        }

        // A client's menu marks the recorded displays: a change made by another client, a follow-focus move or an
        // unplugged display reaches it this way, and it reads displays.list again.
        this.emit("displays", { recorded: recorded.map((one) => one.id) });
        this.config.hooks.onDisplays?.();
    }

    /** The capture records `displayId` from now (a start, a live switch, a frame of another display). */
    private openDisplay(capture: SessionCapture, displayId: number): void {
        if (this.displayBook.open(capture, displayId)) {
            this.config.hooks.onDisplays?.();
        }
    }

    /** The frames kept so far and those each running capture announced and has not returned yet. */
    liveFrames(): number {
        return (
            this.config.keptFrames() + [...this.captures.running.values()].reduce((sum, one) => sum + one.streamed, 0)
        );
    }

    private closeDisplay(capture: SessionCapture): void {
        this.displayBook.close(capture);
        this.config.hooks.onDisplays?.();
    }

    /** Opens the live socket and starts recording; the finish follows when the captures end. */
    open(): void {
        const { config } = this;
        this.session = new ManagedRecording({
            recorder: config.recorder,
            readiness: config.readiness,
            session: {
                id: config.live.id,
                kind: config.kind,
                title: config.live.title,
                folder: config.live.folder,
                dir: config.live.dir,
                displays: config.live.displays?.(),
                control: this,
            },
        });
        this.loop = this.run();
        void this.loop.then(() => this.beginFinish());
    }

    get state(): RecorderState {
        return this.phase;
    }

    get recorder(): FrameRecorder {
        return this.config.recorder;
    }

    /** What the captures and the OCR use now. */
    get settings(): RecorderSettings {
        return this.current;
    }

    /** The sound it records now (a copy). */
    get audio(): AudioState {
        return { ...this.sound, muted: { ...this.sound.muted } };
    }

    get soundPath(): RecordingSoundPath {
        return structuredClone(this.currentSoundPath);
    }

    /** The markers this recording took, in the order they were added. */
    get markers(): readonly RecordingMarker[] {
        return this.marked;
    }

    /** A recorder that turned out to have no sound: the recording records frames only. */
    protected recordNoSound(): void {
        this.sound = { ...this.sound, sources: [] };
    }

    /** The running captures, by the display each records. */
    get running(): Map<number, SessionCapture> {
        return this.captures.running;
    }

    get paused(): boolean {
        return this.phase === "paused";
    }

    /** A stop was asked for, or the capture loop has ended: the recording only finishes now. */
    get stopping(): boolean {
        return this.stopRequested || this.ended;
    }

    /** The live entry as it is now; undefined before the socket opened. */
    get entry(): LiveEntry | undefined {
        return this.session?.live.current;
    }

    update(change: LiveEntryChange): void {
        this.session?.live.update(change);
    }

    emit(event: LiveEvent, params: Record<string, unknown>): void {
        this.session?.live.emit(event, params);
    }

    async status(): Promise<RecorderStatus> {
        const entry = this.entry;

        if (!entry) {
            throw new RpcError(RPC_ERRORS.internal, "the recording has not started");
        }

        return {
            kind: entry.kind,
            title: entry.title,
            state: entry.state,
            displays: entry.displays,
            frames: entry.frames,
            ...(entry.lastFrameAt ? { lastFrameAt: entry.lastFrameAt } : {}),
            ...(entry.warning ? { warning: entry.warning } : {}),
            ...(entry.warnings?.length ? { warnings: entry.warnings } : {}),
            ...(entry.folder ? { folder: entry.folder } : {}),
            ...(this.blockers ? { captureBlockers: this.blockers } : {}),
        };
    }

    /** The never-capture status of the recording, kept up to date from its captures and its sound session. */
    get captureBlockers(): CaptureBlockersStatus | undefined {
        return this.blockers;
    }

    /**
     * A capture or the sound session said which way it takes the frames or the sound, and which never-capture windows
     * it saw. The status changes, and its kind hears of it, only when something in it changed.
     */
    private noteNeverCapture(change: {
        /** The capture's target display (`PieceTarget.displayId`). */
        target?: number;
        frames?: UsedFrameSource;
        /** Why it streamed, when `frames` is the stream. */
        reason?: StreamReason;
        apps?: readonly CaptureBlocker[];
        sound?: AudioSystemPath;
    }): void {
        const setup = this.neverCaptureSetup;

        if (!setup) {
            return;
        }

        // Kept apart from the status: the path can be reported before there is a status to hold it.
        this.reportedSoundPath = change.sound ?? this.reportedSoundPath;

        if (change.target !== undefined && change.frames) {
            this.frameSources.set(change.target, {
                frames: change.frames,
                ...(change.frames === "stream" && change.reason ? { reason: change.reason } : {}),
            });
        }

        const before = this.blockers;
        const apps = [...(before?.apps ?? [])];

        for (const app of change.apps ?? []) {
            const known = apps.findIndex((one) => one.name === app.name && one.bundleId === app.bundleId);
            const displays = [...new Set([...(known >= 0 ? apps[known].displays : []), ...app.displays])].sort(
                (a, b) => a - b
            );
            const row = { name: app.name, ...(app.bundleId ? { bundleId: app.bundleId } : {}), displays };

            if (known >= 0) {
                apps[known] = row;
            } else {
                apps.push(row);
            }
        }

        // The slowest screenshot pace of the running captures, while slow screenshots stretch one.
        const paced = [...this.screenshotPaces.values()].reduce<ScreenshotPaceEvent | undefined>(
            (slowest, one) => (one.everySec !== undefined && one.everySec > (slowest?.everySec ?? 0) ? one : slowest),
            undefined
        );
        const sources = [...this.frameSources.values()];
        const frames = sources.length > 0 ? usedFrameSource(sources.map((one) => one.frames)) : before?.frames;
        // The strongest reason of the captures that streamed: a fixable one first, then "none was on screen".
        const reasons = new Set(sources.map((one) => one.reason));
        const why =
            setup.frameSource !== "auto" || frames !== "stream"
                ? undefined
                : sources.length === 0
                  ? before?.streamReason
                  : (["sound", "other", "no-window"] as const).find((reason) => reasons.has(reason));
        const next: CaptureBlockersStatus = {
            apps,
            action: setup.action,
            frames: frames ?? "stream",
            sound: this.sound.sources.includes("system")
                ? (change.sound ?? this.reportedSoundPath ?? before?.sound ?? "stream")
                : "none",
            quit: before?.quit ?? [],
            ...(why ? { streamReason: why } : {}),
            ...(paced?.everySec !== undefined
                ? { screenshotPace: { everySec: paced.everySec, screenshotSec: paced.screenshotSec } }
                : {}),
        };

        if (!before && next.apps.length === 0) {
            return;
        }

        if (before && isDeepStrictEqual(before, next)) {
            return;
        }

        this.blockers = next;
        this.config.hooks.onCaptureBlockers?.(next);
    }

    pause(options?: PauseOptions): Promise<{ state: RecorderState }> {
        return this.changingSound(() => this.pauseNow(options));
    }

    private async pauseNow(options?: PauseOptions): Promise<{ state: RecorderState }> {
        if (this.stopping) {
            throw new RpcError(RPC_ERRORS.alreadyStopped, "the recording is stopping");
        }

        if (this.phase === "paused") {
            throw new RpcError(RPC_ERRORS.alreadyPaused, "the recording is already paused");
        }

        await this.startingSound;
        await this.soundSession?.pause();
        const at = new Date().toISOString();
        this.phase = "paused";
        // A capture with a live channel pauses in place; any other ends its piece.
        this.captures.pause();
        this.update({ state: "paused" });
        this.config.hooks.onPaused?.(at, options?.requestedBy ?? "control");
        return { state: "paused" };
    }

    async resume(): Promise<{ state: RecorderState }> {
        if (this.phase !== "paused" || this.stopping) {
            throw new RpcError(RPC_ERRORS.notPaused, "the recording is not paused");
        }

        await this.startingSound;
        await this.soundSession?.resume();
        this.phase = "recording";
        this.captures.resume();
        this.update({ state: "recording" });
        this.config.hooks.onResumed?.();
        this.wake?.();
        this.scheduleSoundRetry();
        return { state: "recording" };
    }

    async stop(options: { wait?: boolean } = {}): Promise<StopAnswer> {
        if (this.stopRequested && this.config.controls.whileStopping === "refused") {
            throw new RpcError(RPC_ERRORS.alreadyStopped, "the recording is already stopping");
        }

        this.requestStop();

        if (options.wait === false) {
            return { state: "stopping", job: this.finishJob };
        }

        return this.answered.promise;
    }

    /** Ends the recording (a stop call, a signal): the running captures return what they kept, and the finish follows. */
    requestStop(): void {
        if (!this.stopRequested) {
            this.config.hooks.onAudioChange?.({ kind: "stop", atMs: Date.now() });
        }
        this.stopRequested = true;
        this.phase = "stopping";
        this.update({ state: "stopping" });
        this.captures.abortAll();
        this.soundAbort.abort();
        clearTimeout(this.soundRetryTimer);
        this.backoff.abort();
        this.wake?.();

        if (this.config.finish.capturesStep) {
            this.beginFinish();
        }
    }

    /** Marks this moment at its time in the movie; the kind saves the marker before the call answers. */
    override async addMarker(label: string): Promise<RecordingMarker> {
        if (this.phase !== "recording") {
            refuseMarker(this.phase);
        }

        const now = Date.now();
        const originMs = this.config.markers.originMs?.() ?? this.startedAt.getTime();
        const marker: RecordingMarker = { atMs: Math.round(now - originMs), label };
        this.marked.push(marker);

        try {
            await this.config.markers.save({ ...marker, at: new Date(now).toISOString() });
        } catch (error) {
            this.marked.splice(this.marked.indexOf(marker), 1);
            log.warn({ error, id: this.config.live.id, marker }, "the marker could not be saved");
            throw new RpcError(RPC_ERRORS.internal, `the marker could not be saved: ${errorText(error)}`);
        }

        log.debug({ id: this.config.live.id, marker }, "recording marker added");
        return marker;
    }

    override async listJobs(): Promise<JobInfo[]> {
        return this.jobs.list();
    }

    override async getSettings(): Promise<SettingsAnswer> {
        return { settings: this.current, audio: this.audio };
    }

    override async setSettings({ rate, ...patch }: RecorderSettingsPatch): Promise<SettingsAnswer> {
        this.refuseWhileStopping();

        if (rate !== undefined) {
            throw new RpcError(
                RPC_ERRORS.unsupported,
                'a frames recording keeps an idle rate of 0.1–5 fps; rate: "same" is for a movie, so set idleFps instead'
            );
        }

        const before = this.current;
        this.current = { ...before, ...patch, ocr: { ...before.ocr, ...patch.ocr } };
        // Each capture takes the change live or restarts (the scope says which); ax-tool has no live heartbeat
        // command, so a change of it restarts. No capture running: the next piece takes it.
        const applied = await this.captures
            .applySettings({
                change: this.config.controls.settings.change(before, this.current, patch),
                settings: this.current,
                scope: this.config.controls.settings.scope,
            })
            .catch((error: unknown) => {
                // A capture refused it: the old settings stay, and every capture restarts with them, also one that
                // took part of the change live already.
                this.current = before;
                this.captures.abortAll();
                throw error;
            });
        log.info({ id: this.config.live.id, settings: this.current, applied }, "recorder settings changed");
        return { settings: this.current, audio: this.audio, applied };
    }

    override async listAudioDevices(): Promise<AudioDevices> {
        try {
            return await this.config.recorder.audioDevices();
        } catch (error) {
            throw new RpcError(RPC_ERRORS.unsupported, errorText(error));
        }
    }

    override muteAudio(source: AudioSource, muted: boolean): Promise<AudioState> {
        return this.changingSound(() => this.applyMute(source, muted));
    }

    private async applyMute(source: AudioSource, muted: boolean): Promise<AudioState> {
        this.refuseWhileStopping();
        await this.startingSound;

        if (!this.sound.sources.includes(source)) {
            throw new RpcError(this.config.controls.unrecordedSource, `this recording records no ${source} sound`);
        }

        if (this.sound.muted[source] === muted) {
            return this.audio;
        }

        const keepMute = () => {
            this.sound = { ...this.sound, muted: { ...this.sound.muted, [source]: muted } };
            this.config.hooks.onAudioChange?.({ kind: "mute", atMs: Date.now(), source, muted });
            return this.audio;
        };
        if (this.soundSession) {
            await this.soundSession.mute(source, muted);
            return keepMute();
        }

        // A capture muted live unmutes live; one started without the source adds it live when its recorder can
        // (ax-tool --until-stop), so no stream stops or starts. Otherwise new captures add it.
        if (!muted) {
            if (await this.captures.unmuteLive(source, source === "mic" ? this.sound.micDevice : undefined)) {
                log.info({ id: this.config.live.id, source }, "audio unmuted live");
                return keepMute();
            }

            const audio = keepMute();
            log.info({ id: this.config.live.id, source }, "audio unmuted; the piece restarts");
            this.captures.abortAll();
            return audio;
        }

        const owners = [...this.captures.running.values()].filter((one) => one.audio);

        if (owners.some((one) => !one.live?.mute)) {
            throw new RpcError(RPC_ERRORS.unsupported, `the running capture cannot mute ${source}`);
        }

        const results = await Promise.allSettled(owners.map((one) => one.live?.mute?.(source, true)));
        const refused = results.find((one) => one.status === "rejected");

        if (refused) {
            // A capture that took the mute would stay silent while the state says unmuted: restart them all.
            if (results.some((one) => one.status === "fulfilled")) {
                for (const one of owners) {
                    one.controller.abort();
                }
            }

            throw new RpcError(RPC_ERRORS.internal, errorText(refused.reason));
        }

        const lanes = this.captures.soundLanes(source);

        // Awaited only with a lane to reach: the meetings recorder mutes a refused microphone without awaiting it, and
        // the capture it restarts next must already see the mute.
        const took = lanes.length > 0 ? await changeLanes(lanes, (live) => live.mute?.(source, true)) : [];
        const late = this.recordsUnreached(source, [...owners.map((one) => one.live), ...took]);
        log.info({ id: this.config.live.id, source, late }, "audio muted");
        const audio = keepMute();

        if (late) {
            this.captures.abortAll();
        }

        return audio;
    }

    override setAudioInput(deviceId: string): Promise<AudioState> {
        return this.changingSound(() => this.chooseAudioInput(deviceId));
    }

    private async chooseAudioInput(deviceId: string): Promise<AudioState> {
        this.refuseWhileStopping();
        await this.startingSound;

        if (!this.sound.sources.includes("mic")) {
            throw new RpcError(this.config.controls.unrecordedSource, "this recording records no microphone");
        }

        const devices = await this.listAudioDevices();

        if (!devices.inputs.some((device) => device.id === deviceId)) {
            throw new RpcError(RPC_ERRORS.unknownDevice, `no input device ${deviceId}; see audio.list`);
        }

        const atMs = Date.now();
        const applyInput = (notYet?: { resumed: false }) => {
            this.sound = { ...this.sound, micDevice: deviceId };
            this.config.hooks.onAudioChange?.({ kind: "device", source: "mic", atMs, untilMs: Date.now(), ...notYet });
            return this.audio;
        };
        if (this.soundSession) {
            // The session answers once the device is open. Its take-over event says that sound arrived.
            this.chosenMic = deviceId;
            await this.soundSession.setMic(deviceId);
            return applyInput({ resumed: false });
        }

        const owners = [...this.captures.running.values()].filter((one) => one.audio);
        const lanes = this.captures.soundLanes("mic");

        // Muted before these captures started, the mic is in none of them: the unmute restarts them, and the new ones
        // open this input, so nothing is sent or restarted now. A capture muted live still has its mic and switches,
        // also while it waits between two pieces.
        if (this.sound.muted.mic && lanes.length === 0 && !owners.some((one) => one.audioSources.includes("mic"))) {
            log.info({ id: this.config.live.id, deviceId }, "microphone chosen while muted; used at the unmute");
            return applyInput({ resumed: false });
        }

        if ((owners.length === 0 && lanes.length === 0) || !owners.every((one) => one.live?.setMic)) {
            // The captures restart, so those that record the sound again use the new microphone.
            const audio = applyInput({ resumed: false });
            this.captures.abortAll();
            return audio;
        }

        await Promise.all(owners.map((one) => one.live?.setMic?.(deviceId))).catch((error: unknown) => {
            throw new RpcError(RPC_ERRORS.internal, errorText(error));
        });
        const took = lanes.length > 0 ? await changeLanes(lanes, (live) => live.setMic?.(deviceId)) : [];
        const late = this.recordsUnreached("mic", [...owners.map((one) => one.live), ...took]);
        const audio = applyInput();

        if (late) {
            log.info(
                { id: this.config.live.id, deviceId },
                "a capture started during the switch; the captures restart"
            );
            this.captures.abortAll();
        }

        return audio;
    }

    /**
     * Whether a capture records `source` as it was before a sound change: it started while the commands were out, and it
     * goes on in none of the processes that took the change. The captures then restart.
     */
    private recordsUnreached(source: AudioSource, reached: ReadonlyArray<LiveCapture | undefined>): boolean {
        return [...this.captures.running.values()].some(
            (one) => one.audio && one.audioSources.includes(source) && !reached.includes(one.live)
        );
    }

    override listDisplays(): Promise<DisplayEntry[]> {
        return this.config.displays.list(this);
    }

    override addDisplay(displayId: number): Promise<DisplaySelection> {
        return this.config.displays.add(this, displayId);
    }

    override removeDisplay(displayId: number): Promise<DisplaySelection> {
        return this.config.displays.remove(this, displayId);
    }

    override switchDisplay(displayId: number): Promise<DisplaySelection> {
        return this.config.displays.switchTo(this, displayId);
    }

    override setDisplayMode(mode: DisplayMode): Promise<DisplaySelection> {
        return this.config.displays.mode(this, mode);
    }

    /**
     * Moves the running capture onto another display without a restart, when it has a live channel: the other
     * captures end. `none`: no capture can; `ended`: the capture ended while the switch was in flight.
     */
    async switchLive(target: PieceTarget): Promise<"live" | "ended" | "none"> {
        // The capture that records the sound moves: stopping it would leave the piece silent.
        const captures = [...this.captures.running.values()];
        const only = captures.find((one) => one.audio) ?? captures[0];
        const others = captures.filter((one) => one !== only);

        if (!only?.live || only.target.target.kind !== "display") {
            return "none";
        }

        try {
            await only.live.switchDisplay(target.displayId);
        } catch (error) {
            throw new RpcError(
                error instanceof CaptureError && error.kind === "display-missing"
                    ? RPC_ERRORS.unknownDisplay
                    : RPC_ERRORS.internal,
                errorText(error)
            );
        }

        if (this.captures.running.get(only.target.displayId) !== only) {
            return "ended";
        }

        for (const other of others) {
            other.controller.abort();
        }

        this.captures.running.delete(only.target.displayId);
        only.target = target;
        this.openDisplay(only, target.displayId);
        this.captures.running.set(target.displayId, only);
        this.syncDisplays();
        return "live";
    }

    /** A change while it stops: refused by a kind that refuses changes then (`controls.whileStopping`). */
    refuseWhileStopping(): void {
        if (this.config.controls.whileStopping === "refused" && this.stopping) {
            throw new RpcError(RPC_ERRORS.alreadyStopped, "the recording is stopping");
        }
    }

    private managed(): ManagedRecording {
        if (!this.session) {
            throw new Error("the recording has not started");
        }

        return this.session;
    }

    private async startSound(): Promise<void> {
        const { hooks, recorder } = this.config;

        if (!recorder.supports.audio || this.sound.sources.length === 0 || this.stopRequested) {
            return;
        }

        hooks.onSoundPath?.(this.currentSoundPath);

        if (this.config.audioMode === "pieces") {
            return;
        }

        if (!recordsAudioSession(recorder)) {
            this.fallBackSound("the native recorder has no audio-record command", { retry: false });
            return;
        }

        let session: AudioSession | undefined;
        let startupFailureAt: number | undefined;
        const gate: SoundGate = { open: true, retired: false };

        try {
            session = await recorder.startAudioSession({
                ...this.soundOptions(gate),
                paused: this.paused,
                signal: this.soundAbort.signal,
                onFailure: (error) => {
                    if (gate.retired || this.soundAbort.signal.aborted) {
                        return;
                    }

                    // A retired writer can still deliver its final files. A failure during startup rejects the start.
                    gate.retired = true;
                    if (!session) {
                        startupFailureAt = Date.now();
                        return;
                    }

                    this.soundDied(session, error);
                },
            });
            if (session) {
                this.soundAbort.signal.throwIfAborted();
                if (session.failureReason) {
                    throw session.failureReason;
                }
            }
        } catch (error) {
            const atMs = startupFailureAt ?? Date.now();
            gate.retired = true;
            await session
                ?.stop()
                .catch((stopError: unknown) => log.debug({ stopError }, "failed audio setup cleaned up"));
            if (this.soundAbort.signal.aborted) {
                throw error;
            }

            log.warn({ error }, "the continuous sound session did not start");
            hooks.onAudioChange?.({ kind: "failure", atMs, reason: errorText(error) });
            this.fallBackSound(errorText(error));
            return;
        }

        if (!session) {
            gate.retired = true;
            this.fallBackSound("the native recorder has no audio-record command", { retry: false });
            return;
        }

        this.adoptSoundSession(session);
    }

    /** What every sound session of this recording starts with, and where its news goes while `gate` is open. */
    private soundOptions(gate: SoundGate): RecorderAudioOptions {
        const { hooks } = this.config;
        return {
            folder: this.config.live.folder,
            outDir: join(this.config.pieces.dir, `audio-session-${randomUUID()}`),
            request: { sources: this.sound.sources, micDeviceId: this.sound.micDevice },
            withoutScreen: this.config.soundOnly,
            preferTap: this.neverCaptureSetup?.preferTap === true,
            microphoneFollow: this.config.microphoneFollow,
            muted: this.sound.sources.filter((source) => this.sound.muted[source]),
            onMicrophone: (change) => {
                gate.microphone = change;

                if (gate.open && !gate.retired) {
                    this.microphoneChanged(change);
                }
            },
            onSystemPath: (path) => {
                gate.path = path;

                if (gate.open && !gate.retired) {
                    this.noteNeverCapture({ sound: path });
                }
            },
            onSegment: (segment) => hooks.onAudioSegment?.(segment),
            onLevels:
                hooks.onAudioLevels &&
                ((block) => {
                    if (gate.open && !gate.retired) {
                        hooks.onAudioLevels?.(block);
                    }
                }),
            onWarning: (warning) => {
                if (gate.open && !gate.retired) {
                    this.soundWarning(warning);
                } else {
                    log.debug({ warning }, "a sound session that is not in use warned");
                }
            },
        };
    }

    /** A session that recorded well for `healthyMs` ends the growing waits between tries. */
    private forgetRetriesAfterAHealthySession(): void {
        if (this.soundSince !== undefined && performance.now() - this.soundSince >= this.soundRetryTiming.healthyMs) {
            this.soundRetries = 0;
        }
    }

    private adoptSoundSession(session: AudioSession): void {
        // A restart at once replaces the session that just ended, and its age would be lost with its start time.
        this.forgetRetriesAfterAHealthySession();
        this.soundSession = session;
        this.soundSessionRan = true;
        this.soundSince = performance.now();
        this.sound = { ...this.sound, sources: [...session.sources] };
        this.currentSoundPath = { path: "session", sources: [...session.sources] };
        this.config.hooks.onSoundPath?.(this.currentSoundPath);
    }

    /** The continuous sound in use stopped: one restart at once, else the screen pieces take the sound over. */
    private soundDied(session: AudioSession, error: Error): void {
        this.soundSession = undefined;
        log.warn({ error }, "the continuous sound session stopped");
        // Cleanup has its own deadline. A killed process must not delay opening the replacement.
        const closing = session.stop().then(
            () => undefined,
            (stopError: unknown) => log.debug({ stopError }, "failed audio session cleaned up")
        );
        this.closingSound.add(closing);
        void closing.finally(() => this.closingSound.delete(closing));
        this.startingSound = this.restartSound(error).catch((restartError: unknown) => {
            if (!this.soundAbort.signal.aborted) {
                this.fallBackSound(errorText(restartError));
            }
        });
    }

    /** A try of the continuous sound copies the mutes and the microphone of its start, so a change of them ends it. */
    private async changingSound<T>(change: () => Promise<T>): Promise<T> {
        this.soundChanging += 1;
        this.soundTrial?.abort.abort();

        try {
            return await change();
        } finally {
            this.soundChanging -= 1;
        }
    }

    private get soundRetryTiming(): SoundRetryTiming {
        return this.config.soundRetry ?? SOUND_RETRY;
    }

    /** The pieces hold the sound after a failure, and the continuous sound can still come back. */
    private get soundCanReturn(): boolean {
        return this.currentSoundPath.path === "pieces" && this.soundRetryable && !this.stopping;
    }

    private scheduleSoundRetry(): void {
        // A paused recording gives no sample that could prove a try. The resume schedules it.
        if (!this.soundCanReturn || this.paused || this.soundTrial) {
            return;
        }

        const { delaysMs } = this.soundRetryTiming;
        const delayMs = delaysMs[Math.min(this.soundRetries, delaysMs.length - 1)]!;
        clearTimeout(this.soundRetryTimer);
        this.soundRetryTimer = setTimeout(() => {
            if (!this.soundCanReturn || this.paused) {
                return;
            }

            if (this.soundChanging > 0) {
                this.scheduleSoundRetry();
                return;
            }

            const abort = new AbortController();
            this.soundTrial = { abort, done: this.trySound(abort.signal) };
            void this.soundTrial.done.finally(() => {
                this.soundTrial = undefined;
                this.scheduleSoundRetry();
            });
        }, delayMs);
    }

    /**
     * Tries the continuous sound while the pieces record on, so a try that fails costs no sound. It takes over only
     * once every source gave a sample. From that sample on its files own the source, and the pieces, which stop a
     * moment later, are cut there (`cutAtHandover`): no second is missing and none counts twice.
     */
    private async trySound(cancelled: AbortSignal): Promise<void> {
        const { recorder } = this.config;
        const gate: SoundGate = { open: false, retired: false };
        const options = this.soundOptions(gate);
        const signal = AbortSignal.any([this.soundAbort.signal, cancelled]);
        const heard = new Map<AudioSource, number>();
        let news = Promise.withResolvers<void>();
        const wake = () => {
            news.resolve();
            news = Promise.withResolvers<void>();
        };
        let session: AudioSession | undefined;
        let tookOver = false;

        try {
            if (!recordsAudioSession(recorder)) {
                return;
            }

            session = await recorder.startAudioSession({
                ...options,
                trial: true,
                signal,
                onFirstSound: (source, atMs) => {
                    heard.set(source, atMs);
                    wake();
                },
                onFailure: (error) => {
                    if (tookOver && session && !gate.retired && !this.soundAbort.signal.aborted) {
                        gate.retired = true;
                        this.soundDied(session, error);
                    }

                    wake();
                },
            });

            if (!session) {
                return;
            }

            await this.soundProof({ session, heard, gate, signal, news: () => news.promise });
            signal.throwIfAborted();
            // First, and it throws when a held file cannot be kept: the pieces then record on and nothing is cut.
            // Before the handover is noted: a crash between the two then leaves doubled sound, never a hole.
            session.accept();
            tookOver = true;
            this.takeSoundOver({ session, heard, gate });
        } catch (error) {
            if (cancelled.aborted) {
                log.info({ id: this.config.live.id }, "a change of the sound ended a try of the continuous sound");
            } else if (!this.soundAbort.signal.aborted) {
                this.soundRetries += 1;
                log.warn(
                    { error, tries: this.soundRetries, id: this.config.live.id },
                    "the continuous sound cannot take over yet; the screen pieces record on"
                );
            }
        } finally {
            if (!tookOver) {
                gate.retired = true;
                await session?.stop().catch((error: unknown) => log.debug({ error }, "a sound try was cleaned up"));
                // The pieces hold the same sound, and a file left here would be salvaged beside them.
                rmSync(options.outDir, { recursive: true, force: true });
            }
        }
    }

    /** Settles once the session on trial records what the pieces record; throws when it does not in time. */
    private async soundProof(trial: {
        session: AudioSession;
        heard: ReadonlyMap<AudioSource, number>;
        gate: SoundGate;
        signal: AbortSignal;
        news: () => Promise<void>;
    }): Promise<void> {
        const { session, heard, gate, signal } = trial;
        const { proofMs, quietMs } = this.soundRetryTiming;
        const startedAt = performance.now();
        let othersAt: number | undefined;

        while (true) {
            signal.throwIfAborted();

            if (session.failureReason) {
                throw session.failureReason;
            }

            const absent = this.sound.sources.find(
                (source) => !this.sound.muted[source] && !session.sources.includes(source)
            );

            if (absent) {
                throw new Error(`the continuous sound records no ${absent} sound`);
            }

            if (gate.microphone?.microphone === null) {
                throw new Error(`the continuous sound has no microphone: ${gate.microphone.cause ?? "none is there"}`);
            }

            const silent = session.sources.filter((source) => !heard.has(source));
            const now = performance.now();

            if (silent.length === 0) {
                return;
            }

            const left = startedAt + proofMs - now;

            if (left <= 0) {
                throw new Error(
                    `the continuous sound gave no ${silent.join(" or ")} sample within ${proofMs / 1000} s`
                );
            }

            let waitMs = left;

            // The tap gives its first sample when something plays. A piece that heard something says the tap is deaf, and
            // only a piece that measured the sound can say that nothing played.
            if (silent.every((source) => source === "system") && gate.path === "tap") {
                othersAt ??= now;

                if (this.pieceMeteredSystemAt >= startedAt && this.pieceHeardSystemAt < startedAt) {
                    const quietLeft = othersAt + quietMs - now;

                    if (quietLeft <= 0) {
                        return;
                    }

                    waitMs = Math.min(left, quietLeft);
                }
            }

            const wait = new AbortController();
            const stop = () => wait.abort();
            signal.addEventListener("abort", stop, { once: true });
            void trial.news().then(stop);
            await abortableSleep(waitMs, wait.signal).catch(() => undefined);
            signal.removeEventListener("abort", stop);
        }
    }

    private takeSoundOver(trial: {
        session: AudioSession;
        heard: ReadonlyMap<AudioSource, number>;
        gate: SoundGate;
    }): void {
        const { session, heard, gate } = trial;
        const { hooks } = this.config;
        const untilMs = Date.now();
        this.soundTrial = undefined;
        // Counts until it ran well, so a session that keeps dying after its take-over is tried less and less often.
        this.soundRetries += 1;

        gate.open = true;
        this.adoptSoundSession(session);

        for (const source of session.sources) {
            const firstMs = heard.get(source);
            hooks.onAudioChange?.({
                kind: "handover",
                source,
                atMs: Math.min(firstMs ?? untilMs, untilMs),
                untilMs,
                ...(firstMs === undefined ? { quiet: true } : {}),
            });
        }

        if (gate.path) {
            this.noteNeverCapture({ sound: gate.path });
        }

        if (gate.microphone) {
            this.microphoneChanged(gate.microphone);
        }

        this.soundWarning(`The continuous sound records again since ${clockTime(new Date(untilMs))}.`);
        this.replaceCapturesForSound();
    }

    /** The running captures end with what they have, and the next pieces start with the sound of now. */
    private replaceCapturesForSound(): void {
        if (this.phase !== "stopping" && this.captures.running.size > 0) {
            this.capturesReplacedForSound = new Set(this.captures.running.values());
            this.captures.abortAll();
        }
    }

    private microphoneChanged(change: MicrophoneChange): void {
        const { microphone, lostMs, cause } = change;
        const atMs = Date.parse(change.at);
        const { microphone: before, ...sound } = this.sound;
        this.sound = { ...sound, ...(microphone ? { microphone } : {}) };
        log.info({ id: this.config.live.id, before: before?.name, ...change }, "the microphone of the recording");
        const chosen = microphone !== null && microphone.id === this.chosenMic;
        if (chosen) {
            this.chosenMic = undefined;
        }

        if (!microphone) {
            const reason = cause ?? "no microphone";
            this.config.hooks.onAudioChange?.({ kind: "failure", source: "mic", atMs, reason });
            this.soundWarning(`No microphone recorded from ${clockTime(new Date(atMs))} on: ${reason}.`);
        } else if (lostMs) {
            this.config.hooks.onAudioChange?.({
                kind: "device",
                source: "mic",
                atMs: atMs - lostMs,
                untilMs: atMs,
                reason: cause,
                lost: true,
            });
        } else if (chosen) {
            this.config.hooks.onAudioChange?.({ kind: "device", source: "mic", atMs, untilMs: atMs });
        }

        this.emit("microphone", { ...change });
        this.config.hooks.onMicrophone?.(change);
    }

    private async restartSound(error: Error): Promise<void> {
        this.config.hooks.onAudioChange?.({ kind: "failure", atMs: Date.now(), reason: error.message });
        const now = performance.now();
        if (now - this.lastSoundRestart < 60_000) {
            this.fallBackSound(`${error.message}; the sound session already restarted within the last minute`);
            return;
        }
        this.lastSoundRestart = now;
        const at = new Date();
        const time = clockTime(at);
        this.soundWarning(
            `The continuous sound stopped at ${time} (${error.message}); an immediate restart was requested.`
        );
        await this.startSound();
    }

    private fallBackSound(reason: string, options: { retry?: boolean } = {}): void {
        if (this.config.soundOnly) {
            this.config.hooks.onError?.(new Error(`Sound recording failed: ${reason}`));
            this.requestStop();
            return;
        }

        if (this.currentSoundPath.path === "pieces" && this.currentSoundPath.reason) {
            return;
        }

        const now = new Date();
        const time = clockTime(now);
        this.currentSoundPath = { path: "pieces", since: now.toISOString(), reason };
        this.soundRetryable = options.retry !== false;

        this.forgetRetriesAfterAHealthySession();
        this.soundSince = undefined;
        // Each piece opens a microphone of its own and does not say which.
        this.sound = { ...this.sound, microphone: undefined };
        // Also while it is paused: a capture without sound would go on without it after the resume.
        this.replaceCapturesForSound();
        this.config.hooks.onSoundPath?.(this.currentSoundPath);
        // The pieces take the system sound with their display stream.
        this.noteNeverCapture({ sound: "stream" });
        // No fixed gap is promised: the sound between two pieces is missing, and how much depends on the pieces.
        this.soundWarning(
            this.soundSessionRan
                ? `The continuous sound stopped at ${time} (${reason}). The sound is recorded inside the screen pieces since then; sound between two pieces can be missing.`
                : `The continuous sound did not start at ${time} (${reason}). The sound is recorded inside the screen pieces; sound between two pieces can be missing.`
        );
        this.scheduleSoundRetry();
    }

    private soundWarning(warning: string): void {
        if (this.soundNotes.includes(warning)) {
            return;
        }

        this.soundNotes.push(warning);
        log.warn({ id: this.config.live.id, warning }, "recording sound warning");
        this.update({ warnings: [...this.soundNotes] });
        this.config.hooks.onAudioWarning?.(warning);
    }

    private async run(): Promise<void> {
        const { hooks } = this.config;
        const onSignal = () => this.requestStop();

        if (this.config.stopOnSignals) {
            process.on("SIGTERM", onSignal);
            process.on("SIGINT", onSignal);
        }

        try {
            await hooks.beforeLoop?.();
            this.neverCaptureSetup = this.config.neverCapture?.();
            this.blockers = this.neverCaptureSetup?.status;
            await this.managed().ready();
            this.startingSound = this.startSound();
            await this.startingSound;
            if (this.config.soundOnly) {
                if (!this.soundSession && !this.stopRequested) {
                    throw new Error("The sound recorder did not start.");
                }
                if (!this.stopRequested) {
                    await new Promise<void>((resolve) =>
                        this.soundAbort.signal.addEventListener("abort", () => resolve(), { once: true })
                    );
                }
            } else {
                await this.capturePieces();
            }
        } catch (error) {
            log.debug({ error, id: this.config.live.id }, "the recording's capture loop ended on an error");
            if (!(this.stopRequested && error instanceof Error && error.name === "AbortError")) {
                hooks.onError?.(error);
            }
        } finally {
            // A long capture that waits for a piece the loop will not start stops, and its frames are kept.
            await this.captures.close();

            if (!this.stopRequested) {
                hooks.onAudioChange?.({ kind: "stop", atMs: Date.now() });
            }
            this.soundAbort.abort();
            clearTimeout(this.soundRetryTimer);
            await this.soundTrial?.done;
            await this.startingSound?.catch((error: unknown) =>
                log.debug({ error }, "audio startup ended with the loop")
            );
            await Promise.all(this.closingSound);
            try {
                await this.soundSession?.stop();
            } catch (error) {
                hooks.onError?.(error);
            }

            this.ended = true;
            this.phase = "stopping";
            this.update({ state: "stopping" });
            process.off("SIGTERM", onSignal);
            process.off("SIGINT", onSignal);

            try {
                await hooks.afterLoop?.();
            } catch (error) {
                log.warn({ error, id: this.config.live.id }, "the recording's cleanup after the loop failed");
                hooks.onError?.(error);
            }
        }
    }

    private async capturePieces(): Promise<void> {
        const rule = this.config.pieces.failures;
        let failures = 0;

        while (!this.stopRequested && this.remainingMs() > 0) {
            if (this.phase === "paused") {
                await this.whilePaused();
                continue;
            }

            const piece = await this.capturePiece();
            const now = { paused: this.paused, stopping: this.stopping };
            const verdict = piece ? rule.verdict(piece, now) : "neither";

            if (verdict === "recorded") {
                failures = 0;
                await rule.recorded?.();
            } else if (verdict === "failed") {
                const error = piece?.error ?? piece?.outcome?.lastError;
                failures += 1;
                log.warn({ err: error, failures, id: this.config.live.id }, "capture piece failed");

                if (failures >= rule.max) {
                    if (!rule.keepTrying?.(error)) {
                        rule.gaveUp(failures, error);
                        return;
                    }

                    if (failures === rule.max) {
                        await rule.struggling?.(failures, error);
                    }
                }

                const pauseMs = rule.backoffMs?.(failures) ?? rule.pauseMs;

                if (pauseMs > 0) {
                    await abortableSleep(pauseMs, this.backoff.signal).catch(() => undefined);
                }
            }

            this.config.hooks.afterPiece?.();
        }
    }

    /** One piece, every target at once; undefined when a pause or a stop came while its targets were read. */
    private async capturePiece(): Promise<PieceResult | undefined> {
        try {
            const targets = await this.config.displays.targets(this);

            if (this.paused || this.stopRequested) {
                return undefined;
            }

            this.pieceSec = this.pieceLength();
            // A capture started while the piece runs (a display added over the socket) joins it.
            const outcome = await this.captures.runPiece(targets);
            if (outcome.frames === 0 && this.capturesReplacedForSound?.size === outcome.count) {
                return undefined;
            }

            return { outcome };
        } catch (error) {
            return { error };
        } finally {
            this.capturesReplacedForSound = undefined;
        }
    }

    private async whilePaused(): Promise<void> {
        await new Promise<void>((resolve) => {
            const remaining = this.remainingMs();
            const timer = Number.isFinite(remaining) ? setTimeout(resolve, Math.max(0, remaining)) : undefined;
            this.wake = () => {
                clearTimeout(timer);
                resolve();
            };

            if (this.phase !== "paused" || this.stopRequested) {
                this.wake();
            }
        });
        this.wake = undefined;
    }

    private remainingMs(): number {
        const { maxMs } = this.config.pieces;
        return maxMs === undefined ? Number.POSITIVE_INFINITY : maxMs - (Date.now() - this.startedAt.getTime());
    }

    /** The piece length, cut to the time left before the recording's end. */
    private pieceLength(): number {
        const sec = Math.min(this.config.pieces.sec, MAX_CAPTURE_SECONDS);
        const remaining = this.remainingMs();
        return Number.isFinite(remaining) ? Math.min(sec, Math.max(1, Math.ceil(remaining / 1000))) : sec;
    }

    private beginFinish(): void {
        if (this.finishing) {
            return;
        }

        const { finish } = this.config;
        const waitForCaptures: JobStep<S>[] = finish.capturesStep
            ? [
                  {
                      name: finish.capturesStep,
                      run: async (ctx) => {
                          await this.loop;
                          return ctx.state;
                      },
                  },
              ]
            : [];
        const finishing = runRecordingFinish<S>({
            jobs: this.jobs,
            kind: finish.kind,
            id: this.finishJob,
            initial: finish.initial,
            steps: [...waitForCaptures, ...finish.steps],
            answer: (state, job) => {
                const answer = finish.answer(state, job);
                return this.soundNotes.length > 0
                    ? { ...answer, notes: [...new Set([...(answer.notes ?? []), ...this.soundNotes])] }
                    : answer;
            },
            failed: finish.failed,
            close: () => this.session?.live.close(finish.closeReason()),
            closeAfterMs: finish.closeAfterMs,
        });
        this.finishing = finishing;
        const completed = finishing.closed.then(() => finishing.answer);
        completed.then(this.completed.resolve, this.completed.reject);
        (finish.closeAfterMs === undefined ? completed : finishing.answer).then(
            this.answered.resolve,
            this.answered.reject
        );
    }
}
