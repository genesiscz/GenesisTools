import { randomUUID } from "node:crypto";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { withTimeout } from "@genesiscz/utils/async";
import { getAudioInfo } from "@genesiscz/utils/audio/probe";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { wrapWithGenesisApp } from "@genesiscz/utils/macos/genesis-app";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { signalProcessTree } from "@genesiscz/utils/process/processes";
import { z } from "zod";
import { type AudioLevelBlock, audioLevelEvent } from "./audio-levels";
import { AUDIO_SOURCES, type AudioSource } from "./control";
import { type MicrophoneChange, type MicrophoneFollow, microphoneEventSchemas } from "./microphone";
import { CaptureError, type CaptureRequest, type FrameRecorder } from "./types";

const { log } = logger.scoped("screen-recorder-audio-session");
const nativeFailure = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() });
const READY_MS = 30_000;
const CONTROL_MS = 5_000;
const STOP_MS = 20_000;

/** P14's audio row. The engine keeps the same ledger for sessions and frame pieces. */
export const audioSegmentSchema = z.object({
    file: z.string().min(1),
    source: z.enum(AUDIO_SOURCES),
    at: z.iso.datetime(),
    durationMs: z.number().finite().nonnegative(),
    mutedSpans: z.array(z.tuple([z.number().nonnegative(), z.number().nonnegative()])),
    lostSpans: z.array(z.tuple([z.number().nonnegative(), z.number().nonnegative()])).optional(),
    lostSpanReasons: z.array(z.string()).optional(),
    zeroAt: z.iso.datetime(),
    kept: z.literal("normal"),
});
export type AudioSegment = z.infer<typeof audioSegmentSchema>;

/** Sample clocks establish the loss. These observations can explain it after a recorder restart. */
export const audioCaptureChangeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("stop"), atMs: z.number() }),
    z.object({
        kind: z.literal("failure"),
        atMs: z.number(),
        reason: z.string(),
        /** Only this source stopped; absent: the whole sound session did. */
        source: z.enum(AUDIO_SOURCES).optional(),
    }),
    z.object({
        kind: z.literal("device"),
        source: z.enum(AUDIO_SOURCES),
        atMs: z.number(),
        untilMs: z.number(),
        /** Why the device changed, when the recorder knows. */
        reason: z.string().optional(),
        /** False: the device was only chosen, and no capture records with it yet. */
        resumed: z.boolean().optional(),
        /** Nothing recorded from `atMs` to `untilMs`; no sound file may exist that could show it. */
        lost: z.boolean().optional(),
    }),
    z.object({ kind: z.literal("mute"), source: z.enum(AUDIO_SOURCES), atMs: z.number(), muted: z.boolean() }),
    /** The continuous sound took a source back from the screen pieces, which recorded on until it proved that it hears. */
    z.object({
        kind: z.literal("handover"),
        source: z.enum(AUDIO_SOURCES),
        /** The first sample of the continuous sound: the pieces own the source before it, and nothing from it on. */
        atMs: z.number(),
        /** When the pieces were told to stop. A piece that started from `atMs` to here holds only doubled sound. */
        untilMs: z.number(),
        /** Nothing had played yet, so the tap had no sample to show. Until its first file there is silence, no loss. */
        quiet: z.boolean().optional(),
    }),
]);
export type AudioCaptureChange = z.infer<typeof audioCaptureChangeSchema>;
export type SoundHandover = Extract<AudioCaptureChange, { kind: "handover" }>;

interface PieceSound {
    durationMs: number;
    mutedSpans: Array<[number, number]>;
    lostSpans?: Array<[number, number]>;
    lostSpanReasons?: string[];
}

/**
 * The sound of a screen piece without what the continuous sound recorded too, so each second has one owner. The file
 * keeps its length; readers go by `durationMs`. Answers the same object when nothing is doubled.
 */
