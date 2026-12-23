import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import type { AudioSource, RecorderSettings, RecorderSettingsPatch } from "./control";
import type { PieceTarget } from "./targets";
import {
    type CapturedFrame,
    CaptureError,
    type CaptureHooks,
    type CaptureRequest,
    type CaptureResult,
    type FrameSourceEvent,
    type LiveCapture,
    type LongCapture,
    type ScreenshotPaceEvent,
} from "./types";

const { log } = logger.scoped("screen-recorder-session");

/**
 * The capture coordination of a recording session, shared by the meetings recorder and the library recording: one
 * capture per target in a piece, the sound on one capture or on each, a capture started inside a running piece (a
 * display added over the socket) joining that piece, and the piece ending when every capture has ended. What a
 * client does with a capture's frames, errors and files is its hooks.
 *
 * A recorder that keeps one process and one stream across pieces (`LongCapture`) is never restarted at a piece
 * boundary: the piece rotates it into the next piece's folder, it waits here as a lane until the next piece on its
 * display takes it on, and a lane no piece takes stops as a capture of its own.
 */

/** One running capture of a piece. */
export interface SessionCapture {
    /** What it records now; a live display switch changes it. */
    target: PieceTarget;
    /** The display it started on. */
    readonly startDisplayId: number;
    controller: AbortController;
    /** Commands to the running capture without a restart, when the recorder offers them. */
    live?: LiveCapture;
    /** Frames that landed and were counted live, not kept yet. */
    streamed: number;
    /** This capture records the session's sound. */
    audio: boolean;
    /** The sound sources it started with: a source muted at its start is not among them. */
    audioSources: readonly AudioSource[];
    /** Where its recorder writes (`<pieceDir>/d<display>-<n>`). */
    outDir: string;
    done: Promise<void>;
}

/**
 * How a piece went: `recorded` when any capture returned (even without frames) and its stream did not fail, `frames`
 * how many it kept.
 */
export interface PieceOutcome {
    recorded: boolean;
    frames: number;
    lastError?: unknown;
    /** The captures this piece started, those added during it too. */
    count: number;
}

/** `single`: one capture records the sound, so two never record the same microphone; `every`: each capture does. */
export const AUDIO_OWNERSHIPS = ["single", "every"] as const;
export type AudioOwnership = (typeof AUDIO_OWNERSHIPS)[number];

export interface PieceCapturesOptions {
    capture: (request: CaptureRequest, signal: AbortSignal) => Promise<CaptureResult>;
    /**
     * One capture for many pieces, when the recorder keeps one process and one stream across them; undefined (or no
     * function): one `capture` per piece.
     */
    long?: (request: CaptureRequest, signal: AbortSignal) => Promise<LongCapture | undefined>;
    /** Whether the recording goes on after the piece that ends now; false: a long capture stops instead of rotating. */
    continues?: () => boolean;
    /** Each capture gets `<pieceDir>/d<display>-<n>`, numbered over the whole session. */
    pieceDir: string;
    /** The settings of a capture that starts now (read at its start, so a change reaches the next capture). */
    request: (target: PieceTarget) => Omit<CaptureRequest, "target" | "outDir" | "hooks" | "audio">;
    /** The sound to record now; no sources is none. */
    audio: () => { sources: AudioSource[]; micDeviceId?: string } | undefined;
    audioOwnership: AudioOwnership;
    hooks: {
        onLevels?: CaptureHooks["onLevels"];
        /** The capture is in `running` (the recorded displays may have changed). */
        onStart?: (capture: SessionCapture) => void;
        onFrame?: (capture: SessionCapture, frame: CapturedFrame) => void;
        onLive?: (capture: SessionCapture, channel: LiveCapture) => void;
        /** The frame source the capture chose at its start. */
        onFrameSource?: (capture: SessionCapture, event: FrameSourceEvent) => void;
        onScreenshotPace?: (capture: SessionCapture, event: ScreenshotPaceEvent) => void;
        /**
         * The capture returned; the piece waits for this to finish (frames kept, tracks moved). `false`: it kept none
         * of them, so they do not count in `PieceOutcome.frames`.
         */
        onResult?: (capture: SessionCapture, result: CaptureResult) => Promise<boolean | undefined>;
        onError?: (capture: SessionCapture, error: unknown, outcome: PieceOutcome) => void;
        /** After the result or the error, once the capture left `running`. */
        onSettled?: (capture: SessionCapture) => void;
    };
}

