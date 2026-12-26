import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { MeetingRun } from "@app/meetings/lib/meeting-run";
import {
    captureKeepsTrying,
    defaultDeps,
    errorText,
    failureBackoffMs,
    framesOnDisk,
    log,
    MAX_FAILURES,
    meetingLiveId,
    type RecorderDeps,
    RecorderFailedError,
    type RecorderState,
    type RunRecorderOptions,
    readRecorderState,
    recorderFiles,
    STOP_ANSWER_MS,
} from "@app/meetings/lib/recorder-shared";
import { writeMeetingRecordingManifest } from "@app/meetings/lib/recording-manifest";
import { withTimeout } from "@genesiscz/utils/async";
import { MeetingLevels } from "@genesiscz/utils/meetings/levels";
import { QuietMicrophone } from "@genesiscz/utils/meetings/quiet-microphone";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { AudioLevelBlock } from "@genesiscz/utils/screen-recorder/audio-levels";
import { RPC_ERRORS } from "@genesiscz/utils/screen-recorder/control";
import { FrameOutput } from "@genesiscz/utils/screen-recorder/frame-output";
import { joinWarnings } from "@genesiscz/utils/screen-recorder/live";
import {
    captureErrorVerdict,
    defineRecorderConfig,
    FRAME_RECORDING_METHODS,
    FrameRecording,
} from "@genesiscz/utils/screen-recorder/recording";
import { settingsChange } from "@genesiscz/utils/screen-recorder/session";
import { CaptureError } from "@genesiscz/utils/screen-recorder/types";
import { collectRecord } from "./collect";
import { appendMeetingLevels } from "./levels";
import { startOcrWorker } from "./ocr-worker";
import type { CallWindowReader, CallWindowReaderOptions } from "./own-recording/observe";
import { claimRecorderPid, RecorderStateFile } from "./recorder-adapters";

/** How long the stop waits for the sound left in the piece folders by default; each probed file has its own 2 s limit. */
const SALVAGE_DEADLINE_MS = 30_000;

/**
 * The meetings recorder's configuration of the shared capture core. Its rules: the engine records the sound, the
 * controls are refused while it stops, each capture takes a settings change on its own, and the socket stays open a
 * moment for the stop answer. The meeting's own steps are the run's.
 */