export function cutAtHandover<T extends PieceSound>(
    piece: T,
    options: { source: AudioSource; fromMs: number; changes: readonly AudioCaptureChange[] }
): T {
    const { source, fromMs, changes } = options;
    let lengthMs = piece.durationMs;
    for (const change of changes) {
        if (change.kind === "handover" && change.source === source && fromMs <= change.untilMs) {
            lengthMs = Math.min(lengthMs, Math.max(0, change.atMs - fromMs));
        }
    }

    if (lengthMs === piece.durationMs) {
        return piece;
    }

    const cut = (spans: Array<[number, number]>) =>
        spans.flatMap(
            ([from, to]): Array<[number, number]> => (from < lengthMs ? [[from, Math.min(to, lengthMs)]] : [])
        );
    return {
        ...piece,
        durationMs: lengthMs,
        mutedSpans: cut(piece.mutedSpans),
        ...(piece.lostSpans ? { lostSpans: cut(piece.lostSpans) } : {}),
        ...(piece.lostSpans && piece.lostSpanReasons
            ? { lostSpanReasons: piece.lostSpanReasons.filter((_, i) => piece.lostSpans![i]![0] < lengthMs) }
            : {}),
    };
}

const segmentStartedSchema = audioSegmentSchema.pick({ file: true, source: true, zeroAt: true }).extend({
    event: z.literal("segment-started"),
    primingFrames: z.number().int().nonnegative().optional(),
});

/** The ledger of a folder's closed sound segments, one `AudioSegment` per line. */
const AUDIO_LEDGER = "audio.jsonl";
/**
 * Beside a closed segment while it moves into the folder and its ledger row is appended. A process death between the
 * two steps leaves this marker, and `finishAudioHandoffs` completes the step that did not happen.
 */
const HANDOFF_SUFFIX = ".handoff.json";
/** In the folder of a session on trial (`RecorderAudioOptions.trial`): the screen pieces hold the same sound. */
const TRIAL_MARKER = "sound-trial";
const handoffSchema = z.object({ from: z.string().min(1), row: audioSegmentSchema });

/** Whether `file` lies in the folder of a session that was still on trial, so its sound is in the pieces too. */
export function isSoundOnTrial(file: string): boolean {
    return existsSync(join(dirname(file), TRIAL_MARKER));
}

function ledgerNames(folder: string, file: string): boolean {
    let text: string;
    try {
        text = readFileSync(join(folder, AUDIO_LEDGER), "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return false;
        }
        throw error;
    }
    return text.split("\n").some((line) => {
        if (!line.trim()) {
            return false;
        }
        try {
            return z.object({ file: z.string() }).safeParse(SafeJSON.parse(line, { strict: true })).data?.file === file;
        } catch {
            return false;
        }
    });
}

/**
 * Moves the closed segment `from` (a name in `outDir`) to `row.file` in `folder` and appends its ledger row. The
 * marker written first lets a later `finishAudioHandoffs` complete a handoff that a process death cut in two.
 */
function handOverSegment(outDir: string, folder: string, from: string, row: AudioSegment): void {
    const marker = join(outDir, `${from}${HANDOFF_SUFFIX}`);
    writeFileSync(marker, SafeJSON.stringify({ from, row }));
    renameSync(join(outDir, from), join(folder, row.file));
    try {
        appendFileSync(join(folder, AUDIO_LEDGER), `${SafeJSON.stringify(row)}\n`);
    } catch (error) {
        // Put it back where crash recovery looks, before the piece folder is cleared.
        renameSync(join(folder, row.file), join(outDir, from));
        rmSync(marker, { force: true });
        throw error;
    }
    rmSync(marker, { force: true });
}

/**
 * Completes every segment handoff that a process death interrupted under `dir` (searched recursively): a segment
 * still in its capture folder is moved, and a moved segment without a ledger row gets the row it was closed with.
 * Run it before the files left in `dir` are salvaged or the folder is cleared. Answers the rows it appended.
 */