/** A long capture waiting between two pieces that records a sound source, and how to stop it. */
export interface SoundLane {
    live: LiveCapture;
    close: () => void;
}

/** A long capture between two pieces, with what the piece that held it last recorded. */
interface Lane {
    long: LongCapture;
    target: PieceTarget;
    audio: boolean;
    audioSources: readonly AudioSource[];
}

/** How a long piece's time ended: at its length, by an abort (a stop, a restart), or by its process ending first. */
function pieceEnd(ms: number, signal: AbortSignal, exited: Promise<void>): Promise<"due" | "aborted" | "exited"> {
    return new Promise((resolve) => {
        const end = (how: "due" | "aborted" | "exited") => {
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            resolve(how);
        };
        const onAbort = () => end("aborted");
        const timer = setTimeout(() => end("due"), ms);
        signal.addEventListener("abort", onAbort, { once: true });

        if (signal.aborted) {
            onAbort();
        }

        void exited.then(() => end("exited"));
    });
}

/** A folder a rotate reserved but its process never took: empty, so it goes. */
function dropUnusedDir(dir: string): void {
    try {
        rmdirSync(dir);
    } catch (error) {
        log.debug({ error, dir }, "the folder a rotate reserved holds files, so it stays");
    }
}

export class PieceCaptures {
    /** The running captures, by the display each records. */
    readonly running = new Map<number, SessionCapture>();
    private readonly pending = new Set<SessionCapture>();
    /** Long captures between two pieces, each waiting for the next piece on its display. */
    private readonly lanes = new Set<Lane>();
    private sequence = 0;
    private current: PieceOutcome = { recorded: false, frames: 0, count: 0 };
    private path?: "long" | "per-piece";
    /** True while a piece runs: a capture started now joins it. */
    inPiece = false;

    constructor(private readonly options: PieceCapturesOptions) {}

    /** Starts one capture (inside the running piece when there is one); a lane on its display goes on when it fits. */
    start(target: PieceTarget): SessionCapture {
        const sound = this.options.audio();
        const withAudio =
            (sound?.sources.length ?? 0) > 0 &&
            (this.options.audioOwnership === "every" || !this.soundHeldBesides(target.displayId));
        const request: Omit<CaptureRequest, "outDir" | "hooks"> = {
            ...this.options.request(target),
            target: target.target,
            ...(withAudio && sound
                ? {
                      audio: {
                          sources: sound.sources,
                          ...(sound.micDeviceId ? { micDeviceId: sound.micDeviceId } : {}),
                      },
                  }
                : {}),
        };
        const lane = this.takeLane(target, request);
        const outDir = lane?.long.outDir ?? this.pieceDir(target);
        const entry: SessionCapture = {
            target,
            startDisplayId: target.displayId,
            controller: new AbortController(),
            streamed: 0,
            audio: withAudio,
            audioSources: withAudio && sound ? sound.sources : [],
            outDir,
            done: Promise.resolve(),
        };
        this.running.set(target.displayId, entry);
        this.pending.add(entry);
        const outcome = this.current;
        outcome.count += 1;
        this.options.hooks.onStart?.(entry);
        const piece: CaptureRequest = { ...request, outDir, hooks: this.hooksFor(entry) };
        const captured = lane ? this.continueLane(lane, entry, piece) : this.capture(entry, piece);
        entry.done = this.settle(entry, outcome, captured);
        return entry;
    }

    /** Whether a running capture, or a lane on another display, holds the recording's sound now. */
    private soundHeldBesides(displayId: number): boolean {
        return (
            [...this.running.values()].some((one) => one.audio) ||
            [...this.lanes].some((lane) => lane.audio && lane.target.displayId !== displayId)
        );
    }

