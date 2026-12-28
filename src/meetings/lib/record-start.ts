import { spawnToolDetached } from "@genesiscz/utils/cli";
import { logger } from "@genesiscz/utils/logger";
import { calendarAround } from "@genesiscz/utils/meetings/calendar";
import { DISPLAY_POLICIES, type DisplayPolicy, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import {
    type MeetingRecord,
    MeetingStore,
    missingMeetingText,
    type RecordingBlock,
} from "@genesiscz/utils/meetings/record";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { AUDIO_SOURCES, type AudioSource } from "@genesiscz/utils/screen-recorder/control";
import { localTime } from "@genesiscz/utils/transcribe/render";
import { ensureScreenRecording } from "./grants";
import { linkSource } from "./link";
import { resolveProject } from "./project";
import { type RecorderState, readRecorderState, recorderAcknowledged } from "./recorder-shared";
import { errorText, TOOL } from "./shared";
import { sourceRefOf } from "./sources";
import { deliverStartFailures } from "./start-failures";
import { ensureWatcher, shouldStartWatcherForRecording } from "./watcher";

const { log } = logger.scoped("meetings-record-start");
/** `mic,system` as audio sources; undefined when a part is none of them. */
export function parseAudioSources(raw: string): AudioSource[] | undefined {
    const parts = raw
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    return parts.every((part): part is AudioSource => (AUDIO_SOURCES as readonly string[]).includes(part))
        ? [...new Set(parts)]
        : undefined;
}

export function parseDisplayPolicy(raw: string): DisplayPolicy | undefined {
    if ((DISPLAY_POLICIES as readonly string[]).includes(raw)) {
        return raw as DisplayPolicy;
    }

    const index = Number(raw);
    return /^\d+$/.test(raw) && Number.isInteger(index) ? index : undefined;
}
const WAIT_STEP_MS = 500;
/** On a busy Mac a recorder reported after more than 30 s; the wait ends sooner when its process does. */
const START_WAIT_MS = 75_000;
const STOP_LATE_MS = 10_000;

export async function waitForRecorder(
    check: () => boolean,
    timeoutMs: number,
    alive: () => boolean = () => true
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (check()) {
            return true;
        }

        if (!alive()) {
            break;
        }

        await Bun.sleep(Math.min(WAIT_STEP_MS, deadline - Date.now()));
    }

    return check();
}

/**
 * Waits until the recorder with this pid reports. One that never does is stopped, so a start that is said to have
 * failed does not record.
 */
export async function recorderReports(options: {
    pid: number;
    reported: () => boolean;
    timeoutMs: number;
    /** How long a stopped recorder gets to end. */
    stopWaitMs?: number;
}): Promise<void> {
    const { pid, reported, timeoutMs, stopWaitMs = STOP_LATE_MS } = options;
    const alive = () => isProcessAlive(pid);

    if (await waitForRecorder(reported, timeoutMs, alive)) {
        return;
    }

    if (!alive()) {
        throw new Error("The recorder ended before it reported.");
    }

    try {
        // pid-verified: spawned here moments ago as the leader of its own detached group.
        process.kill(-pid, "SIGTERM");
    } catch (err) {
        log.debug({ err, pid }, "the late recorder had already ended");
    }

    const ended = await waitForRecorder(() => !alive(), stopWaitMs);
    log.warn({ pid, ended }, "asked a recorder that did not report to stop");
    const late = `The recorder did not report within ${timeoutMs / 1000} s`;
    throw new Error(
        ended
            ? `${late}, so it was stopped.`
            : `${late} and did not end when asked: process ${pid} can still record. Stop it with: kill -KILL -- -${pid}`
    );
}

/** The meeting to record: named, built from a source, or new (with the calendar event around now). */
async function meetingToRecord(
    store: MeetingStore,
    opts: { meeting?: string; source?: string; title?: string; project?: string; yes?: boolean }
): Promise<MeetingRecord> {
    const config = new MeetingsConfigStore(store.storage);

    if (opts.meeting) {
        const record = store.resolve(opts.meeting);

        if (!record) {
            throw new Error(missingMeetingText(store, opts.meeting, `No meeting "${opts.meeting}" (${TOOL} list)`));
        }

        return record;
    }

    if (opts.source) {
        const { record } = await linkSource({
            store,
            config,
            sourceRef: opts.source,
            project: opts.project,
            command: "record start",
            createdBy: "record",
            quiet: opts.yes,
        });
        return record;
    }

    const now = new Date();
    const calendar = await calendarAround(now);
    const title = opts.title ?? calendar?.title ?? `Meeting ${localTime(now.toISOString()).slice(11)}`;
    const { project } = await resolveProject({
        config,
        flag: opts.project,
        facts: { title, calendar: calendar?.calendar },
        quiet: opts.yes,
    });

    return store.create(
        {
            title,
            start: now.toISOString(),
            createdBy: "record",
            ...(project ? { project } : {}),
            ...(calendar ? { calendar } : {}),
        },
        {
            command: "record start",
            change: `created "${title}"${calendar ? ` from calendar ${calendar.calendar ?? ""}` : ""}`,
        }
    );
}