export function finishAudioHandoffs(dir: string, folder: string): AudioSegment[] {
    let names: string[];
    try {
        names = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(HANDOFF_SUFFIX));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return [];
        }
        throw error;
    }
    const finished: AudioSegment[] = [];
    for (const name of names) {
        const marker = join(dir, name);
        let handoff: z.infer<typeof handoffSchema>;
        try {
            handoff = handoffSchema.parse(SafeJSON.parse(readFileSync(marker, "utf8"), { strict: true }));
        } catch (error) {
            // A marker cut short: the segment is either still in the capture folder, where salvage finds it, or moved.
            log.warn({ marker, error }, "an unreadable sound handoff marker was dropped");
            rmSync(marker, { force: true });
            continue;
        }
        const { from, row } = handoff;
        const source = join(dirname(marker), from);
        const target = join(folder, row.file);
        if (basename(from) !== from || row.file !== `audio/${basename(row.file)}`) {
            log.warn({ marker }, "a sound handoff marker names a file outside its folders; it was dropped");
            rmSync(marker, { force: true });
            continue;
        }
        if (!existsSync(target) && existsSync(source)) {
            mkdirSync(dirname(target), { recursive: true });
            renameSync(source, target);
        }
        if (existsSync(target) && !ledgerNames(folder, row.file)) {
            appendFileSync(join(folder, AUDIO_LEDGER), `${SafeJSON.stringify(row)}\n`);
            finished.push(row);
            log.warn({ file: row.file }, "finished a sound segment handoff that a process death interrupted");
        }
        rmSync(marker, { force: true });
    }
    return finished;
}

const packetPrimingSchema = z.object({
    packets: z
        .array(
            z.object({
                side_data_list: z
                    .array(z.object({ skip_samples: z.number().int().nonnegative().optional() }))
                    .optional(),
            })
        )
        .nonempty(),
});

/** A finalized file already tells the decoder to skip priming; an interrupted fragment does not. */
async function decoderPrimingFrames(file: string): Promise<number> {
    const probe = await boundedCommand({
        command: [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-read_intervals",
            "%+#1",
            "-show_packets",
            "-show_entries",
            "packet_side_data=skip_samples",
            "-of",
            "json",
            file,
        ],
        timeoutMs: 2_000,
        maxBufferBytes: 16_384,
    });
    if (probe.status !== 0) {
        throw new Error(`could not read AAC priming: ${probe.stderr.trim()}`);
    }
    const packet = packetPrimingSchema.parse(SafeJSON.parse(probe.stdout, { strict: true })).packets[0];
    return packet.side_data_list?.reduce((frames, side) => Math.max(frames, side.skip_samples ?? 0), 0) ?? 0;
}

/** Recovery reads the sample clock saved beside the open file, even after the supervisor itself was killed. */
export async function salvagedAudioTiming(file: string): Promise<{
    at: string;
    zeroAt?: string;
    durationMs: number;
    clockGuess?: "file-times";
    durationGuess?: "file-times";
    primingFrames?: number;
    primingGuess?: "unavailable";
}> {
    const stat = statSync(file);
    const startMs = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
    let zeroAt: string | undefined;
    let encoderPriming: number | undefined;
    try {
        const started = segmentStartedSchema.parse(
            SafeJSON.parse(readFileSync(`${file}.json`, "utf8"), { strict: true })
        );
        if (started.file !== basename(file) || !started.file.endsWith(`-${started.source}.m4a`)) {
            throw new Error("the saved sample clock belongs to another segment");
        }
        zeroAt = started.zeroAt;
        encoderPriming = started.primingFrames;
    } catch (error) {
        log.debug({ file, error }, "no saved sample clock; recovery uses the file's times");
    }
    const info = await getAudioInfo(file, { timeoutMs: 2_000 });
    const decoded = Number.isFinite(info.duration) && info.duration > 0;
    const at = zeroAt ?? new Date(startMs).toISOString();
    let primingFrames: number | undefined;
    let primingGuess: "unavailable" | undefined;
    if (zeroAt && info.format === "aac") {
        if (encoderPriming !== undefined && info.sampleRate && info.sampleRate > 0) {
            try {
                primingFrames = Math.max(0, encoderPriming - (await decoderPrimingFrames(file)));
                zeroAt = new Date(Date.parse(zeroAt) - (primingFrames * 1000) / info.sampleRate).toISOString();
            } catch (error) {
                log.warn({ file, error }, "could not correct the salvaged AAC clock for encoder priming");
                primingGuess = "unavailable";
            }
        } else {
            primingGuess = "unavailable";
        }
    }
    return {
        at,
        ...(zeroAt ? { zeroAt } : { clockGuess: "file-times" }),
        durationMs: Math.max(0, Math.round(decoded ? info.duration * 1000 : stat.mtimeMs - startMs)),
        ...(!decoded ? { durationGuess: "file-times" } : {}),
        ...(primingFrames !== undefined ? { primingFrames } : {}),
        ...(primingGuess ? { primingGuess } : {}),
    };
}