    /** One piece: every target at once, until each capture (and each one added meanwhile) has ended. */
    async runPiece(targets: readonly PieceTarget[]): Promise<PieceOutcome> {
        const outcome: PieceOutcome = { recorded: false, frames: 0, count: 0 };
        this.current = outcome;
        this.inPiece = true;

        try {
            // A lane whose display no target of this piece records stops first, so it keeps the sound from none of them.
            for (const lane of [...this.lanes]) {
                if (!targets.some((target) => target.displayId === lane.target.displayId)) {
                    this.closeLane(lane);
                }
            }

            for (const target of targets) {
                this.start(target);
            }

            for (const lane of [...this.lanes]) {
                this.closeLane(lane);
            }

            while (this.pending.size > 0) {
                await Promise.race([...this.pending].map((one) => one.done));
            }
        } catch (error) {
            this.abortAll();
            await Promise.allSettled([...this.pending].map((one) => one.done));
            throw error;
        } finally {
            this.inPiece = false;
        }

        return outcome;
    }

    /**
     * An unmute without a restart. Each capture that records the sound (or, while none does, each that would at its
     * start) takes the source live: `mute` when it was muted live, `addSource` when it was started without it. The
     * lanes that hold the sound take it too, so the next piece still fits them. False when one of them cannot, when one
     * refused, when all of them ended meanwhile, or when a capture started meanwhile without the source: the caller then
     * restarts the captures, so each new one starts with the source.
     */
    async unmuteLive(source: AudioSource, micDeviceId: string | undefined): Promise<boolean> {
        const lanes = [...this.lanes].filter((lane) => lane.audio);
        const targets: Array<{ live?: LiveCapture; sound: { audio: boolean; audioSources: readonly AudioSource[] } }> =
            [
                ...this.unmuteOwners(lanes.length > 0).map((one) => ({ live: one.live, sound: one })),
                ...lanes.map((lane) => ({ live: lane.long.live, sound: lane })),
            ];
        const steps = targets.map(({ live, sound }) => {
            if (sound.audioSources.includes(source)) {
                return live?.mute ? () => live.mute?.(source, false) : undefined;
            }

            return live?.addSource ? () => live.addSource?.(source, micDeviceId) : undefined;
        });

        if (targets.length === 0 || steps.some((step) => !step)) {
            return false;
        }

        const results = await Promise.allSettled(steps.map((step) => step?.()));
        const refused = results.find((one) => one.status === "rejected");

        if (refused) {
            log.warn({ source, error: refused.reason }, "a capture refused the live unmute; the captures restart");
            return false;
        }

        // A long capture can have changed hands while the command was out: its piece rotated it into a lane, or the next
        // piece took it on. Whoever holds the process now records the source, so a later mute must find it there.
        const asked = new Set(targets.map(({ live }) => live));
        const holding = [
            ...[...this.running.values()].map((one) => ({ live: one.live, sound: one })),
            ...[...this.lanes].map((lane) => ({ live: lane.long.live, sound: lane })),
        ].filter(({ live }) => asked.has(live));

        for (const { sound } of holding) {
            sound.audio = true;

            if (!sound.audioSources.includes(source)) {
                sound.audioSources = [...sound.audioSources, source];
            }
        }

        // A capture that started while the commands were out asked for the sound of before the unmute.
        const late = [...this.running.values()].some(
            (one) =>
                !asked.has(one.live) &&
                !one.audioSources.includes(source) &&
                (one.audio || this.options.audioOwnership === "every")
        );

        if (late) {
            log.info({ source }, "a capture started without the source during its unmute; the captures restart");
        }

        return holding.length > 0 && !late;
    }

    /** The running captures an unmute goes to: those with the sound, else each that would record it at its start. */
    private unmuteOwners(laneHolds: boolean): SessionCapture[] {
        const running = [...this.running.values()];
        const holders = running.filter((one) => one.audio);

        if (holders.length > 0) {
            return holders;
        }

        if (this.options.audioOwnership === "every") {
            return running;
        }

        return laneHolds ? [] : running.slice(0, 1);
    }

    /**
     * The lanes that record `source`, each with a way to stop it: a live mute or microphone change must reach them
     * too, or the next piece no longer fits them.
     */
    soundLanes(source: AudioSource): SoundLane[] {
        return [...this.lanes]
            .filter((lane) => lane.audio && lane.audioSources.includes(source))
            .map((lane) => ({ live: lane.long.live, close: () => this.endLong(lane.long) }));
    }