/** Whether this start goes on with a recording that a person started and whose recorder died. */
export function resumesPersonRecording(
    state: Pick<RecorderState, "meetingId" | "startedBy">,
    record: { id: string; recording?: Partial<Pick<RecordingBlock, "status" | "stopReason">> }
): boolean {
    return (
        state.meetingId === record.id &&
        state.startedBy === "person" &&
        record.recording?.status === "recording" &&
        record.recording.stopReason === undefined
    );
}

export interface StartOptions {
    meeting?: string;
    source?: string;
    title?: string;
    project?: string;
    display?: string;
    audio?: string;
    yes?: boolean;
    /** The watcher owns failure reporting when it spawns this command. */
    fromWatcher?: boolean;
}

export async function startMeetingRecording(opts: StartOptions, store = new MeetingStore()) {
    const current = readRecorderState(store);
    const audio = opts.audio === undefined ? [] : parseAudioSources(opts.audio);
    if (audio === undefined) {
        throw new Error(`--audio ${opts.audio} is not a list of ${AUDIO_SOURCES.join(", ")} (for example mic,system).`);
    }
    if (current.running) {
        throw new Error(
            `Already recording ${current.state?.meetingId ?? "a meeting"}. Stop it first: ${TOOL} record stop`
        );
    }
    const display = opts.display === undefined ? undefined : parseDisplayPolicy(opts.display);
    if (opts.display !== undefined && display === undefined) {
        throw new Error(
            `--display ${opts.display} is none of ${DISPLAY_POLICIES.join(", ")} or a screen index (0, 1, 2 …).`
        );
    }
    const {
        global: { capture },
    } = await new MeetingsConfigStore(store.storage).read();
    const fallbackSources = opts.audio === undefined ? capture.recorders.native.audio.sources : audio;
    const canKeepSound = capture.soundWithoutScreen && fallbackSources.length > 0;
    const record = await meetingToRecord(store, opts);
    const source = sourceRefOf(record);
    // A resume by the watcher keeps who started the recording: a person's stays theirs, with its pause reminder.
    const resumesPersons = current.state !== undefined && resumesPersonRecording(current.state, record);
    const key = source ? `${source.sourceId}:${source.sourceMeetingId}` : record.id;
    const report = async (problem: string, partial: boolean) => {
        if (!opts.fromWatcher) {
            await deliverStartFailures(store, { key, meeting: record.title || record.id, problem, partial }).catch(
                (err: unknown) =>
                    log.error({ err, meeting: record.id, problem }, "could not persist the recording start alert")
            );
        }
    };
    let identity: string;
    let partial: string | undefined;
    let withoutScreen = false;
    try {
        const grant = await ensureScreenRecording({ quiet: opts.yes, allowSoundOnly: canKeepSound });
        identity = grant.identity;
        withoutScreen = !grant.granted;
        if (withoutScreen && !canKeepSound) {
            throw new Error(grant.message ?? `Screen Recording is not granted to ${identity}.`);
        }
        const startedAfter = Date.now();
        const pid = spawnToolDetached([
            "meetings",
            "record",
            "run",
            record.id,
            ...(withoutScreen ? ["--without-screen", grant.message ?? "Screen Recording is unavailable"] : []),
            ...(display !== undefined ? ["--display", String(display)] : []),
            ...(audio.length > 0 ? ["--audio", audio.join(",")] : []),
            ...(opts.fromWatcher && !resumesPersons ? ["--from-watcher"] : []),
        ]);
        log.info({ meeting: record.id, pid, identity }, "recorder started");
        await recorderReports({
            pid,
            timeoutMs: START_WAIT_MS,
            reported: () => {
                if (recorderAcknowledged({ current: readRecorderState(store), meetingId: record.id, startedAfter })) {
                    return true;
                }

                const saved = store.read(record.id)?.recording;
                if (
                    saved?.stoppedAt &&
                    Date.parse(saved.stoppedAt) >= startedAfter &&
                    (saved.stopReason === "error" || saved.stopReason === "failed")
                ) {
                    throw new Error(saved.warning ?? "The recorder stopped during startup.");
                }

                return false;
            },
        });
        const active = readRecorderState(store).state;
        if (withoutScreen) {
            partial = active?.warning ?? grant.message ?? "Screen frames omitted.";
        } else if (grant.microphone === false && capture.backend === "native" && fallbackSources.includes("mic")) {
            partial = "Microphone access is not granted. Its track is unavailable.";
        }
    } catch (err) {
        await report(errorText(err), false);
        throw err;
    }
    if (partial) {
        await report(partial, true);
    }
    let watcherOff = false;
    try {
        if (await shouldStartWatcherForRecording()) {
            await ensureWatcher();
        } else {
            watcherOff = true;
        }
    } catch (err) {
        log.warn({ err, meeting: record.id }, "recording started, but its recovery watcher did not start");
    }
    return { meeting: record.id, project: record.project, identity, withoutScreen, partial, watcherOff };
}