function meetingRecorderConfig(run: MeetingRun, minSeparation?: number, callWindow?: CallWindowReader) {
    const { store, meetingId, deps, state } = run;
    return defineRecorderConfig<string[]>((recording) => {
        // No OCR here: each kept frame goes into the frame index, and the meeting's OCR worker reads it (ocr-worker.ts).
        const output = new FrameOutput({
            folder: run.folder,
            naming: "absolute",
            format: { kind: "jpeg", quality: run.capture.jpegQuality },
            convert: deps.toJpeg,
        });
        const salvages = new Set<Promise<void>>();
        const salvageAbort = new AbortController();
        let began = false;
        const levels = run.capture.levels.enabled ? new MeetingLevels(minSeparation) : undefined;
        const quiet = run.capture.quietMicrophone === "off" ? undefined : new QuietMicrophone();
        let previousLevels: AudioLevelBlock | undefined;
        let stopLevels: (() => void) | undefined;

        return {
            kind: "meeting",
            methods: state.withoutScreen
                ? FRAME_RECORDING_METHODS.filter((method) => !method.startsWith("displays."))
                : FRAME_RECORDING_METHODS,
            recorder: deps.recorder,
            live: {
                id: meetingLiveId(meetingId),
                title: run.initial?.title || meetingId,
                folder: run.folder,
                dir: deps.liveDir,
            },
            history: {
                intervals: run.initial?.recording?.displaySpans ?? [],
                names: (run.initial?.recording?.displays ?? []).map((display) => [display.id, display.name]),
            },
            settings: run.settings,
            audio: run.audio,
            audioMode: run.audioMode,
            soundRetry: deps.soundRetry,
            microphoneFollow: run.microphoneFollow,
            soundOnly: Boolean(state.withoutScreen),
            stopOnSignals: true,
            displays: run.displays,
            neverCapture: () => run.neverCaptureSetup,
            keptFrames: () => state.frames,
            pieces: {
                dir: run.pieceDir,
                sec: deps.pieceSec,
                // Older native tools use one piece for sound; a continuous session records it beside every piece.
                audioOwnership: "single",
                request: (now) => ({
                    ...run.nativeKeys,
                    heartbeatSec: now.heartbeatSec,
                    frameJpegQuality: run.capture.jpegQuality,
                }),
                failures: {
                    max: MAX_FAILURES,
                    pauseMs: deps.failurePauseMs,
                    backoffMs: (failures) => failureBackoffMs(failures, deps.failurePauseMs),
                    keepTrying: captureKeepsTrying,
                    struggling: (count, err) => run.captureStruggling(count, err),
                    // No microphone grant: the piece neither failed nor recorded, and the next one records without it.
                    verdict: (piece, now) => {
                        const dropped = run.dropRefusedMicrophone(recording, piece.error ?? piece.outcome?.lastError);
                        const verdict = captureErrorVerdict(piece, now);
                        return dropped && verdict === "failed" ? "neither" : verdict;
                    },
                    gaveUp: (count, err) => {
                        run.note(`capture failed ${count} times in a row: ${errorText(err)}`);
                        state.stopReason = "failed";
                    },
                    recorded: () => run.captureWorksAgain(),
                },
            },
            controls: {
                whileStopping: "refused",
                unrecordedSource: RPC_ERRORS.invalidParams,
                // Each capture takes a change live or restarts on its own.
                settings: { scope: "each", change: settingsChange },
            },
            // The record keeps each marker at its wall time; the finish's manifest step puts it into recording.json.
            markers: {
                originMs: () => run.movieZeroMs(),
                save: (marker) => run.recordingRecord.addMarker(marker),
            },
            hooks: {
                onAudioChange: (change) => run.noteSoundChange(change),
                onMicrophone: (change) => run.noteMicrophone(change),
                onAudioLevels:
                    levels || quiet || callWindow
                        ? (block) => {
                              if (previousLevels) {
                                  for (const [source, device] of [
                                      ["mic", "input"],
                                      ["system", "output"],
                                  ] as const) {
                                      if (
                                          previousLevels[device] &&
                                          block[device] &&
                                          previousLevels[device] !== block[device]
                                      ) {
                                          run.noteSoundChange({
                                              kind: "device",
                                              source,
                                              atMs: previousLevels.atMs,
                                              untilMs: block.atMs,
                                          });
                                      }
                                  }
                              }
                              previousLevels = block;
                              levels?.observe(block);
                              const { muted, sources } = recording.audio;
                              // A recording of the microphone alone has no call sound to wait for.
                              const call = sources.includes("system") ? block.system : 0;
                              const span = quiet?.observe({
                                  ...block,
                                  mic: muted.mic ? null : block.mic,
                                  system: muted.system ? null : call,
                              });
                              if (span) {
                                  void run.noteQuiet(span);
                              }
                              callWindow?.noteLevels(block);
                          }
                        : undefined,
                onAudioSegment: (segment) => run.keptSound(segment),
                onAudioWarning: (warning) => {
                    run.note(warning);
                    state.warning = joinWarnings(run.notes);
                    // The recording's own update named only its sound notes; the menu shows every note of the run.
                    recording.update({ warnings: [...run.notes] });
                    run.saveState();
                },
                onSoundPath: (sound) => {
                    state.sound = sound;
                    if (sound.path === "pieces") {
                        state.microphone = undefined;
                    }
                    run.saveState();
                },
                onCaptureBlockers: (status) => run.noteCaptureBlockers(status),
                beforeLoop: async () => {
                    await run.begin(recording);
                    began = true;
                    await run.prepareNeverCapture();
                    callWindow?.start();
                    if (levels) {
                        stopLevels = deps.scheduleLevels((atMs) => {
                            try {
                                appendMeetingLevels(
                                    run.folder,
                                    levels.snapshot(atMs, {
                                        muted: recording.audio.muted,
                                        paused: recording.paused,
                                    })
                                );
                            } catch (error) {
                                run.note(`Could not write recording levels: ${errorText(error)}`);
                                log.warn({ meetingId, error }, "could not write recording levels");
                            }
                        }, run.capture.levels.intervalSec * 1000);
                    }
                },
                afterLoop: async () => {
                    run.pauseEnds();
                    stopLevels?.();
                    callWindow?.stop();
                    const lastQuiet = quiet?.end();
                    if (lastQuiet) {
                        await run.noteQuiet(lastQuiet);
                    }
                    // Every end, a failed start after the quit too, starts the quit apps again.
                    await run.relaunchQuitApps();
                    if (!began) {
                        return; // Startup could not account for the earlier run. Its journal still belongs to it.
                    }

                    const deadlineMs = deps.salvageDeadlineMs ?? SALVAGE_DEADLINE_MS;
                    const expired = new Error(`sound recovery did not finish within ${deadlineMs / 1000}s`);
                    try {
                        await withTimeout(
                            (async () => {
                                await Promise.all(salvages);
                                await run.salvageTracks(run.pieceDir, salvageAbort.signal);
                            })(),
                            deadlineMs,
                            expired
                        );
                    } catch (err) {
                        // An expired probe can finish later, but it may no longer move files or clear recovery data.
                        salvageAbort.abort(err);
                        if (err !== expired) {
                            throw err;
                        }

                        // The files stay in .piece/: the next start of this meeting recovers them (MeetingRun.begin).
                        log.warn({ meetingId, dir: run.pieceDir }, "sound recovery did not finish before the stop");
                        run.note(`${expired.message}; the unrecovered sound stays in .piece/ for the next start`);
                        state.warning = joinWarnings(run.notes);
                        run.saveState();
                        return;
                    }

                    run.finishSound(recording);
                    rmSync(run.pieceDir, { recursive: true, force: true });
                },
                onError: (err) => {
                    log.error({ err, meetingId }, "the recorder stopped on an error");
                    run.note(`the recorder stopped on an error: ${errorText(err)}`);
                    state.stopReason = "error";
                },
                onPaused: (at, cause) => {
                    callWindow?.pause();
                    run.recordingRecord.closeSpan("paused", at, cause);
                    state.paused = true;
                    run.saveState();
                    run.recordingRecord.markStatus("paused");
                    run.pauseStarts();
                },
                onResumed: () => {
                    run.pauseEnds();
                    callWindow?.resume();
                    run.recordingRecord.openSpan();
                    state.paused = false;
                    run.saveState();
                    run.recordingRecord.markStatus("recording");
                },
                onDisplays: () => {
                    state.displays = recording.displayBook.recorded;
                    run.saveState();
                },
                afterPiece: () => {
                    state.warning = joinWarnings(run.notes);
                    recording.update({ lastFrameAt: state.lastFrameAt, warnings: [...run.notes] });
                    run.saveState();
                },
                captures: {
                    onResult: async (entry, result) => {
                        run.keepTracks(result, entry.target);
                        await recording.jobs.task("frames", (ctx) =>
                            run.keepFrames({
                                recording,
                                output,
                                result,
                                target: entry.target,
                                streamed: entry.streamed > 0,
                                onFrame: (done) => ctx.progress({ done, total: result.frames.length, unit: "frames" }),
                            })
                        ).done;

                        if (result.endedEarly === "display-removed") {
                            log.info({ display: entry.target.label }, "a display left during a piece");
                        }

                        return undefined;
                    },
                    onError: (entry, err, outcome) => {
                        if (err instanceof CaptureError && err.kind === "display-missing") {
                            log.info({ display: entry.target.label }, "a display left before its capture");
                            return;
                        }

                        log.warn({ err, display: entry.target.label }, "a capture failed");

                        if (outcome.count > 1) {
                            run.note(`${entry.target.label}: ${errorText(err)}`);
                        }
                    },
                    onSettled: (entry) => {
                        const salvage = run
                            .salvageTracks(entry.outDir, salvageAbort.signal)
                            .then(() => {
                                if (!salvageAbort.signal.aborted) {
                                    rmSync(entry.outDir, { recursive: true, force: true });
                                }
                            })
                            .catch((err: unknown) => {
                                if (!salvageAbort.signal.aborted) {
                                    log.error({ err, dir: entry.outDir }, "could not recover a capture's sound");
                                    run.note(`could not recover a capture's sound: ${errorText(err)}`);
                                }
                            });
                        salvages.add(salvage);
                        void salvage.finally(() => salvages.delete(salvage));
                    },
                },
            },
            finish: {
                kind: "finish",
                id: `finish-${meetingId}-${Date.now()}`,
                initial: [],
                steps: [
                    {
                        name: "summary",
                        run: async (ctx) => {
                            await run.summary(recording);
                            ctx.progress({ done: 1, total: 1, unit: "steps", message: `${state.frames} frames` });
                            return ctx.state;
                        },
                    },
                    {
                        name: "manifest",
                        run: async (ctx) => {
                            const current = store.read(meetingId);

                            if (current) {
                                writeMeetingRecordingManifest(run.folder, current);
                            }

                            return ctx.state;
                        },
                    },
                    {
                        name: "collect",
                        run: async () => {
                            const current = store.read(meetingId);
                            return current ? (await collectRecord(store, current)).notes.map((one) => one.text) : [];
                        },
                    },
                ],
                answer: (finishNotes, job) => ({
                    state: "stopped",
                    outcome: state.stopReason,
                    job,
                    frames: state.frames,
                    notes: finishNotes,
                }),
                failed: async (err, job) => {
                    log.error({ err, meetingId }, "the recording could not be finished");
                    // The record and the answer say the finish failed, so `record stop` reports it.
                    state.stopReason = "error";
                    state.warning = errorText(err);
                    await saveFailedRun(store, meetingId, err);
                    return { state: "stopped", outcome: "error", job, frames: state.frames };
                },
                closeReason: () => state.stopReason,
                // A waiting `stop` call gets its answer before the socket closes.
                closeAfterMs: STOP_ANSWER_MS,
            },
        };
    });
}