const eventSchema = z.discriminatedUnion("event", [
    audioLevelEvent,
    z.object({
        event: z.literal("state"),
        state: z.string(),
        sources: z.array(z.enum(AUDIO_SOURCES)).optional(),
        muted: z.record(z.string(), z.boolean()).optional(),
    }),
    z.object({ event: z.literal("settings"), micDevice: z.string() }),
    z.object({ event: z.literal("warning"), message: z.string() }),
    z.object({ event: z.literal("error"), message: z.string(), code: z.string().optional() }),
    /** How long after its spawn the native session reached a start step (launched, capture-started, first-buffer-mic). */
    z.object({ event: z.literal("timing"), step: z.string(), sinceSpawnMs: z.number().nullable() }),
    /** Which way the system sound comes, said once at the start: the Core Audio tap, or the display stream and why. */
    z.object({ event: z.literal("audio-path"), path: z.enum(["tap", "stream"]), reason: z.string().optional() }),
    ...microphoneEventSchemas,
]);
type AudioEvent = z.infer<typeof eventSchema>;

export interface RecorderAudioOptions {
    withoutScreen?: boolean;
    /**
     * The system sound through the Core Audio tap first (`--prefer-tap`), so the session opens no display stream; the
     * stream when the tap cannot start. A tool without the flag records as before.
     */
    preferTap?: boolean;
    /** The microphone changes with the call or the default input (`--mic-follow`); unset: only `setMic` changes it. */
    microphoneFollow?: MicrophoneFollow;
    folder: string;
    /** Under the piece folder, so P14's salvage sees any file a killed process left open. */
    outDir: string;
    request: NonNullable<CaptureRequest["audio"]>;
    /** Applied by the native process before it accepts its first buffer. */
    muted?: AudioSource[];
    paused?: boolean;
    /** Keeps closed files back until `accept()`: other captures still record the same sound. */
    trial?: boolean;
    signal?: AbortSignal;
    /** A source's first sample is in its file; `atMs` is that sample's wall-clock time. Once per source. */
    onFirstSound?: (source: AudioSource, atMs: number) => void;
    onSegment?: (segment: AudioSegment) => void;
    onWarning?: (warning: string) => void;
    onFailure?: (error: Error) => void;
    onLevels?: (block: AudioLevelBlock) => void;
    /** The way the system sound comes, as the native session says at its start. */
    onSystemPath?: (path: AudioSystemPath, reason?: string) => void;
    /** The microphone it records from: the first one, each change, and that none records. */
    onMicrophone?: (change: MicrophoneChange) => void;
}

export type AudioSystemPath = "tap" | "stream";

type AudioMonitorOptions = Omit<RecorderAudioOptions, "folder" | "outDir"> & { monitorOnly: true };
type SessionOptions = (RecorderAudioOptions | AudioMonitorOptions) & {
    argv: string[];
    launch?: (argv: string[]) => string[];
    segmentSec?: number;
};

/** The native adapter owns the capability; the frame loop never branches on a backend name. */
export function recordsAudioSession(recorder: FrameRecorder): recorder is FrameRecorder & {
    startAudioSession(options: RecorderAudioOptions): Promise<AudioSession | undefined>;
} {
    return "startAudioSession" in recorder && typeof recorder.startAudioSession === "function";
}