    /**
     * Ends the long capture of a lane that did not take a live command. The next piece can have taken it on meanwhile:
     * that piece then ends as at a restart, and only it settles the result.
     */
    private endLong(long: LongCapture): void {
        const lane = [...this.lanes].find((one) => one.long === long);

        if (lane) {
            this.closeLane(lane);
            return;
        }

        for (const one of this.running.values()) {
            if (one.live === long.live) {
                one.controller.abort();
            }
        }
    }

    /** Ends every running capture and every lane; each returns what it kept so far. */
    abortAll(): void {
        for (const capture of this.running.values()) {
            capture.controller.abort();
        }

        for (const lane of [...this.lanes]) {
            this.closeLane(lane);
        }
    }

    /** The recording's captures are over: the lanes stop, and every capture still settling finishes. */
    async close(): Promise<void> {
        for (const lane of [...this.lanes]) {
            this.closeLane(lane);
        }

        await Promise.allSettled([...this.pending].map((one) => one.done));
    }

    /**
     * Pauses in place when every running capture has a live channel (a lane between two pieces pauses too); otherwise
     * ends the running piece.
     */
    pause(): "live" | "aborted" {
        const captures = [...this.running.values()];

        if (captures.every((one) => one.live) && captures.length + this.lanes.size > 0) {
            for (const one of captures) {
                one.live?.pause();
            }

            for (const lane of this.lanes) {
                lane.long.live.pause();
            }

            return "live";
        }

        this.abortAll();
        return "aborted";
    }

    resume(): void {
        for (const one of this.running.values()) {
            one.live?.resume();
        }

        for (const lane of this.lanes) {
            lane.long.live.resume();
        }
    }

    /**
     * Sends a settings change to the running captures and the lanes (`SettingsScope`); one that cannot take it
     * restarts (a lane stops, so the next piece starts a new capture with the change).
     */
    async applySettings(options: {
        change: SettingsChange;
        settings: RecorderSettings;
        scope: SettingsScope;
    }): Promise<"live" | "restart" | "next-piece"> {
        const { change, settings } = options;
        const captures: Array<{ live?: LiveCapture; end: () => void }> = [
            ...[...this.running.values()].map((one) => ({ live: one.live, end: () => one.controller.abort() })),
            ...[...this.lanes].map((lane) => ({ live: lane.long.live, end: () => this.endLong(lane.long) })),
        ];

        if (options.scope === "all") {
            if (!captures.every((one) => takesLive(one.live, change))) {
                this.abortAll();
                return "restart";
            }

            await Promise.all(
                captures.map(async (one) => {
                    // One command after the other on each capture, as the recorder answers them in order.
                    if (change.rates) {
                        await one.live?.setRates?.(settings.activeFps, settings.idleFps);
                    }

                    if (change.threshold) {
                        await one.live?.setThreshold?.(settings.threshold);
                    }

                    if (change.longSide) {
                        await one.live?.setMaxLongSide?.(settings.maxLongSide);
                    }
                })
            );
            return "live";
        }

        const wanted = change.rates || change.threshold || change.longSide || change.restart;

        if (captures.length === 0 || !wanted) {
            return "next-piece";
        }

        let restarted = false;

        for (const one of captures) {
            if (!takesLive(one.live, change)) {
                one.end();
                restarted = true;
                continue;
            }

            await Promise.all(sendLive(one.live, change, settings));
        }

        return restarted ? "restart" : "live";
    }

    /** The next piece folder of a target, `<pieceDir>/d<display>-<n>`, numbered over the whole session. */
    private pieceDir(target: PieceTarget): string {
        const outDir = join(this.options.pieceDir, `d${target.displayId}-${++this.sequence}`);
        mkdirSync(outDir, { recursive: true });
        return outDir;
    }

