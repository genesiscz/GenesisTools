import { existsSync } from "node:fs";
import { join } from "node:path";
import { whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { formatBytes, parseDuration } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { foldText, OCR_BOX_LEVELS, type OcrBoxLevel } from "@genesiscz/utils/macos/ocr-boxes";
import { DISPLAY_POLICIES, languageSettings, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import {
    AUDIO_SOURCES,
    type RecorderSettingsPatch,
    type RecorderStatus,
    RpcError,
} from "@genesiscz/utils/screen-recorder/control";
import { callRecorder, RecorderClient } from "@genesiscz/utils/screen-recorder/live";
import { microphoneReasonText } from "@genesiscz/utils/screen-recorder/microphone";
import { createBoxTable } from "@genesiscz/utils/table";
import { formatClock, localTime, parseClock } from "@genesiscz/utils/transcribe/render";
import { type Command, Option } from "commander";
import { collectAndReport } from "../lib/collect";
import { hasFrameIndex, ocrBacklog, ocrPendingNote } from "../lib/frame-index";
import { meetingEnded } from "../lib/meeting-end";
import {
    captureBlockersRead,
    captureBlockersStatusLines,
    NEVER_CAPTURE_KEY,
    neverCaptureCostLines,
    quitCaptureBlockersNow,
} from "../lib/never-capture";
import { CallWindowReader } from "../lib/own-recording/observe";
import { keepsCallShape } from "../lib/own-recording/setting";
import {
    parseAudioSources,
    parseDisplayPolicy,
    type StartOptions,
    startMeetingRecording,
    waitForRecorder,
} from "../lib/record-start";
import { runRecorder, stateDisplays } from "../lib/recorder";
import { framesOnDisk, meetingLiveId, readRecorderState, requestRecorderStop } from "../lib/recorder-shared";
import { meetingScreen, type ScreenBoxFrame } from "../lib/screen-boxes";
import { screenTimeline } from "../lib/screen-timeline";
import { type SetSettingsFlags, settingsPatchFromFlags } from "../lib/settings-flags";
import { errorText, fail, TOOL, unknownMeetingText } from "../lib/shared";
import { LineClock } from "../lib/sound-clock";
import { PAUSE_REMINDER_SEC } from "../lib/watch-auto";
import { captureCostRead, windowJson } from "../lib/window-reads";

const { log } = logger.scoped("meetings-record-cmd");

const STOP_WAIT_MS = 75_000;

export { parseAudioSources, parseDisplayPolicy };

async function start(opts: StartOptions): Promise<void> {
    try {
        const result = await startMeetingRecording(opts);
        if (result.watcherOff) {
            ui.raw(
                `Watcher autostart is off for this store, so start it with \`${toolCommand("meetings", "watch")}\`.`
            );
        }
        ui.ok(
            `Recording ${result.withoutScreen ? `sound only (${result.partial})` : "the screen"} for ${result.meeting}${result.project ? ` (project ${result.project})` : ""}, as ${result.identity}.`
        );
        ui.dim(`Pause: ${TOOL} record pause · stop: ${TOOL} record stop · status: ${TOOL} record status`);
    } catch (err) {
        fail(err);
    }
}

/**
 * The running meeting recorder's live recording id, or undefined when nothing records: then the asked change (a mark,
 * a pause, a setting) was not made, so the command exits 1 (MC14).
 */
function runningRecorder(store: MeetingStore): { id: string; meetingId: string; pid: number } | undefined {
    const current = readRecorderState(store);

    if (!current.running || !current.state) {
        ui.info("Nothing is recording.");
        process.exitCode = 1;
        return undefined;
    }

    return { id: meetingLiveId(current.state.meetingId), meetingId: current.state.meetingId, pid: current.state.pid };
}

/** One call on the recorder's socket; a refusal (not paused, unknown display) is printed and fails the command. */
async function callRunning<T>(
    store: MeetingStore,
    use: (recorder: RecorderClient) => Promise<T>
): Promise<{ result: T; meetingId: string } | undefined> {
    const running = runningRecorder(store);

    if (!running) {
        return undefined;
    }

    try {
        const recorder = await RecorderClient.connect(running.id);

        try {
            return { result: await use(recorder), meetingId: running.meetingId };
        } finally {
            recorder.close();
        }
    } catch (err) {
        const message =
            err instanceof RpcError
                ? `${err.message} (code ${err.code})`
                : `${errorText(err)}. The recorder (pid ${running.pid}) may be from an older version; stop it: kill ${running.pid}`;
        fail(new Error(message, { cause: err }));
        return undefined;
    }
}

async function pauseOrResume(command: "pause" | "resume"): Promise<void> {
    const answer = await callRunning(new MeetingStore(), (recorder) =>
        command === "pause"
            ? recorder.pause({ requestedBy: whoIsCallingHere().isInAgent ? "agent" : "cli" })
            : recorder.resume()
    );

    if (answer) {
        ui.ok(
            command === "pause"
                ? `Paused ${answer.meetingId}. Resume: ${TOOL} record resume`
                : `Recording ${answer.meetingId} again.`
        );
    }
}

/** A marker at this moment of the running recording, at its time in the meeting's movie. */
async function markMoment(label: string): Promise<void> {
    const answer = await callRunning(new MeetingStore(), (recorder) => recorder.addMarker(label));

    if (answer) {
        ui.ok(
            `Marked "${answer.result.label}" at ${(answer.result.atMs / 1000).toFixed(1)} s of ${answer.meetingId}'s movie.`
        );
    }
}

/** Connected displays, with the ones being recorded marked. */
async function displayList(opts: { json?: boolean }): Promise<void> {
    const answer = await callRunning(new MeetingStore(), (recorder) => recorder.listDisplays());

    if (!answer) {
        return;
    }

    if (opts.json) {
        out.result(SafeJSON.stringify(answer.result, null, 2));
        return;
    }

    for (const display of answer.result) {
        out.println(
            `${display.recorded ? "●" : "○"} ${display.id}  ${display.name}${display.main ? " (main)" : ""}  index ${display.index}`
        );
    }
}

async function displayChange(method: "add" | "remove" | "switch", rawId: string): Promise<void> {
    const displayId = Number(rawId);

    if (!Number.isInteger(displayId)) {
        fail(`"${rawId}" is not a display id; list them: ${TOOL} record display list`);
        return;
    }

    const answer = await callRunning(new MeetingStore(), (recorder) =>
        method === "add"
            ? recorder.addDisplay(displayId)
            : method === "remove"
              ? recorder.removeDisplay(displayId)
              : recorder.switchDisplay(displayId)
    );

    if (answer) {
        ui.ok(`Recording displays ${answer.result.chosen?.join(", ") ?? "by the policy"} from now on.`);
    }
}

async function muteSource(raw: string | undefined, muted: boolean): Promise<void> {
    const source =
        (raw === undefined ? undefined : parseAudioSources(raw)?.[0]) ??
        (await pickEnumFlag({
            tool: TOOL,
            subcommand: ["record", muted ? "mute" : "unmute"],
            flag: "<source>",
            given: raw ?? true,
            values: AUDIO_SOURCES,
        }));

    if (!source) {
        return;
    }

    const answer = await callRunning(new MeetingStore(), (recorder) => recorder.muteAudio(source, muted));

    if (answer) {
        ui.ok(
            muted
                ? `Muted the ${source} sound; its file keeps silence for this time.`
                : `Recording the ${source} sound again.`
        );
    }
}

async function setSettings(opts: SetSettingsFlags): Promise<void> {
    let patch: RecorderSettingsPatch;

    try {
        patch = settingsPatchFromFlags(opts);
    } catch (error) {
        fail(error);
        return;
    }

    const answer = await callRunning(new MeetingStore(), (recorder) =>
        Object.keys(patch).length > 0 ? recorder.setSettings(patch) : recorder.getSettings()
    );

    if (!answer) {
        return;
    }

    if (opts.json) {
        out.result(SafeJSON.stringify(answer.result, null, 2));
        return;
    }

    const { settings, applied } = answer.result;
    const ocr = settings.ocr.enabled
        ? `OCR on (${settings.ocr.languages.join(", ")}, at least ${settings.ocr.minChars} characters)`
        : "OCR off";
    ui.ok(
        `${settings.activeFps} fps active, ${settings.idleFps} idle, threshold ${settings.threshold} %, long side ${settings.maxLongSide} px, ${ocr}${applied ? ` (${applied})` : ""}`
    );
}

async function displayMode(raw: string): Promise<void> {
    const mode = parseDisplayPolicy(raw);

    if (mode === undefined) {
        fail(`"${raw}" is none of ${DISPLAY_POLICIES.join(", ")} or a screen index.`);
        return;
    }

    const answer = await callRunning(new MeetingStore(), (recorder) => recorder.setDisplayMode(mode));

    if (answer) {
        ui.ok(`Recording ${typeof mode === "number" ? `screen ${mode}` : mode} from now on.`);
    }
}

async function stop(opts: { meeting?: string; startedAt?: string }): Promise<void> {
    const store = new MeetingStore();
    const current = readRecorderState(store);

    // Nothing to stop is the state a stop asks for: one line and exit 0, no "Stopping" before it (MC18).
    if (!current.running || !current.state) {
        ui.info("Nothing is recording.");
        return;
    }

    ui.dim("Stopping; the recorder converts its last frames, writes the summary and collects first.");
    const answer = await callRunning(store, async (recorder) =>
        requestRecorderStop(store, opts, () => recorder.stop())
    );

    if (!answer?.result) {
        ui.info("That recording has already ended.");
        return;
    }

    const stopped = await waitForRecorder(() => !readRecorderState(store).running, STOP_WAIT_MS);

    if (!stopped) {
        fail(`The recorder is still running after ${STOP_WAIT_MS / 1000} s (pid ${current.state?.pid}).`);
        return;
    }

    const record = current.state ? store.read(current.state.meetingId) : undefined;
    const recording = record?.recording;
    const failed = recording?.stopReason === "failed" || recording?.stopReason === "error";

    // The answer says `error` also when the recorder could not save its failed finish to the record.
    if (failed || answer.result.outcome === "error") {
        fail(
            `Recording failed: ${recording?.warning ?? (failed ? recording?.stopReason : "the recording could not be finished")}`
        );
        return;
    }

    ui.ok(`Stopped ${record?.id ?? ""}: ${recording?.frames ?? 0} frames, ${formatBytes(recording?.bytes ?? 0)}.`);

    if (recording?.warning) {
        ui.warn(recording.warning);
    }

    if (recording?.ocrWarning) {
        ui.warn(recording.ocrWarning);
    }

    // The recorder collected as its last post-processing step; a recorder without that step leaves it to us.
    if (answer.result.notes) {
        for (const line of answer.result.notes) {
            ui.dim(line);
        }
    } else if (record) {
        await collectAndReport(store, record);
    }
}

async function status(opts: { json?: boolean }): Promise<void> {
    const store = new MeetingStore();
    const current = readRecorderState(store);
    const live =
        current.running && current.state
            ? await callRecorder<RecorderStatus>({
                  id: meetingLiveId(current.state.meetingId),
                  method: "status",
              }).catch((err: unknown) => {
                  log.debug({ err }, "recorder status over its socket failed");
                  return undefined;
              })
            : undefined;

    const meetingId = current.running ? current.state?.meetingId : undefined;
    const ocrWarning = meetingId ? store.read(meetingId)?.recording?.ocrWarning : undefined;
    const ocrPending = meetingId ? ocrBacklog(store.folder(meetingId)).length : 0;

    if (opts.json) {
        out.result(
            SafeJSON.stringify(
                { ...current, ...(live ? { live } : {}), ...(ocrWarning ? { ocrWarning } : {}), ocrPending },
                null,
                2
            )
        );
        return;
    }

    if (!current.running || !current.state) {
        ui.info("Nothing is recording.");
        return;
    }

    const state = current.state;
    const paused = live ? live.state === "paused" : state.paused;
    const displays = live?.displays.length
        ? live.displays.map((display) => `${display.name} (${display.id})`).join(", ")
        : stateDisplays(state);
    ui.ok(
        `${paused ? "Paused" : "Recording"} ${state.meetingId} since ${localTime(state.startedAt)} (${displays}, ${state.backend ?? "peekaboo"}, pid ${state.pid})`
    );
    ui.dim(
        `${live?.frames ?? state.frames} frames, ${formatBytes(state.bytes)}${state.lastFrameAt ? `, last at ${localTime(state.lastFrameAt)}` : ""}`
    );
    const sound = state.sound;

    if (sound?.path === "session") {
        ui.dim(`Sound: continuous session (${sound.sources.join(", ")})`);
    } else if (sound?.since && sound.reason) {
        ui.dim(
            `Sound: inside the screen pieces since ${localTime(sound.since).slice(-5)}, the continuous session stopped: ${sound.reason}`
        );
    } else if (sound) {
        ui.dim("Sound: inside the screen pieces (the setting)");
    }

    if (state.microphone) {
        ui.dim(`Microphone: ${state.microphone.name} (${microphoneReasonText(state.microphone.reason)})`);
    }

    const blockers = live?.captureBlockers ?? state.captureBlockers;

    if (blockers) {
        const relaunch =
            blockers.quit.length > 0
                ? (await new MeetingsConfigStore().read()).global.capture.recorders.native.neverCapture.relaunch
                : true;

        for (const line of captureBlockersStatusLines(blockers, relaunch)) {
            ui.dim(line);
        }
    }

    const framesDir = join(store.folder(state.meetingId), "frames");

    if (existsSync(framesDir)) {
        const names = new Map([...(state.displays ?? []), ...(live?.displays ?? [])].map((one) => [one.id, one.name]));
        const perDisplay = [...framesOnDisk(framesDir).perDisplay].sort(([a], [b]) => a - b);

        if (perDisplay.length > 0) {
            ui.dim(
                `frames per display: ${perDisplay.map(([id, count]) => `${names.get(id) ?? "display"} (${id}) ${count}`).join(", ")}`
            );
        }
    }

    ui.dim(`folder: ${store.folder(state.meetingId)}`);

    if (!live) {
        ui.warn("The recorder does not answer on its socket; it may be from an older version.");
    }

    if (ocrPending > 0) {
        ui.dim(ocrPendingNote(ocrPending));
    }

    const warning = live?.warning ?? state.warning;

    if (warning) {
        ui.warn(warning);
    }

    if (ocrWarning) {
        ui.warn(ocrWarning);
    }
}

async function runCommand(
    id: string,
    opts: { display?: string; audio?: string; withoutScreen?: string; fromWatcher?: boolean }
): Promise<void> {
    const store = new MeetingStore();

    try {
        const config = await new MeetingsConfigStore().read();
        const display = opts.display === undefined ? undefined : parseDisplayPolicy(opts.display);
        const { observe, autoRecord } = config.sources.recorder;
        await runRecorder({
            store,
            meetingId: id,
            withoutScreen: opts.withoutScreen,
            startedBy: opts.fromWatcher ? "watcher" : "person",
            pauseReminderSec: autoRecord.notify ? (autoRecord.pauseReminderSec ?? PAUSE_REMINDER_SEC) : 0,
            display,
            capture: config.global.capture,
            minSeparation: config.global.speakerLabels.channels.minSeparation,
            ocrLanguages: languageSettings(config).ocr,
            ...(observe.enabled
                ? {
                      callWindow: (run) =>
                          new CallWindowReader({
                              ...run,
                              everyMs: observe.everyMs,
                              keepShape: keepsCallShape(config),
                          }),
                  }
                : {}),
            ...(opts.audio ? { audio: parseAudioSources(opts.audio) ?? [] } : {}),
        });
    } catch (err) {
        log.error({ err, id }, "recorder failed");
        process.exitCode = 1;
    }

    // Every recording ends here, however it was started (by hand, by the watcher, from the REPL), and a failed one
    // still ended the meeting.
    await meetingEnded(store, id);
}

interface ScreenOptions {
    timeline?: boolean;
    all?: boolean;
    frame?: string;
    at?: string;
    window?: string;
    json?: boolean;
    boxes?: boolean;
    match?: string;
    level?: string;
    out?: string;
    limit?: string;
}

async function timeline(store: MeetingStore, record: MeetingRecord, opts: ScreenOptions): Promise<void> {
    try {
        const view = await screenTimeline({ store, record, all: opts.all === true, frame: opts.frame });

        if (opts.json) {
            out.result(windowJson(view));
            return;
        }

        for (const frame of view.frames) {
            out.println(
                `${frame.inPause ? "in a pause" : formatClock(frame.meetingSec)}  d${frame.displayId ?? "?"}  ${frame.file}${frame.pending ? "  (OCR pending)" : ""}`
            );

            for (const line of frame.lines ?? frame.changed) {
                out.println(`    ${line.text}`);
            }
        }

        if (view.pending > 0) {
            ui.warn(`${ocrPendingNote(view.pending)}. Read them now: ${TOOL} ocr ${record.id}`);
        }
    } catch (err) {
        fail(err);
    }
}

async function cost(opts: { json?: boolean }): Promise<void> {
    try {
        const view = await captureCostRead();

        if (opts.json) {
            out.result(windowJson(view));
            return;
        }

        // The report is the command's result, so it goes to stdout like show and overview (MC19).
        out.println(`one kept frame: ${view.keptFrameCpuMs} ms CPU (${view.source})`);

        if (view.observed) {
            out.println(
                `last recording ${view.observed.meeting}: ${view.observed.framesPerMin} frames/min on ${view.observed.displays} displays, about ${view.observed.cpuSecPerMin} s CPU per minute`
            );
        }

        for (const choice of view.activeFps) {
            out.println(`  ${choice.value} fps while changing: at most ${choice.maxCpuSecPerMin} s CPU per minute`);
        }

        for (const choice of view.displays) {
            out.println(`  displays ${choice.value}: at most ${choice.maxCpuSecPerMin} s CPU per minute`);
        }

        if (view.thresholdNote) {
            out.println(`  threshold: ${view.thresholdNote}`);
        }

        for (const line of neverCaptureCostLines(view.neverCapture)) {
            out.println(line);
        }
    } catch (err) {
        fail(err);
    }
}

async function blockers(opts: { quit?: boolean; json?: boolean }): Promise<void> {
    try {
        if (opts.quit) {
            const result = await quitCaptureBlockersNow();

            if (opts.json) {
                out.result(windowJson(result));
            }

            if (!result.listed) {
                ui.warn(`The recorder cannot list never-capture windows: ${result.reason ?? "unknown reason"}`);
                process.exitCode = 1;
                return;
            }

            if (result.stayed.length > 0) {
                process.exitCode = 1;
            }

            if (opts.json) {
                return;
            }

            const names = (rows: typeof result.quit) => rows.map((app) => app.name).join(", ");

            if (result.quit.length > 0) {
                ui.ok(`Quit: ${names(result.quit)}`);
            }

            if (result.stayed.length > 0) {
                ui.warn(`Still running: ${names(result.stayed)}`);
            }

            if (result.outside.length > 0) {
                ui.info(
                    `Not quit, not in the allow list: ${names(result.outside)}. To quit them too, add their bundle ids (${result.outside.flatMap((app) => (app.bundleId ? [app.bundleId] : [])).join(", ")}) to ${result.configKey}. "config set" replaces the whole list, so read the current one first (${toolCommand("meetings", "config", "show", result.configKey)}) and keep its entries.`
                );
            }

            if (result.quit.length + result.stayed.length + result.outside.length === 0) {
                ui.info("No app keeps a never-capture window.");
            }

            return;
        }

        const view = await captureBlockersRead();

        if (opts.json) {
            out.result(windowJson(view));

            if (!view.listed || !view.apps) {
                process.exitCode = 1;
            }

            return;
        }

        if (!view.listed || !view.apps) {
            ui.warn(`The recorder cannot list never-capture windows: ${view.reason ?? "unknown reason"}`);
            process.exitCode = 1;
            return;
        }

        if (view.apps.length === 0) {
            ui.info("No app keeps a never-capture window.");
            return;
        }

        const table = createBoxTable(["APP", "BUNDLE ID", "DISPLAYS", "ALLOW LIST"]);

        for (const app of view.apps) {
            table.push([app.name, app.bundleId ?? "", app.displays.join(", "), app.allowListed ? "yes" : "no"]);
        }

        out.println(table.toString());
        ui.dim(
            `Action: ${view.action} (${NEVER_CAPTURE_KEY}.action). Quit the allow-listed ones now: ${toolCommand("meetings", "record", "blockers", "--quit")}`
        );
    } catch (err) {
        fail(err);
    }
}

async function screen(ref: string, opts: ScreenOptions): Promise<void> {
    const store = new MeetingStore();
    const record = store.resolve(ref);

    if (!record) {
        fail(unknownMeetingText(store, ref));
        return;
    }

    if (opts.timeline) {
        await timeline(store, record, opts);
        return;
    }

    const atSec = opts.at ? parseClock(opts.at) : undefined;
    const windowSec = parseDuration(opts.window ?? "30s") / 1000;

    if (atSec === undefined && !opts.match) {
        fail(`--at needs a transcript time: 1:23:50, 23:50 or 90 (seconds), or give --match <text>.`);
        return;
    }

    if (opts.boxes && !opts.out) {
        fail("--boxes needs --out <dir>: the drawn frames and the crops go there.");
        return;
    }

    if (opts.level !== undefined && !OCR_BOX_LEVELS.includes(opts.level as OcrBoxLevel)) {
        out.println(suggestEnumFlag(`${TOOL} screen ${ref}`, "--level", OCR_BOX_LEVELS));
        process.exitCode = 1;
        return;
    }

    if (!hasFrameIndex(store.folder(record.id))) {
        fail(`${record.id} has no screen recording. Record one: ${TOOL} record start --meeting ${record.id}`);
        return;
    }

    const result = await meetingScreen({
        store,
        record,
        ...(atSec !== undefined ? { atSec } : {}),
        windowSec,
        ...(opts.match ? { match: opts.match } : {}),
        limit: Number(opts.limit ?? 5),
        ...(opts.boxes && opts.out
            ? { boxes: { level: (opts.level as OcrBoxLevel | undefined) ?? "block", outDir: opts.out } }
            : {}),
    });
    const { spans, recorded, displays, frames } = result;
    const clock = LineClock.of(store.folder(record.id), result.zeroMs);
    const clockOf = (ms: number): string => formatClock(Math.max(0, clock.secAt(ms)));
    // A picture from inside a hole of the clock has no time in the transcript.
    const frameClock = (ms: number): string => (clock.holds(ms) ? clockOf(ms) : "--:--");
    const textOf = (line: { text: string; pending?: true }): string =>
        line.pending ? "(OCR pending)" : line.text.trim() || "(no text)";

    if (result.pending > 0 && !opts.json) {
        ui.warn(`${ocrPendingNote(result.pending)}. Read them now: ${TOOL} ocr ${record.id}`);
    }

    if (result.boxes) {
        printScreenBoxes(result.boxes, opts, frameClock);
        return;
    }

    if (opts.json) {
        out.result(SafeJSON.stringify(frames, null, 2));
        return;
    }

    if (atSec === undefined) {
        for (const line of frames) {
            out.println(`── ${frameClock(Date.parse(line.at))}  ${join(store.folder(record.id), line.file)}`);
            out.println(line.text.trim());
        }

        if (frames.length === 0) {
            ui.warn(`No frame of ${record.id} shows "${opts.match}".`);
        }

        return;
    }

    if (!recorded) {
        const ran = spans.map((span) => `${clockOf(span.fromMs)}–${clockOf(span.toMs)}`).join(", ");
        ui.warn(
            `The screen was not recorded at ${formatClock(atSec)}.${ran ? ` The recording ran ${ran}.` : ""}${frames.length > 0 ? " The frames near it:" : ""}`
        );
    }

    const names = new Map((record.recording?.displays ?? []).map((display) => [display.id, display.name]));

    for (const display of displays) {
        if (display.displayId !== undefined && (displays.length > 1 || names.size > 1)) {
            out.println(`## ${names.get(display.displayId) ?? "display"} (${display.displayId})`);
        }

        for (const line of display.frames) {
            const since = line.unchanged
                ? ` (still on the screen at ${formatClock(atSec)}: nothing changed since)`
                : "";
            out.println(`── ${frameClock(Date.parse(line.at))}${since}  ${join(store.folder(record.id), line.file)}`);
            out.println(textOf(line));
        }
    }
}

/** The line of a box to print: the one that holds the match (a block's first line may not, MC21), else the first. */
function shownLine(text: string, match: string | undefined): string {
    const lines = text.split("\n");
    const wanted = match ? foldText(match) : undefined;
    return (wanted ? lines.find((line) => foldText(line).includes(wanted)) : undefined) ?? lines[0] ?? "";
}

/** `screen --boxes`: each frame's matching or changed boxes, the drawn frame and the crop of each box. */
function printScreenBoxes(results: ScreenBoxFrame[], opts: ScreenOptions, clockOf: (ms: number) => string): void {
    if (opts.json) {
        out.result(SafeJSON.stringify(results, null, 2));
        return;
    }

    for (const frame of results) {
        const what = frame.selection === "match" ? `matching "${opts.match}"` : "changed since the frame before";
        out.println(`── ${clockOf(Date.parse(frame.at))}  ${frame.file}: ${frame.boxes.length} boxes ${what}`);

        if (frame.annotated) {
            out.println(`   drawn: ${frame.annotated}`);
        }

        for (const [index, box] of frame.boxes.entries()) {
            const crop = frame.crops.find((path) => path.endsWith(`.${index + 1}.png`));
            out.println(
                `   ${index + 1}. ${box.x},${box.y} ${box.width}x${box.height}  ${shownLine(box.text, opts.match)}${crop ? `  ${crop}` : ""}`
            );
        }
    }

    if (results.length === 0) {
        ui.warn("No frame to draw boxes on.");
    }
}

export function registerRecordCommands(program: Command): void {
    const record = program
        .command("record")
        .description("Record the screen during a meeting: frames when it changes, with OCR");

    record
        .command("start")
        .description("Start recording; creates the meeting unless --meeting names one")
        .option("--meeting <ref>", "record for this existing meeting")
        .option("--source <ref>", "build the meeting from a source's meeting: wisprflow:<id>")
        .option("--title <text>", "the new meeting's title (default: the calendar event, or the time)")
        .option("--project <name>", "its project (a new name joins the known projects)")
        .option(
            "--display <which>",
            "all, follow-focus, main or a screen index (default: the capture.displays setting, follow-focus)"
        )
        .option("--audio <sources>", "also record sound beside the frames: mic, system or mic,system (.m4a in audio/)")
        .option("-y, --yes", "never prompt (project, permissions)")
        .addOption(new Option("--from-watcher").hideHelp())
        .action(start);

    record
        .command("stop")
        .description("Stop the recording and write its summary into the meeting")
        .option("--meeting <id>", "stop only this meeting")
        .option("--started-at <iso>", "stop only this recorder run")
        .action(stop);
    record
        .command("pause")
        .description("Pause the recording; the time paused is not recorded")
        .action(() => pauseOrResume("pause"));
    record
        .command("resume")
        .description("Record again after a pause")
        .action(() => pauseOrResume("resume"));
    record
        .command("mark")
        .argument("<label>", "what happened (1 to 80 characters)")
        .description("Mark this moment of the recording with a label; the meeting's editor project lists it")
        .action(markMoment);
    record
        .command("mute")
        .argument("[source]", "mic or system")
        .description("Mute a recorded sound source; the file keeps silence for the time")
        .action((source: string | undefined) => muteSource(source, true));
    record
        .command("unmute")
        .argument("[source]", "mic or system")
        .description("Record the sound source again")
        .action((source: string | undefined) => muteSource(source, false));
    record
        .command("set")
        .description("Change the running recording's settings; applied at once (no option: print them)")
        .option("--active-fps <n>", "frames per second while the screen changes")
        .option("--idle-fps <n>", "frames per second while it does not")
        .option("--threshold <percent>", "the share of the screen that must change for a frame")
        .option("--max-long-side <px>", "the longest side of a frame")
        .option("--ocr", "read the text of each kept frame (Vision OCR)")
        .option("--no-ocr", "stop reading the text of the frames")
        .option("--ocr-languages <list>", "the OCR languages in order of preference, comma separated (en-US,cs-CZ)")
        .option("--ocr-min-chars <n>", "OCR text shorter than this is stored as no text, 0–1000")
        .option("--json", "print the settings as JSON")
        .action(setSettings);
    const display = record
        .command("display")
        .description("Which displays a running recording records; applies at once");
    display
        .command("list")
        .description("The connected displays; ● marks those recorded")
        .option("--json", "print JSON")
        .action(displayList);
    display
        .command("add")
        .argument("<displayId>", "a display id from record display list")
        .description("Record this display too")
        .action((id: string) => displayChange("add", id));
    display
        .command("remove")
        .argument("<displayId>", "a display id from record display list")
        .description("Stop recording this display")
        .action((id: string) => displayChange("remove", id));
    display
        .command("switch")
        .argument("<displayId>", "a display id from record display list")
        .description("Record only this display")
        .action((id: string) => displayChange("switch", id));
    display
        .command("mode")
        .argument("<mode>", `${DISPLAY_POLICIES.join(", ")} or a screen index`)
        .description("Record by a policy again, instead of chosen displays")
        .action(displayMode);
    record.command("status").description("What is being recorded").option("--json", "print JSON").action(status);
    record
        .command("cost")
        .description("What each capture choice costs in CPU: the bench's cost per kept frame and the last recording")
        .option("--json", "print JSON")
        .action(cost);
    record
        .command("blockers")
        .description(
            "The apps that keep a never-capture window on a display (each capture stream there slows the screen)"
        )
        .option("--quit", "quit the apps of the allow list now (capture.recorders.native.neverCapture.quitApps)")
        .option("--json", "print JSON")
        .action(blockers);
    record
        .command("run", { hidden: true })
        .argument("<meeting>", "the meeting id")
        .option("--display <which>", "all, follow-focus, main or a screen index")
        .option("--audio <sources>", "mic, system or mic,system")
        .option("--without-screen <reason>", "capture audio only and save why frames were omitted")
        .option("--from-watcher", "the watcher started it, so it ends with its call")
        .description("The recorder process itself; record start runs it")
        .action(runCommand);

    program
        .command("screen")
        .argument("<meeting>", "meeting id, a unique prefix, last, or wisprflow:<id>")
        .description("The OCR text of the screen around a transcript time, or the frames that show a text")
        .option("--at <time>", "transcript time: 1:23:50, 23:50 or seconds")
        .option("--window <duration>", "how wide a window around it", "30s")
        .option("--match <text>", "only boxes (with --boxes) or frames (without --at) that hold this text")
        .option("--limit <n>", "with --match and no --at: at most this many frames", "5")
        .option("--boxes", "draw the matching or changed OCR boxes on each frame and write a crop of each")
        .option("--level [level]", `box size: ${OCR_BOX_LEVELS.join(" or ")} (default block)`)
        .option("--out <dir>", "where --boxes writes the drawn frames and crops")
        .option(
            "--timeline",
            "every frame in time order with the OCR lines that changed since the display's earlier one"
        )
        .option("--all", "with --timeline: every line of each frame too")
        .option(
            "--frame <file>",
            "with --timeline: only this frame (its file, as the timeline names it), with every line"
        )
        .option("--json", "print JSON")
        .action(screen);
}