/**
 * A failure outside the capture loop (the folders, the socket, the session) still leaves a terminal record before the
 * pidfile is released, so `record status` and the watcher never read a recording that is gone.
 */
async function saveFailedRun(store: MeetingStore, meetingId: string, err: unknown): Promise<void> {
    const warning = errorText(err);
    // The frames on disk are the meeting's true totals (earlier runs and this one); without the folder, or when the
    // count fails, the record's totals stay.
    const framesDir = join(store.folder(meetingId), "frames");
    let onDisk: { frames: number; bytes: number } | undefined;

    try {
        onDisk = existsSync(framesDir) && statSync(framesDir).isDirectory() ? framesOnDisk(framesDir) : undefined;
    } catch (countErr) {
        // Best effort: a second filesystem error must not keep the terminal state from being written.
        log.warn({ err: countErr, meetingId }, "the frames on disk could not be counted; the record's totals stay");
    }

    await store
        .update(meetingId, { command: "record stop", change: `error: ${warning}` }, (current) => {
            current.recording = {
                ...current.recording,
                status: "stopped",
                stopReason: "error",
                stoppedAt: new Date().toISOString(),
                frames: onDisk?.frames ?? current.recording?.frames ?? 0,
                bytes: onDisk?.bytes ?? current.recording?.bytes ?? 0,
                warning,
            };
        })
        .catch((persistErr: unknown) =>
            log.warn({ err: persistErr, meetingId }, "the failed recording could not be saved")
        );
}