/** The only TypeScript owner of audio-record's pipes, commands and closed-file handover. */
export class AudioSession {
    readonly warnings: string[] = [];
    sources: AudioSource[] = [];
    /** The way the system sound comes; unset until the native session says it (an older tool never does). */
    systemPath?: AudioSystemPath;
    /** Why the system sound comes through the display stream, when the session said. */
    systemPathReason?: string;
    private readonly proc;
    private readonly ready = Promise.withResolvers<void>();
    /** When the native process was spawned (`Date.now()`), for the start steps it reports. */
    private spawnedAt = 0;
    private readyLogged = false;
    private readonly done: Promise<void>;
    private pending?: { accepts: (event: AudioEvent) => boolean; resolve: () => void; reject: (error: Error) => void };
    private commands = Promise.resolve();
    private stopping?: Promise<{ segments: number; warnings: string[] }>;
    private failure?: Error;
    private segments = 0;
    /** Closed files of a session on trial; undefined once it was accepted. */
    private held?: Array<{ from: string; row: AudioSegment }>;
    private readonly heard = new Set<AudioSource>();
    private readonly prefix = randomUUID();
    private readonly abort = () => {
        void this.stop().catch((error: unknown) => log.warn({ error }, "audio stop failed"));
    };

    private constructor(private readonly options: SessionOptions) {
        if ("outDir" in options) {
            mkdirSync(options.outDir, { recursive: true });
            mkdirSync(join(options.folder, "audio"), { recursive: true });
            if (options.trial) {
                this.held = [];
                writeFileSync(join(options.outDir, TRIAL_MARKER), "");
            }
        }
        const argv = [
            ...options.argv,
            "audio-record",
            ...(options.withoutScreen ? ["--without-screen"] : []),
            ...(options.preferTap ? ["--prefer-tap"] : []),
            "--sources",
            options.request.sources.join(","),
            ...(options.request.micDeviceId ? ["--mic-device", options.request.micDeviceId] : []),
            ...(options.microphoneFollow
                ? [
                      "--mic-follow",
                      options.microphoneFollow.mode,
                      "--call-apps",
                      options.microphoneFollow.callApps.join(","),
                  ]
                : []),
            ...(options.muted?.length ? ["--muted", options.muted.join(",")] : []),
            ...(options.paused ? ["--paused"] : []),
            ...("outDir" in options ? ["--out", options.outDir] : ["--monitor"]),
            ...(options.onLevels ? ["--levels"] : []),
            "--segment-sec",
            String(options.segmentSec ?? 60),
        ];
        log.debug({ argv }, "starting continuous sound");
        this.spawnedAt = Date.now();
        this.proc = Bun.spawn((options.launch ?? wrapWithGenesisApp)(argv), {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
        });
        const output = this.lines(this.proc.stdout, (line) => this.segment(line));
        const events = this.lines(this.proc.stderr, (line) => this.event(line));
        this.done = this.proc.exited.then(async (code) => {
            if (code !== 0 || !this.stopping) {
                this.fail(new Error(`audio-record exited ${code}${this.stopping ? "" : " before stop"}`));
            }
            await withTimeout(Promise.all([output, events]), 2_000, new Error("audio pipes did not close")).catch(
                (error: unknown) => this.fail(error)
            );
            this.ready.reject(this.failure ?? new Error("audio-record ended before readiness"));
            this.pending?.reject(this.failure ?? new Error("audio-record stopped"));
        });
        void this.ready.promise.catch(() => undefined);
        options.signal?.addEventListener("abort", this.abort, { once: true });
    }

    static async start(options: SessionOptions): Promise<AudioSession> {
        options.signal?.throwIfAborted();
        const session = new AudioSession(options);
        try {
            await withTimeout(
                session.ready.promise,
                READY_MS,
                new CaptureError("timeout", "audio-record did not become ready")
            );
            options.signal?.throwIfAborted();
            return session;
        } catch (error) {
            if (!options.signal?.aborted) {
                session.fail(error);
            }
            await session
                .stop()
                .catch((stopError: unknown) => log.debug({ stopError }, "failed audio startup cleaned up"));
            options.signal?.throwIfAborted();
            throw error;
        }
    }

    private async lines(stream: ReadableStream<Uint8Array>, receive: (line: string) => void): Promise<void> {
        const decoder = new TextDecoder();
        let pending = "";
        try {
            for await (const chunk of stream) {
                pending += decoder.decode(chunk, { stream: true });
                if (pending.length > 1_048_576) {
                    throw new Error("audio-record sent an oversized line");
                }
                const lines = pending.split("\n");
                pending = lines.pop() ?? "";
                for (const line of lines) {
                    if (line.trim()) {
                        receive(line);
                    }
                }
            }
            if (pending.trim()) {
                receive(pending);
            }
        } catch (error) {
            this.fail(error);
        }
    }

