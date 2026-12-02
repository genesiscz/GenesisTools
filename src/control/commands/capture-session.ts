import { randomUUID } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { RpcError } from "@genesiscz/utils/screen-recorder/control";
import { LiveRecordingServer, liveRecordingId } from "@genesiscz/utils/screen-recorder/live";
import { createBoxTable, renderCliHeader } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { ancestorPids } from "../lib/decision/frontmost";
import { CAPTURE_AUDIO_SOURCES, CAPTURE_SYSTEM_AUDIO_SCOPES, type CaptureSystemAudioScope } from "../lib/native-record";
import {
    audioTrackTitles,
    movieLengthMs,
    type NativeRecorderOptions,
    nativeSegmentRecorder,
    SESSION_MOTION_THRESHOLD,
    segmentJoiner,
} from "../lib/recording-native";
import {
    parseRecordingCommand,
    RECORDING_SESSION_MAX_SECONDS,
    RecordingSession,
    type RecordingSessionEvent,
    recordingsDir,
} from "../lib/recording-session";
import { applyRecordingCommand, SessionRecorderControl } from "../lib/recording-session-control";
import {
    defaultRecordingTarget,
    describeRecordingTarget,
    listRecordingTargets,
    recordingTargetSchema,
} from "../lib/recording-targets";

const { log } = logger.scoped("control-capture-session");

interface SessionFlags {
    json?: boolean;
    stopOnStdin?: boolean;
    target?: string;
    excludeWindowIds?: string;
    keepOverlays?: boolean;
    fps?: string;
    idleFps?: string;
    /** Commander's `--no-indicator`: true unless the flag is given. */
    indicator?: boolean;
    maxSeconds?: string;
    output?: string;
    audio?: string;
    micDevice?: string;
    systemAudioScope?: string | boolean;
}

/** `--audio`, `--mic-device` and `--system-audio-scope` as the movie's sound: one track per source, system first. */
export function sessionAudioOf(
    flags: Pick<SessionFlags, "audio" | "micDevice" | "systemAudioScope">
): Pick<NativeRecorderOptions, "audio" | "micDevice" | "systemAudioScope"> {
    const given = (flags.audio ?? "")
        .split(",")
        .map((one) => one.trim())
        .filter(Boolean);

    // An explicit `--audio ''` or `--audio ,` names no source: recording without sound would hide the typo.
    if (flags.audio !== undefined && given.length === 0) {
        throw new Error(`--audio takes system, mic or system,mic (got "${flags.audio}")`);
    }

    if (given.some((one) => !CAPTURE_AUDIO_SOURCES.some((source) => source === one))) {
        throw new Error(`--audio takes system, mic or system,mic (got "${flags.audio}")`);
    }

    const audio = CAPTURE_AUDIO_SOURCES.filter((source) => given.includes(source));

    if (flags.micDevice !== undefined && !audio.includes("mic")) {
        throw new Error("--mic-device needs --audio mic (or system,mic): without the microphone it records nothing");
    }

    let systemAudioScope: CaptureSystemAudioScope | undefined;

    if (flags.systemAudioScope !== undefined) {
        const raw = flags.systemAudioScope;
        systemAudioScope = CAPTURE_SYSTEM_AUDIO_SCOPES.find((one) => one === raw);

        if (!systemAudioScope) {
            throw new Error(
                suggestEnumFlag("tools control capture session", "--system-audio-scope", CAPTURE_SYSTEM_AUDIO_SCOPES, {
                    given: typeof raw === "string" ? raw : undefined,
                })
            );
        }

        if (!audio.includes("system")) {
            throw new Error("--system-audio-scope needs --audio system (or system,mic)");
        }
    }

    return {
        ...(audio.length ? { audio } : {}),
        ...(flags.micDevice ? { micDevice: flags.micDevice } : {}),
        ...(systemAudioScope ? { systemAudioScope } : {}),
    };
}