export interface MeetingRecorderOptions extends RunRecorderOptions {
    /** Reads who speaks from the call window beside the recording; none without it. */
    callWindow?: (run: Pick<CallWindowReaderOptions, "folder" | "onNote">) => CallWindowReader;
}

/**
 * The recorder process (`tools meetings record run`): captures the screen in pieces until a stop (a live recording
 * command, `record stop`, or a signal), converts each new frame to JPEG under the meeting's `frames/`, lists it in
 * `frames.jsonl`, and keeps the meeting's `recording` block. Pause and resume end and start a span. The OCR is a
 * second phase: the recorder starts the meeting's OCR worker (`tools meetings ocr --follow`) and never waits on it.
 */
export async function runRecorder(options: MeetingRecorderOptions): Promise<RecorderState> {
    const { store, meetingId } = options;
    const capture = options.withoutScreen ? { ...options.capture, backend: "native" as const } : options.capture;
    const deps: RecorderDeps = { ...defaultDeps(capture), startOcr: startOcrWorker, ...options.deps };
    const files = recorderFiles(store);
    const claim = await claimRecorderPid(files.pid);
    let final: RecorderState;
    const stateFile = new RecorderStateFile<RecorderState>({
        state: files.state,
        last: join(store.folder(meetingId), "recorder-last.json"),
    });

    try {
        const initial = store.read(meetingId);
        // The claim is ours, so a state file that is still here belongs to a recorder that was killed.
        const quitApps = readRecorderState(store).state?.quitApps;
        const run = new MeetingRun({ ...options, deps, initial, stateFile, quitApps });
        const callWindow = options.callWindow?.({
            folder: run.folder,
            onNote: (text) => {
                run.note(text);
                run.state.warning = joinWarnings(run.notes);
                run.saveState();
            },
        });
        const recording = new FrameRecording(meetingRecorderConfig(run, options.minSeparation, callWindow));
        run.state.displaySpans = recording.displayBook.intervals;
        recording.open();
        await recording.finished;
        stateFile.retire();

        const { state } = run;
        log.info(
            { meetingId, frames: state.frames, bytes: state.bytes, stopReason: state.stopReason },
            "recording stopped"
        );
        final = state;
    } catch (err) {
        await saveFailedRun(store, meetingId, err);
        stateFile.retire();
        throw err;
    } finally {
        claim.release();
    }

    if (final.stopReason === "failed" || final.stopReason === "error") {
        throw new RecorderFailedError(final);
    }

    return final;
}

/** The live displays of a recorder state, for `record status`. */
export function stateDisplays(state: RecorderState): string {
    if (state.withoutScreen) {
        return "sound only";
    }
    return state.displays?.length
        ? state.displays.map((display) => `${display.name} (${display.id})`).join(", ")
        : String(state.display);
}