    private segment(line: string): void {
        const raw: unknown = SafeJSON.parse(line, { strict: true });
        const failure = nativeFailure.safeParse(raw);
        if (failure.success) {
            throw new CaptureError(
                failure.data.code === "no-permission" ? "no-permission" : "failed",
                failure.data.error
            );
        }

        if (!("outDir" in this.options)) {
            throw new Error("a monitor-only session returned a recording segment");
        }
        const started = segmentStartedSchema.safeParse(raw);
        const row = started.success ? started.data : audioSegmentSchema.parse(raw);
        if (
            basename(row.file) !== row.file ||
            !/^audio-\d+-(mic|system)\.m4a$/.test(row.file) ||
            !this.options.request.sources.includes(row.source)
        ) {
            throw new Error("audio-record sent an invalid segment file");
        }
        if (started.success) {
            writeFileSync(join(this.options.outDir, `${row.file}.json`), SafeJSON.stringify(started.data));
            if (!this.heard.has(row.source)) {
                this.heard.add(row.source);
                this.options.onFirstSound?.(row.source, Date.parse(started.data.zeroAt));
            }
            return;
        }
        const closed = { from: row.file, row: audioSegmentSchema.parse(raw) };
        if (this.held) {
            this.held.push(closed);
            return;
        }
        this.keep(closed);
    }

    private keep({ from, row }: { from: string; row: AudioSegment }): void {
        if (!("outDir" in this.options)) {
            return;
        }
        const kept = { ...row, file: `audio/${this.prefix}-${from}` };
        handOverSegment(this.options.outDir, this.options.folder, from, kept);
        this.segments += 1;
        this.options.onSegment?.(kept);
    }

    /**
     * Ends the trial: the files closed so far and every later one belong to the recording. Throws when the session
     * failed or a held file cannot be kept. The files kept before that stay in the recording; the others stay held.
     */
    accept(): void {
        const held = this.held;
        if (!held || !("outDir" in this.options)) {
            return;
        }
        if (this.failure) {
            throw this.failure;
        }
        rmSync(join(this.options.outDir, TRIAL_MARKER), { force: true });
        try {
            for (const segment of held) {
                this.keep(segment);
            }
        } catch (error) {
            this.fail(error);
            throw error;
        }
        this.held = undefined;
    }

    private event(line: string): void {
        let event: AudioEvent;
        try {
            const parsed = eventSchema.safeParse(SafeJSON.parse(line, { strict: true }));
            if (!parsed.success) {
                log.debug({ line }, "ignoring non-event audio stderr");
                return;
            }
            event = parsed.data;
        } catch (error) {
            log.debug({ error, line }, "ignoring non-JSON audio stderr");
            return;
        }
        if (event.event === "levels") {
            this.options.onLevels?.(event);
        } else if (event.event === "timing") {
            log.info(
                { step: event.step, sinceSpawnMs: event.sinceSpawnMs, sinceSpawnCallMs: Date.now() - this.spawnedAt },
                "sound session start step"
            );
        } else if (event.event === "audio-path") {
            this.systemPath = event.path;
            this.systemPathReason = event.reason;
            log.info({ path: event.path, reason: event.reason }, "system sound path");
            this.options.onSystemPath?.(event.path, event.reason);
        } else if (event.event === "microphone") {
            const { event: _, lostMs, cause, ...microphone } = event;
            this.options.onMicrophone?.({ microphone, at: microphone.at, lostMs, cause });
        } else if (event.event === "microphone-lost") {
            this.options.onMicrophone?.({ microphone: null, at: event.at, cause: event.cause });
        } else if (event.event === "warning") {
            this.warnings.push(event.message);
            this.options.onWarning?.(event.message);
        } else if (event.event === "error") {
            const error = new CaptureError(event.code === "no-permission" ? "no-permission" : "failed", event.message);
            if (this.pending) {
                this.pending.reject(error);
            } else {
                this.fail(error);
            }
        } else {
            if (event.event === "state" && event.sources) {
                this.sources = event.sources;
                if (!this.readyLogged) {
                    this.readyLogged = true;
                    log.info(
                        { readyAfterMs: Date.now() - this.spawnedAt, sources: event.sources },
                        "sound session ready"
                    );
                }
                this.ready.resolve();
            }
            if (this.pending?.accepts(event)) {
                this.pending.resolve();
            }
        }
    }