function parseIds(raw: string | undefined): number[] | undefined {
    if (!raw) {
        return undefined;
    }

    const ids = raw.split(",").map(Number);
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new Error("--exclude-window-ids takes positive CG window ids separated by commas");
    }

    return ids;
}

function boundedNumber(raw: string | undefined, name: string, min: number, max: number): number | undefined {
    if (raw === undefined) {
        return undefined;
    }

    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${name} must be between ${min} and ${max}`);
    }

    return value;
}

function stamp(date = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
    return `${day}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function humanLine(event: RecordingSessionEvent): string {
    switch (event.event) {
        case "state":
            return `${event.state} (${event.reason}) · ${describeRecordingTarget(event.target)} · ${Math.round(event.elapsedMs / 1000)} s`;
        case "elapsed":
            return `${Math.round(event.elapsedMs / 1000)} s`;
        case "rates":
            return `${event.activeFps} fps, ${event.idleFps} while still, ${event.threshold}% change`;
        case "segment":
            return `segment ${event.index}: ${Math.round(event.durationMs / 1000)} s`;
        case "done":
            return `saved ${event.path} (${Math.round(event.durationMs / 1000)} s, ${event.segments} segments)`;
        case "discarded":
            return "discarded";
        case "preparing":
            return event.message;
        case "error":
            return `error: ${event.message}`;
    }
}

/**
 * Reads one command per stdin line and calls `onEnd` at EOF. The returned function stops reading, so a finished
 * session does not keep the process alive while its host still holds the pipe open.
 */
function readCommands({ onLine, onEnd }: { onLine: (line: string) => void; onEnd: () => void }): () => void {
    const reader = Bun.stdin.stream().getReader();
    const decoder = new TextDecoder();
    let cancelled = false;
    void (async () => {
        let pending = "";
        try {
            while (true) {
                const next = await reader.read();
                if (next.done) {
                    break;
                }

                pending += decoder.decode(next.value, { stream: true });
                let newline = pending.indexOf("\n");
                while (newline >= 0) {
                    const line = pending.slice(0, newline).trim();
                    pending = pending.slice(newline + 1);
                    if (line) {
                        onLine(line);
                    }

                    newline = pending.indexOf("\n");
                }
            }
        } catch (error) {
            log.debug({ error }, "recording command input ended with an error");
        }

        if (!cancelled) {
            onEnd();
        }
    })();
    return () => {
        cancelled = true;
        void reader.cancel().catch((error: unknown) => log.debug({ error }, "recording command input cancel"));
    };
}

export function registerCaptureSessionCommands(capture: Command): void {
    capture
        .command("session")
        .description(
            "A recording you control while it runs: JSONL commands on stdin (pause, resume, switch, restart, stop, discard, rates), JSONL events on stdout"
        )
        .option("--json", "Events as JSON lines on stdout")
        .option("--stop-on-stdin", "Read commands from stdin; its end stops and keeps the recording")
        .option(
            "--target <json>",
            'What to record: {"kind":"window","windowIds":[n]}, {"kind":"app","app":"Finder"} or {"kind":"display","screenIndex":0}; default the front window'
        )
        .option("--exclude-window-ids <ids>", "CG window ids the movie never shows (the host's own controls)")
        .option(
            "--keep-overlays",
            "Keep screen dimmers (HazeOver and the like) in a display or area movie; they are left out by default"
        )
        .option("--fps <n>", "Frame rate while something moves, 0.5–120", "60")
        .option("--idle-fps <n>", "Frame rate while still, 0.1–5 (default: keep the active frame rate)")
        .option("--no-indicator", "Hide the red border around what is recorded (never in the movie either way)")
        .option(
            "--max-seconds <n>",
            `Longest recording, 1–${RECORDING_SESSION_MAX_SECONDS} s; without --stop-on-stdin the limit stops and keeps the movie`
        )
        .option("--output <path>", "Where the joined movie goes (default ~/.genesis-tools/control/recordings/)")
        .option("--audio <sources>", "Sound tracks for every target: system, mic or system,mic, one track each")
        .option("--mic-device <uid>", "The microphone, an id from `ax-tool audio-devices` (needs --audio mic)")
        .option(
            "--system-audio-scope [scope]",
            "With --audio system: a window or app keeps all (everything the Mac plays, the default) or app (only its app)"
        )
        .action(async (flags: SessionFlags) => {
            // A host that dies closes the pipe: the next write fails with EPIPE, which would end this process with
            // the segments on disk and no movie. Stop instead, and keep what was recorded.
            let hostGone = false;
            // Set when this process sends the stop itself (the limit without stdin, a host that is gone, a signal):
            // nobody is left to send it again, so a save that fails must end the process instead of waiting.
            let stoppedByProcess = false;
            let session: RecordingSession | undefined;
            let live: LiveRecordingServer | undefined;
            let control: SessionRecorderControl | undefined;
            process.stdout.on("error", (error) => {
                if (hostGone) {
                    return;
                }

                hostGone = true;
                stoppedByProcess = true;
                log.warn({ error }, "stdout closed; the host is gone, so the recording stops and is kept");
                void session?.command({ cmd: "stop" });
            });
            const emit = (event: RecordingSessionEvent) => {
                log.info({ event }, "recording event");

                control?.observe(event);

                // At the limit the session pauses and waits for its host. Without commands on stdin nobody would ever
                // send the stop, so the process waited until it was killed: the limit stops and keeps the movie.
                if (event.event === "state" && event.reason === "limit" && !flags.stopOnStdin) {
                    stoppedByProcess = true;
                    void session?.command({ cmd: "stop" });
                }

                // A save that fails pauses the session so its host can stop again. After this process's own stop no
                // host will: end with the error and keep the segments on disk for recovery.
                if (
                    event.event === "state" &&
                    event.state === "paused" &&
                    event.reason === "recorder" &&
                    stoppedByProcess
                ) {
                    void session?.abandon();
                }

                // Each state event re-anchors the floating controls' clock on the movie time; an error changes only
                // the entry.
                if (event.event === "state") {
                    void control?.status().then((status) => live?.notifyStatus(status, { displays: status.displays }));
                } else if (event.event === "error") {
                    void control
                        ?.status()
                        .then((status) => live?.update({ state: status.state, warning: status.warning }));
                }

                if (hostGone) {
                    return;
                }

                if (flags.json) {
                    out.print(`${SafeJSON.stringify(event)}\n`);
                } else {
                    out.printlnErr(humanLine(event));
                }
            };

            try {
                const target = flags.target
                    ? recordingTargetSchema.parse(SafeJSON.parse(flags.target, { strict: true }))
                    : defaultRecordingTarget(await listRecordingTargets(), new Set([...ancestorPids(), process.pid]));
                if (!target) {
                    throw new Error("Nothing on screen to record.");
                }

                // The default output and every session folder live here, so the folder is owner only.
                await mkdir(recordingsDir(), { recursive: true, mode: 0o700 });
                await chmod(recordingsDir(), 0o700);
                const sound = sessionAudioOf(flags);
                const activeFps = boundedNumber(flags.fps, "--fps", 0.5, 120) ?? 60;
                const idleFps = Math.min(boundedNumber(flags.idleFps, "--idle-fps", 0.1, 5) ?? activeFps, activeFps);
                session = new RecordingSession({
                    target,
                    rates: { activeFps, idleFps, threshold: SESSION_MOTION_THRESHOLD },
                    directory: recordingsDir(`session-${randomUUID()}`),
                    // The suffix keeps two sessions that start in the same second from saving over each other.
                    output: flags.output ?? recordingsDir(`recording-${stamp()}-${randomUUID().slice(0, 8)}.mp4`),
                    recorder: nativeSegmentRecorder({
                        excludeWindowIds: parseIds(flags.excludeWindowIds),
                        keepOverlays: flags.keepOverlays === true,
                        indicator: flags.indicator,
                        ...sound,
                    }),
                    join: segmentJoiner(audioTrackTitles(sound.audio)),
                    measure: movieLengthMs,
                    emit,
                    maxSeconds: boundedNumber(flags.maxSeconds, "--max-seconds", 1, RECORDING_SESSION_MAX_SECONDS),
                });
                log.info({ target, stopOnStdin: flags.stopOnStdin === true }, "recording session starting");
                const sessionControl = new SessionRecorderControl(session, {
                    target,
                    onProgress: (event) => live?.emit("progress", { ...event }),
                    audio: { sources: sound.audio ?? [], ...(sound.micDevice ? { micDevice: sound.micDevice } : {}) },
                });
                control = sessionControl;
                live = new LiveRecordingServer({
                    id: liveRecordingId("control-session", `${process.pid}-${randomUUID().slice(0, 8)}`),
                    kind: sessionControl.kind,
                    title: describeRecordingTarget(target),
                    control: sessionControl,
                });
            } catch (error) {
                emit({ event: "error", message: error instanceof Error ? error.message : String(error), fatal: true });
                process.exitCode = 1;
                return;
            }

            const active = session;
            const activeControl = control;
            const activeLive = live;
            using _live = { [Symbol.dispose]: () => activeLive?.close() };
            const outcome = await withInterrupt(
                async (signal) => {
                    // Ctrl-C or SIGTERM keeps what was recorded: a host that quits never loses the movie.
                    const stopNow = () => {
                        stoppedByProcess = true;
                        void activeControl?.stop({ wait: false }).catch((error: unknown) => {
                            log.debug({ error }, "the session was stopping already");
                        });
                    };
                    signal.addEventListener("abort", stopNow, { once: true });
                    await active.start();
                    const stopReading = flags.stopOnStdin
                        ? readCommands({
                              onLine: (line) => {
                                  const command = parseRecordingCommand(line);
                                  if ("error" in command) {
                                      emit({ event: "error", message: command.error, fatal: false });
                                      return;
                                  }

                                  if (!activeControl) {
                                      return;
                                  }

                                  // The same RecorderControl call the socket makes; a refusal is no failure here.
                                  void applyRecordingCommand(activeControl, command, (rates) =>
                                      emit({ event: "rates", ...rates })
                                  ).catch((error: unknown) => {
                                      if (command.cmd === "rates" || !(error instanceof RpcError)) {
                                          emit({
                                              event: "error",
                                              message: String(error),
                                              code: "command-refused",
                                              fatal: false,
                                          });
                                      }

                                      log.debug({ error, command: command.cmd }, "session command refused");
                                  });
                              },
                              onEnd: stopNow,
                          })
                        : undefined;
                    const result = await active.finished;
                    stopReading?.();
                    return result;
                },
                { handleTermination: true }
            );
            live?.close(outcome);
            log.info({ outcome }, "recording session ended");
            if (outcome === "failed") {
                process.exitCode = 1;
            }
        });

    capture
        .command("targets")
        .description("What a recording session can record: on-screen windows, their apps, and the displays")
        .option("--json", "JSON on stdout")
        .action(async (flags: { json?: boolean }) => {
            const targets = await listRecordingTargets();
            if (flags.json) {
                out.print(`${SafeJSON.stringify(targets)}\n`);
                return;
            }

            renderCliHeader(
                "Recording targets",
                `${targets.windows.length} windows · ${targets.displays.length} displays`
            );
            const table = createBoxTable(["KIND", "ID", "APP", "TITLE / NAME", "SIZE"]);
            for (const window of targets.windows) {
                table.push([
                    "window",
                    String(window.id),
                    window.app,
                    window.title || "—",
                    `${Math.round(window.bounds.width)}x${Math.round(window.bounds.height)}`,
                ]);
            }

            for (const display of targets.displays) {
                table.push([
                    "display",
                    String(display.index),
                    "",
                    display.name + (display.isPrimary ? " (main)" : ""),
                    `${display.width}x${display.height}`,
                ]);
            }

            out.println(table.toString());
        });
}