    /** The events of one capture, as the session's hooks take them. */
    private hooksFor(entry: SessionCapture): CaptureHooks {
        return {
            // Also for a capture that starts without sound: an unmute can add a source to it, and only a recorder that
            // was asked for the levels at its start meters that source.
            onLevels: this.options.hooks.onLevels,
            onFrame: (frame) => this.options.hooks.onFrame?.(entry, frame),
            onLive: (channel) => {
                entry.live = channel;
                this.options.hooks.onLive?.(entry, channel);
            },
            onFrameSource: (event) => this.options.hooks.onFrameSource?.(entry, event),
            onScreenshotPace: (event) => this.options.hooks.onScreenshotPace?.(entry, event),
        };
    }

    /** A new capture: a long one when the recorder offers it, else one process for this piece. */
    private async capture(entry: SessionCapture, piece: CaptureRequest): Promise<CaptureResult> {
        const { signal } = entry.controller;
        const long = await this.options.long?.(piece, signal);
        this.notePath(long ? "long" : "per-piece");

        if (!long) {
            return this.options.capture(piece, signal);
        }

        return this.longPiece(long, entry, piece.durationSec);
    }

    /** The next piece in a lane's open folder: the same process and stream, with this piece's events. */
    private continueLane(lane: Lane, entry: SessionCapture, piece: CaptureRequest): Promise<CaptureResult> {
        lane.long.attach({ hooks: piece.hooks ?? {}, durationSec: piece.durationSec });
        return this.longPiece(lane.long, entry, piece.durationSec);
    }

    /**
     * One piece of a long capture. At its length it rotates into the next piece's folder and waits there as a lane;
     * a stop, a restart, the recording's end or the process's own end stops it with the open piece's result.
     */
    private async longPiece(long: LongCapture, entry: SessionCapture, durationSec: number): Promise<CaptureResult> {
        const end = await pieceEnd(durationSec * 1000, entry.controller.signal, long.exited);

        if (end !== "due" || this.options.continues?.() === false) {
            return long.stop({ cancelled: end === "aborted" });
        }

        let next: string;

        try {
            next = this.pieceDir(entry.target);
        } catch (error) {
            // No folder for the next piece: this piece ends with a stop, and the next start reports the failure.
            log.warn({ error, outDir: long.outDir }, "the next piece folder could not be made; the long capture stops");
            return long.stop();
        }

        const rotated = long.rotate(next);
        // Whatever the closed piece came to, a process that took the new folder goes on as a lane.
        await rotated.then(
            () => undefined,
            () => undefined
        );

        if (long.outDir !== next) {
            dropUnusedDir(next);
            return rotated;
        }

        const lane: Lane = { long, target: entry.target, audio: entry.audio, audioSources: entry.audioSources };

        if (entry.controller.signal.aborted) {
            this.closeLane(lane);
        } else {
            this.lanes.add(lane);
        }

        return rotated;
    }

    /** The lane on this target's display when the piece can go on in it; one that cannot stops. */
    private takeLane(target: PieceTarget, request: Omit<CaptureRequest, "outDir" | "hooks">): Lane | undefined {
        const lane = [...this.lanes].find((one) => one.target.displayId === target.displayId);

        if (!lane) {
            return undefined;
        }

        this.lanes.delete(lane);

        if (lane.long.fits({ ...request, outDir: lane.long.outDir })) {
            return lane;
        }

        this.closeLane(lane);
        return undefined;
    }

    /** A lane no piece takes on: it stops, and what it wrote since its last piece is a capture of its own. */
    private closeLane(lane: Lane): void {
        this.lanes.delete(lane);
        const entry: SessionCapture = {
            target: lane.target,
            startDisplayId: lane.target.displayId,
            controller: new AbortController(),
            streamed: 0,
            audio: lane.audio,
            audioSources: lane.audioSources,
            outDir: lane.long.outDir,
            done: Promise.resolve(),
        };
        this.pending.add(entry);
        this.options.hooks.onStart?.(entry);
        lane.long.attach({ hooks: this.hooksFor(entry), durationSec: 0 });
        // Its frames come from between two pieces, so no piece's verdict counts them.
        entry.done = this.settle(entry, { recorded: false, frames: 0, count: 1 }, lane.long.stop());
    }