    private fail(error: unknown): void {
        if (this.failure) {
            return;
        }
        this.failure = error instanceof Error ? error : new Error(String(error));
        this.ready.reject(this.failure);
        this.pending?.reject(this.failure);
        this.options.onFailure?.(this.failure);
    }

    get failureReason(): Error | undefined {
        return this.failure;
    }

    private command(command: Record<string, unknown>, accepts: (event: AudioEvent) => boolean): Promise<void> {
        const result = this.commands.then(async () => {
            if (this.failure) {
                throw this.failure;
            }
            if (this.stopping || this.proc.exitCode !== null) {
                throw new Error("the sound session is stopping");
            }
            const answer = Promise.withResolvers<void>();
            this.pending = { accepts, resolve: () => answer.resolve(), reject: answer.reject };
            try {
                await withTimeout(
                    this.write(command),
                    CONTROL_MS,
                    new CaptureError("timeout", "audio control pipe blocked")
                );
                await withTimeout(
                    answer.promise,
                    CONTROL_MS,
                    new CaptureError("timeout", `audio-record did not acknowledge ${command.cmd}`)
                );
            } catch (error) {
                if (error instanceof CaptureError && error.kind === "timeout") {
                    this.fail(error);
                }
                throw error;
            } finally {
                this.pending = undefined;
            }
        });
        this.commands = result.catch((error: unknown) => log.debug({ error }, "audio command refused"));
        return result;
    }

    private async write(command: Record<string, unknown>): Promise<void> {
        this.proc.stdin.write(`${SafeJSON.stringify(command)}\n`);
        await this.proc.stdin.flush();
    }

    mute(source: AudioSource, muted: boolean): Promise<void> {
        return this.command(
            { cmd: muted ? "mute" : "unmute", source },
            (event) => event.event === "state" && event.muted?.[source] === muted
        );
    }

    setMic(deviceId: string): Promise<void> {
        return this.command(
            { cmd: "set-mic", deviceId },
            (event) => event.event === "settings" && event.micDevice === deviceId
        );
    }

    pause(): Promise<void> {
        return this.command({ cmd: "pause" }, (event) => event.event === "state" && event.state === "paused");
    }

    resume(): Promise<void> {
        return this.command({ cmd: "resume" }, (event) => event.event === "state" && event.state === "recording");
    }

    stop(): Promise<{ segments: number; warnings: string[] }> {
        this.stopping ??= Promise.resolve().then(async () => {
            this.options.signal?.removeEventListener("abort", this.abort);
            try {
                const stopped = async () => {
                    if (this.proc.exitCode === null) {
                        await this.write({ cmd: "stop" }).catch((error: unknown) =>
                            log.debug({ error }, "audio stdin already closed before stop")
                        );
                    }
                    await this.done;
                };
                await withTimeout(stopped(), STOP_MS, new Error("audio-record did not stop within 20s"));
            } catch (error) {
                this.fail(error);
                signalProcessTree(this.proc.pid, { signal: "SIGKILL", includeSelf: true });
                await withTimeout(this.done, 2_000, new Error("audio-record did not exit after SIGKILL")).catch(
                    (killError: unknown) => log.warn({ killError }, "audio process cleanup timed out")
                );
            } finally {
                await withTimeout(
                    Promise.resolve(this.proc.stdin.end()),
                    2_000,
                    new Error("audio stdin did not close")
                ).catch((error: unknown) => log.debug({ error }, "audio stdin closed"));
            }
            if (this.failure) {
                throw this.failure;
            }
            return { segments: this.segments, warnings: [...this.warnings] };
        });
        return this.stopping;
    }
}