    /** A capture's result or error reaches the hooks and its piece's outcome; then it leaves `running`. */
    private settle(entry: SessionCapture, outcome: PieceOutcome, captured: Promise<CaptureResult>): Promise<void> {
        return captured
            .then(
                async (result) => {
                    // A capture whose stream failed returns what it kept before, but it did not record: a piece of
                    // only such captures failed.
                    if (result.endedEarly === "stream-error") {
                        outcome.lastError = new CaptureError("failed", "the capture stream failed");
                    } else {
                        outcome.recorded = true;
                    }

                    // The one capture that recorded the sound lost its display: the others record none, so the piece
                    // ends, and the next one gives the sound to a display that is still there.
                    if (
                        entry.audio &&
                        result.endedEarly === "display-removed" &&
                        this.options.audioOwnership !== "every"
                    ) {
                        for (const other of this.running.values()) {
                            if (other !== entry) {
                                other.controller.abort();
                            }
                        }
                    }

                    const kept = await this.options.hooks.onResult?.(entry, result);

                    if (kept !== false) {
                        outcome.frames += result.frames.length;
                    }
                },
                (error: unknown) => {
                    outcome.lastError = error;
                    this.options.hooks.onError?.(entry, error, outcome);
                }
            )
            .finally(() => {
                if (this.running.get(entry.target.displayId) === entry) {
                    this.running.delete(entry.target.displayId);
                }

                this.pending.delete(entry);
                this.options.hooks.onSettled?.(entry);
            });
    }

    /** Says once per recording which way its captures run, and again when that changes. */
    private notePath(path: "long" | "per-piece"): void {
        if (this.path === path) {
            return;
        }

        this.path = path;
        log.info(
            { pieceDir: this.options.pieceDir, path },
            path === "long"
                ? "one capture process per display for the whole recording (ax-tool --until-stop)"
                : "one capture process per piece (this recorder cannot rotate a piece)"
        );
    }
}

/** The live commands a settings change needs; `restart`: a change no running capture takes live (the heartbeat). */
export interface SettingsChange {
    rates: boolean;
    threshold: boolean;
    longSide: boolean;
    restart: boolean;
}

/** The change between two settings, by value: a key set to the value it had changes nothing. */
export function settingsChange(before: RecorderSettings, after: RecorderSettings): SettingsChange {
    return {
        rates: after.activeFps !== before.activeFps || after.idleFps !== before.idleFps,
        threshold: after.threshold !== before.threshold,
        longSide: after.maxLongSide !== before.maxLongSide,
        restart: after.heartbeatSec !== before.heartbeatSec,
    };
}

/** The change a patch asks for, by the keys it gives (a key given its old value still sends its command). */
export function patchChange(patch: RecorderSettingsPatch): SettingsChange {
    return {
        rates: patch.activeFps !== undefined || patch.idleFps !== undefined,
        threshold: patch.threshold !== undefined,
        longSide: patch.maxLongSide !== undefined,
        restart: patch.heartbeatSec !== undefined,
    };
}

/**
 * How a settings change reaches the running captures. `each`: every capture takes it live when it has the commands,
 * and a capture that lacks one restarts on its own (no capture or nothing to send: the next piece takes it). `all`:
 * live only when every capture has every command, else every capture restarts.
 */
export const SETTINGS_SCOPES = ["each", "all"] as const;
export type SettingsScope = (typeof SETTINGS_SCOPES)[number];

function takesLive(live: LiveCapture | undefined, change: SettingsChange): live is LiveCapture {
    return Boolean(
        live &&
            !change.restart &&
            (!change.rates || live.setRates) &&
            (!change.threshold || live.setThreshold) &&
            (!change.longSide || live.setMaxLongSide)
    );
}

function sendLive(live: LiveCapture, change: SettingsChange, settings: RecorderSettings): Array<Promise<void>> {
    return [
        ...(change.rates && live.setRates ? [live.setRates(settings.activeFps, settings.idleFps)] : []),
        ...(change.threshold && live.setThreshold ? [live.setThreshold(settings.threshold)] : []),
        ...(change.longSide && live.setMaxLongSide ? [live.setMaxLongSide(settings.maxLongSide)] : []),
    ];
}
