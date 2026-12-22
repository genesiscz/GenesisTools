import { join } from "node:path";
import { readLivePermissions } from "@app/control/lib/permissions";
import { abortableSleep } from "@genesiscz/utils/async";
import { execTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { type NotificationAction, sendNotification } from "@genesiscz/utils/macos/notifications";
import {
    type MeetingsConfig,
    MeetingsConfigStore,
    preservesSourceAudio,
    type SourceSettings,
} from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore, RecordingBlock } from "@genesiscz/utils/meetings/record";
import { type LiveRecording, MEETING_SOURCE_IDS, type MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import { releaseLock, tryAcquireLock } from "@genesiscz/utils/storage/file-lock";
import { localTime } from "@genesiscz/utils/transcribe/render";
import { assignSweep, hasOpenAssignSteps } from "./assign";
import { requestAfterRecording } from "./engine-jobs/request";
import { startDueFrameCompression } from "./frame-compress";
import { linkSource } from "./link";
import { ensureOcrWorkers } from "./ocr-worker";
import { interruptedRecording } from "./recorder-adapters";
import { lastRecordingActivity, readRecorderState } from "./recorder-shared";
import { screenPauses } from "./recording-pauses";
import { checkRecordingGrants, showRecordingGrantCard } from "./recording-preflight";
import { pruneCapturesDaily } from "./retention";
import { preservedSourceAudio } from "./source-audio";
import { discoverSourceAudio } from "./source-audio-discovery";
import { inRecordFolder, liveSourceMeetingId, localSourceAudio, meetingSource, sourceRefOf } from "./sources";
import { deliverStartFailures, hasPendingStartAlerts, startFailureDelivery } from "./start-failures";
import {
    type AutoRecording,
    clearAuto,
    RETRY_AFTER_MS,
    readAuto,
    readPendingRefreshes,
    writeAuto,
    writePendingRefreshes,
} from "./watch-auto";

const { log } = logger.scoped("meetings-watch");

/** How often the watcher looks at the source's live recording. One database query and one file stat. */
export const WATCH_INTERVAL_MS = 15_000;
/** How long after the source ended a meeting the watcher keeps refreshing the record from it (title, end, people). */
export const REFRESH_FOR_MS = 10 * 60_000;
const TOOL_TIMEOUT_MS = 120_000;

export { RETRY_AFTER_MS };

type AutoRecordSettings = SourceSettings["autoRecord"];

/** The source the watcher follows: the first one in the registry with autoRecord on, else the first one. */
export function watchedSourceId(config: MeetingsConfig): MeetingSourceId {
    return MEETING_SOURCE_IDS.find((id) => config.sources[id].autoRecord.enabled) ?? MEETING_SOURCE_IDS[0];
}

/** What the watcher reads and does, so a test can replace each part. */
/** A notification the watcher posts. A click must do something: the body opens `open`, a button runs its command. */
export interface WatchNote {
    title: string;
    message: string;
    subtitle?: string;
    open?: string;
    actions?: NotificationAction[];
}

export interface WatchDeps {
    /** Archives local completed media and keeps discovery alive independently of capture. */
    archiveAudio: () => Promise<boolean>;
    /** The source the watcher follows (`watchedSourceId`), with the label its notifications use. */
    source: () => Promise<{ id: MeetingSourceId; label: string }>;
    /** That source's `sources.<id>.autoRecord`. */
    settings: () => Promise<AutoRecordSettings>;
    liveRecording: () => Promise<LiveRecording | null>;
    recorder: () => ReturnType<typeof readRecorderState>;
    /** The `recording` block of a meeting record. */
    recording: (meetingId: string) => RecordingBlock | undefined;
    /** Links the source's meeting again, so its final title, end and people reach the record. */
    refresh: (meetingId: string, sourceRef: string) => Promise<MeetingRecord>;
    run: (args: string[]) => Promise<{ success: boolean; exitCode: number | null; stderr: string }>;
    /** Last frame or recorder state write; capture pieces update the state even on a static screen. */
    lastActivityAt: (meetingId: string) => number | undefined;
    /** Ends a recording whose recorder died and that is not started again: status stopped, its span `interrupted`. */
    endInterrupted: (meetingId: string, at: string) => Promise<void>;
    notify: (note: WatchNote) => Promise<boolean>;
    grantCard: (reason?: string) => Promise<void>;
    inbox: typeof startFailureDelivery.inbox;
    grants: typeof readLivePermissions;
    logStart: (fields: {
        meeting: string;
        viaGenesisApp: boolean | null;
        responsibleName: string | null;
        screenRecording: boolean | null;
        microphone: boolean | null;
        error?: string;
    }) => void;
    wantsMicrophone: () => Promise<boolean>;
}

function defaultDeps(store: MeetingStore): WatchDeps {
    let watched: Promise<{ id: MeetingSourceId; settings: AutoRecordSettings; wantsMicrophone: boolean }> | undefined;
    // One config read per look: every part of this look follows the same source.
    const current = () =>
        (watched ??= new MeetingsConfigStore().read().then((config) => {
            const id = watchedSourceId(config);
            const capture = config.global.capture;
            return {
                id,
                settings: config.sources[id].autoRecord,
                wantsMicrophone: capture.backend === "native" && capture.recorders.native.audio.sources.includes("mic"),
            };
        }));

    return {
        source: async () => {
            const { id } = await current();
            return { id, label: (await meetingSource(id)).label };
        },
        archiveAudio: () => archiveAvailableSourceAudio(store),
        settings: async () => (await current()).settings,
        liveRecording: async () => (await meetingSource((await current()).id)).liveRecording(),
        recorder: () => readRecorderState(store),
        recording: (meetingId) => store.read(meetingId)?.recording,
        refresh: async (meetingId, sourceRef) => {
            const result = await linkSource({
                store,
                config: new MeetingsConfigStore(),
                sourceRef,
                meetingRef: meetingId,
                command: "watch refresh",
                createdBy: "autostart",
                quiet: true,
                refresh: true,
            });
            if (result.audio === "missing") {
                // Keep the bounded end-refresh pending when the provider publishes its audio after the transcript.
                throw new Error("Source audio is not available yet; the watcher will retry preservation.");
            }
            return result.record;
        },
        run: (args) => execTool(args, { timeout: TOOL_TIMEOUT_MS }),
        lastActivityAt: (meetingId) => lastRecordingActivity(store, meetingId),
        endInterrupted: async (meetingId, at) => {
            await store.update(meetingId, { command: "watch", change: "recorder died; recording ended" }, (current) => {
                if (current.recording) {
                    current.recording = interruptedRecording(current.recording, at);
                }
            });
            await requestAfterRecording(store, meetingId);
        },
        inbox: startFailureDelivery.inbox,
        grants: readLivePermissions,
        grantCard: showRecordingGrantCard,
        logStart: (fields) => log.info(fields, "live grants at recording start"),
        wantsMicrophone: async () => (await current()).wantsMicrophone,
        notify: async (note) => {
            try {
                return (await sendNotification({ ...note, group: "meetings" })).confirmed;
            } catch (err) {
                log.warn({ err }, "notification failed");
                return false;
            }
        },
    };
}

function delivery(deps: WatchDeps) {
    return {
        inbox: deps.inbox,
        banner: async (title: string, subtitle: string, message: string) =>
            (await deps.notify({ title, subtitle, message })) === true,
    };
}

async function startFromWatch(
    store: MeetingStore,
    deps: WatchDeps,
    mode: "--meeting" | "--source",
    ref: string,
    title: string,
    now: number
) {
    const { live, error } = deps.grants();
    deps.logStart({
        meeting: ref,
        viaGenesisApp: live?.viaGenesisApp ?? null,
        responsibleName: live?.responsibleName ?? null,
        screenRecording: live?.screenRecording ?? null,
        microphone: live?.microphone ?? null,
        error,
    });
    const result = await deps
        .run(["meetings", "record", "start", mode, ref, "--yes", "--from-watcher"])
        .catch((err: unknown) => ({
            success: false,
            exitCode: null,
            stderr: err instanceof Error ? err.message : String(err),
        }));
    const state = result.success ? deps.recorder().state : undefined;
    const micMissing = live?.microphone === false && (await deps.wantsMicrophone());
    const problem = result.success
        ? state?.withoutScreen
            ? (state.warning ?? state.withoutScreen)
            : micMissing
              ? "Microphone access is not granted."
              : undefined
        : result.stderr.trim().split("\n").filter(Boolean).at(-1) ||
          `Recording start exited ${result.exitCode ?? "without a status"}.`;
    if (problem) {
        const record = mode === "--meeting" ? store.read(ref) : undefined;
        const source = record && sourceRefOf(record);
        const key = source ? `${source.sourceId}:${source.sourceMeetingId}` : ref;
        await deliverStartFailures(
            store,
            { key, meeting: record?.title || title, problem, partial: result.success },
            delivery(deps),
            now
        ).catch((err: unknown) =>
            log.error({ err, meeting: ref, problem }, "could not persist the recording start alert")
        );
    }
    return { ...result, partial: result.success && !!problem };
}

/** A running recorder needs monitoring; an unclosed orphan needs one recovery or expiry look. */
export function hasRecordingToWatch(store: MeetingStore): boolean {
    const { running, state } = readRecorderState(store);
    if (running) {
        return true;
    }

    const recording = state ? store.read(state.meetingId)?.recording : undefined;
    return recording?.status === "recording" && recording.stopReason === undefined;
}

export type WatchResult = "disabled" | "idle" | "started" | "stopped" | "recording" | "busy" | "failed";

function isFresh(live: LiveRecording, withinSec: number, now: number): boolean {
    return now - Date.parse(live.liveChangedAt) <= withinSec * 1000;
}

/** Resume only a recently active recorder; a reboot hours later must not restart an old recording. */
export const RESUME_WITHIN_MS = 10 * 60_000;
/** The least time between two starts of one interrupted recording, so a start that dies at once does not loop. */
export const RESUME_GAP_MS = 60_000;
const resumeTries = new Map<string, number>();

/**
 * A recorder that died without a stop (a reinstall, a crash, a kill) left its state file, and its record still says
 * recording. While its last activity is recent, the same meeting's recording starts again (the start closes the dead span
 * as `interrupted`); an older one, or one whose autostarted meeting already ended, is ended as `interrupted`.
 * Manual recordings resume too: nothing but the death of the process stopped them.
 */
async function resumeInterrupted(options: {
    store: MeetingStore;
    deps: WatchDeps;
    live: LiveRecording | null;
    autoRecordEnabled: boolean;
    now: number;
}): Promise<WatchResult | undefined> {
    const { store, deps, live, autoRecordEnabled, now } = options;
    const { running, state } = deps.recorder();

    if (running || !state) {
        return undefined;
    }

    const recording = deps.recording(state.meetingId);

    if (recording?.status !== "recording" || recording.stopReason !== undefined) {
        return undefined;
    }

    const auto = readAuto(store);
    const ownAuto = auto?.meetingId === state.meetingId && auto.recorderStartedAt === state.startedAt;
    const lastActivity = deps.lastActivityAt(state.meetingId) ?? Date.parse(state.startedAt);
    const endedMeeting = ownAuto && (!autoRecordEnabled || live?.sourceMeetingId !== auto.sourceMeetingId);

    if (endedMeeting || now - lastActivity > RESUME_WITHIN_MS) {
        await deps.endInterrupted(state.meetingId, new Date(lastActivity).toISOString());
        log.info({ meeting: state.meetingId, endedMeeting }, "a dead recorder's recording ended as interrupted");
        return undefined;
    }

    if (now - (resumeTries.get(state.meetingId) ?? 0) < RESUME_GAP_MS) {
        return "idle";
    }

    resumeTries.set(state.meetingId, now);
    const result = await startFromWatch(store, deps, "--meeting", state.meetingId, live?.title || state.meetingId, now);
    log.info({ meeting: state.meetingId, exitCode: result.exitCode }, "interrupted recording started again");
    const restarted = result.success ? deps.recorder().state : undefined;

    if (ownAuto && restarted?.meetingId === state.meetingId) {
        writeAuto(store, { ...auto, recorderStartedAt: restarted.startedAt });
    }

    return result.success ? "started" : "failed";
}

/**
 * The meeting still runs, but its recorder ended: a stop the user asked for stays stopped, a failed capture starts
 * again every RETRY_AFTER_MS. The recorder itself posts the notice, once per failure episode.
 */
async function retryFailed(options: {
    store: MeetingStore;
    deps: WatchDeps;
    auto: AutoRecording & { meetingId: string };
    now: number;
}): Promise<WatchResult> {
    const { store, deps, auto, now } = options;
    const recording = deps.recording(auto.meetingId);

    if (recording?.stopReason !== "failed" && recording?.stopReason !== "error") {
        return "idle";
    }

    const stoppedAt = recording.stoppedAt ? Date.parse(recording.stoppedAt) : 0;
    const lastTry = Math.max(stoppedAt, auto.retriedAt ? Date.parse(auto.retriedAt) : 0);

    if (now - lastTry < RETRY_AFTER_MS) {
        return "idle";
    }

    const result = await startFromWatch(store, deps, "--meeting", auto.meetingId, auto.meetingId, now);
    log.info({ meeting: auto.meetingId, exitCode: result.exitCode }, "failed recording started again");
    const restarted = result.success ? deps.recorder().state : undefined;
    writeAuto(store, {
        ...auto,
        retriedAt: new Date(now).toISOString(),
        ...(restarted?.meetingId === auto.meetingId ? { recorderStartedAt: restarted.startedAt } : {}),
    });
    return result.success ? "started" : "failed";
}

/**
 * The source ended the meeting the watcher recorded: link it again so its final title, end and people reach the
 * record. The source may name the meeting a little later, so this repeats on each look until the record has an end,
 * or for REFRESH_FOR_MS.
 */
async function refreshEnded(options: {
    store: MeetingStore;
    deps: WatchDeps;
    sourceId: MeetingSourceId;
    auto: AutoRecording;
    now: number;
}): Promise<boolean> {
    const { store, deps, auto, now } = options;

    if (!auto.refreshUntil || !auto.meetingId) {
        return true;
    }

    const record = await deps
        .refresh(auto.meetingId, `${options.sourceId}:${auto.sourceMeetingId}`)
        .catch((err: unknown) => {
            log.warn({ err, meeting: auto.meetingId }, "refresh from the source failed");
            return undefined;
        });
    log.info({ meeting: auto.meetingId, title: record?.title, end: record?.end }, "meeting refreshed from its source");

    if (record?.end || now >= Date.parse(auto.refreshUntil)) {
        const active = readAuto(store);

        // A pending refresh that finished leaves the active recording alone.
        if (active?.sourceMeetingId === auto.sourceMeetingId && active.meetingId === auto.meetingId) {
            clearAuto(store);
        }

        return true;
    }

    return false;
}

/** Missing linked source media needs the watcher even when automatic screen capture is off. No provider I/O. */
export function hasSourceAudioToWatch(store: MeetingStore): boolean {
    return store.list().some((record) => {
        const owner = sourceRefOf(record);
        return owner !== undefined && !inRecordFolder(owner.sourceId) && !preservedSourceAudio(record);
    });
}

/** Discover only local files. Missing historical files never trigger evidence parsing or warning spam. */
export async function archiveAvailableSourceAudio(store: MeetingStore): Promise<boolean> {
    const config = await new MeetingsConfigStore().read();
    const enabled = MEETING_SOURCE_IDS.filter((id) => preservesSourceAudio(config, id));
    for (const id of enabled) {
        try {
            const source = await localSourceAudio(id);
            await discoverSourceAudio({ store, source, live: liveSourceMeetingId });
        } catch (error) {
            log.debug({ error, source: id }, "local audio discovery unavailable; next tick retries");
        }
    }
    return enabled.length > 0;
}

/** How long one look waits for its source-audio pass before it goes on to the recorder; the pass itself runs on. */
const ARCHIVE_BUDGET_MS = 2_000;

/** The source-audio pass still running for a store: a look never starts a second one beside it. */
const archiving = new WeakMap<MeetingStore, Promise<boolean>>();

/** The archive can outlive its watcher, so it holds its own claim across watcher replacements. */
async function archiveWithClaim(store: MeetingStore, archive: () => Promise<boolean>): Promise<boolean> {
    const lock = join(store.root, "source-audio.archive.lock");

    if (!(await tryAcquireLock(lock))) {
        return true;
    }

    try {
        return await archive();
    } finally {
        await releaseLock(lock);
    }
}

/**
 * Runs one source-audio pass (or joins the one still running) and waits for it at most `budgetMs`. A first pass over
 * a provider's whole archive, or a slow volume, copies and hashes for minutes; the recorder's start, stop and
 * interrupted-recording recovery must not wait for it. A pass still running counts as pending audio.
 */
async function archiveWithinBudget(
    store: MeetingStore,
    archive: () => Promise<boolean>,
    budgetMs: number
): Promise<boolean> {
    let pass = archiving.get(store);

    if (!pass) {
        const started = archiveWithClaim(store, archive).finally(() => archiving.delete(store));
        started.catch((error: unknown) => log.warn({ error }, "source-audio pass failed; the next look retries"));
        archiving.set(store, started);
        pass = started;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = new Promise<"later">((resolve) => {
        timer = setTimeout(() => resolve("later"), budgetMs);
    });

    try {
        const outcome = await Promise.race([pass, later]);

        if (outcome === "later") {
            log.debug({ budgetMs }, "source-audio pass runs on past this look's budget");
            return true;
        }

        return outcome;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * One look: the watched source records and nothing else is recording, so start (and post a notification); the meeting of the
 * recording the watcher started has ended, so stop it. Silence never stops it: a listener who stays quiet is still in the
 * meeting. A recording a person started is never stopped here.
 */

export async function watchOnce(
    store: MeetingStore,
    options: { deps?: Partial<WatchDeps>; now?: number; archiveBudgetMs?: number } = {}
): Promise<WatchResult> {
    const deps: WatchDeps = { ...defaultDeps(store), ...options.deps };
    const now = options.now ?? Date.now();
    const settings = await deps.settings();
    await checkRecordingGrants(store, {
        enabled: settings.enabled,
        cardEnabled: settings.permissionCard,
        needsMic: settings.enabled && (await deps.wantsMicrophone()),
        now,
        read: deps.grants,
        show: deps.grantCard,
    }).catch((err: unknown) => log.warn({ err }, "recording preflight failed; the next look retries"));
    await deliverStartFailures(store, undefined, delivery(deps), now).catch((err: unknown) =>
        log.error({ err }, "could not retry recording start alerts")
    );
    const audioPending = await archiveWithinBudget(
        store,
        deps.archiveAudio,
        options.archiveBudgetMs ?? ARCHIVE_BUDGET_MS
    );

    if (!settings.enabled) {
        const recorder = deps.recorder();
        const auto = readAuto(store);

        // Turning autostart off ends the recording it started; a manual recording is left alone.
        if (
            recorder.running &&
            auto?.meetingId &&
            auto.recorderStartedAt !== undefined &&
            recorder.state?.meetingId === auto.meetingId &&
            recorder.state?.startedAt === auto.recorderStartedAt
        ) {
            const result = await deps.run([
                "meetings",
                "record",
                "stop",
                "--meeting",
                auto.meetingId,
                "--started-at",
                auto.recorderStartedAt,
            ]);

            if (!result.success || deps.recorder().running) {
                return "failed";
            }

            clearAuto(store);
        }

        const resumed = await resumeInterrupted({ store, deps, live: null, autoRecordEnabled: false, now });
        return resumed ?? (audioPending ? "idle" : "disabled");
    }

    const source = await deps.source();
    const pendingRefreshes = readPendingRefreshes(store);
    const remaining: AutoRecording[] = [];

    for (const pending of pendingRefreshes) {
        const done = await refreshEnded({ store, deps, sourceId: pending.sourceId ?? source.id, auto: pending, now });

        if (!done) {
            remaining.push(pending);
        }
    }

    if (remaining.length !== pendingRefreshes.length) {
        writePendingRefreshes(store, remaining);
    }

    const live = await deps.liveRecording();
    const recorder = deps.recorder();
    let auto = readAuto(store);
    log.debug({ live, running: recorder.running, auto }, "watch tick");

    if (!recorder.running) {
        const resumed = await resumeInterrupted({ store, deps, live, autoRecordEnabled: true, now });

        if (resumed) {
            return resumed;
        }
    }

    if (!recorder.running && auto?.refreshUntil) {
        await refreshEnded({ store, deps, sourceId: source.id, auto, now });
        auto = readAuto(store);
    }

    if (recorder.running) {
        if (
            !auto ||
            auto.recorderStartedAt === undefined ||
            recorder.state?.meetingId !== auto.meetingId ||
            recorder.state?.startedAt !== auto.recorderStartedAt
        ) {
            return "busy";
        }

        const ended = !live || live.sourceMeetingId !== auto.sourceMeetingId;

        if (!ended) {
            if (
                auto.meetingId &&
                recorder.state?.paused &&
                settings.notify &&
                (auto.sourceId ?? source.id) === source.id
            ) {
                const after = settings.pauseReminderSec ?? 120;
                const pause = screenPauses(deps.recording(auto.meetingId), now).at(-1);
                if (
                    after > 0 &&
                    pause?.active &&
                    pause.seconds >= after &&
                    auto.pauseNotifiedFor !== pause.from &&
                    (await deps.notify({
                        title: "Screen recording is still paused",
                        message: `${pause.summary} ${source.label} is still recording. No new screenshots are being captured.`,
                        open: store.folder(auto.meetingId),
                    }))
                ) {
                    writeAuto(store, { ...auto, pauseNotifiedFor: pause.from });
                }
            }
            return "recording";
        }

        const result = await deps.run([
            "meetings",
            "record",
            "stop",
            "--meeting",
            auto.meetingId!,
            "--started-at",
            auto.recorderStartedAt!,
        ]);
        log.info({ meeting: auto.meetingId, exitCode: result.exitCode }, "auto recording stopped: its meeting ended");

        // Not stopped yet: the next look tries again, and still knows the recording is its own.
        if (!result.success || deps.recorder().running) {
            return "failed";
        }

        // The meeting ended: its record is refreshed from the source for a while, so the ended meeting's text lands.
        if (auto.meetingId) {
            const pending = {
                ...auto,
                sourceId: source.id,
                refreshUntil: new Date(now + REFRESH_FOR_MS).toISOString(),
            };
            writeAuto(store, pending);
            await refreshEnded({ store, deps, sourceId: source.id, auto: pending, now });
        } else {
            clearAuto(store);
        }

        return "stopped";
    }

    if (auto?.meetingId && !auto.refreshUntil && live?.sourceMeetingId !== auto.sourceMeetingId) {
        const pending = { ...auto, sourceId: source.id, refreshUntil: new Date(now + REFRESH_FOR_MS).toISOString() };
        writeAuto(store, pending);
        await refreshEnded({ store, deps, sourceId: source.id, auto: pending, now });
    }

    if (!live || !isFresh(live, settings.liveWithinSec, now)) {
        return "idle";
    }

    if (auto?.sourceMeetingId === live.sourceMeetingId) {
        return auto.meetingId
            ? await retryFailed({ store, deps, auto: { ...auto, meetingId: auto.meetingId }, now })
            : "idle";
    }

    const title = live.title.trim() || `${source.label} meeting since ${localTime(live.startedAt).slice(11)}`;
    const result = await startFromWatch(store, deps, "--source", `${source.id}:${live.sourceMeetingId}`, title, now);
    log.info({ live, exitCode: result.exitCode, stderr: result.stderr.slice(-400) }, "auto recording start");

    if (!result.success) {
        // Remember the meeting, so a missing grant does not retry and notify every 15 s.
        writeAuto(store, { sourceMeetingId: live.sourceMeetingId, startedAt: new Date(now).toISOString() });
        return "failed";
    }

    const startedRecorder = deps.recorder().state;
    const meetingId = startedRecorder?.meetingId;
    writeAuto(store, {
        sourceMeetingId: live.sourceMeetingId,
        ...(meetingId ? { meetingId } : {}),
        ...(startedRecorder ? { recorderStartedAt: startedRecorder.startedAt } : {}),
        startedAt: new Date(now).toISOString(),
    });

    if (settings.notify && !result.partial) {
        await deps.notify({
            title: "Recording the screen",
            subtitle: title,
            message: `Click to open its folder. ${toolCommand("meetings", "record", "stop")} ends it.`,
            ...(meetingId ? { open: store.folder(meetingId) } : {}),
            actions:
                meetingId && startedRecorder
                    ? [
                          {
                              id: "stop",
                              title: "Stop recording",
                              execute: toolCommand(
                                  "meetings",
                                  "record",
                                  "stop",
                                  "--meeting",
                                  meetingId,
                                  "--started-at",
                                  startedRecorder.startedAt
                              ),
                              destructive: true,
                          },
                      ]
                    : [],
        });
    }

    return "started";
}

/**
 * Every look: a recent meeting with frames that have no OCR row and no live OCR worker gets one, so OCR resumes after
 * its worker died (a reinstall, a crash) or a recorder that never started it. Never fails a look.
 */
async function resumeOcr(store: MeetingStore): Promise<void> {
    try {
        const started = await ensureOcrWorkers(store);

        if (started.length > 0) {
            log.info({ meetings: started }, "OCR workers started for meetings with unread frames");
        }
    } catch (err) {
        log.warn({ err }, "the OCR worker check failed");
    }
}

/**
 * Every 10 minutes: a meeting whose recorder stopped and whose OCR is done gets its frames encoded as WebP by one
 * background pass (`capture.frameCompression`). Never fails a look.
 */
async function compressDueFrames(store: MeetingStore): Promise<void> {
    try {
        await startDueFrameCompression(store);
    } catch (err) {
        log.warn({ err }, "the frame pass check failed");
    }
}

/**
 * Once a day: the pictures and editor files of meetings past `capture.retentionDays` go to the trash; the screen text
 * stays. Never fails a look.
 */
async function pruneOldCaptures(store: MeetingStore): Promise<void> {
    try {
        const config = await new MeetingsConfigStore().read();
        const recorder = readRecorderState(store);
        const skip = recorder.running ? recorder.state?.meetingId : undefined;
        const audioDays = config.global.capture.audioRetentionDays;
        const result = pruneCapturesDaily(store, {
            days: config.global.capture.retentionDays,
            skip,
            ...(audioDays !== undefined ? { audioDays } : {}),
        });

        if (result && result.batch !== null) {
            log.info(
                { meetings: result.plans.length, batch: result.batch, days: config.global.capture.retentionDays },
                "pictures past capture.retentionDays moved to the trash"
            );
        }
    } catch (err) {
        log.warn({ err }, "capture retention pass failed");
    }
}

/**
 * The watcher loop: one look every 15 s until a signal, then the "ask each time" sweep (a question for each ended
 * meeting without a project, and the answers applied), and the capture retention pass once a day. With autoRecord
 * off it still runs while linked source audio is missing or a project question or a folder step waits.
 */
export async function watchLoop(store: MeetingStore, signal: AbortSignal): Promise<void> {
    log.info("meetings watcher started");

    while (!signal.aborted) {
        await pruneOldCaptures(store);
        await resumeOcr(store);
        await compressDueFrames(store);
        const result = await watchOnce(store).catch((err: unknown) => {
            log.warn({ err }, "watch tick failed");
            return "failed" as const;
        });
        // After the look, so a meeting the look just refreshed from its source is asked about at once.
        await assignSweep(store).catch((err: unknown) => log.warn({ err }, "assign sweep failed"));

        if (
            result === "disabled" &&
            !hasOpenAssignSteps(store) &&
            !hasRecordingToWatch(store) &&
            !hasPendingStartAlerts(store)
        ) {
            log.info("no automatic capture, active recording or project question needs the watcher; it ends");
            break;
        }

        await abortableSleep(WATCH_INTERVAL_MS, signal).catch((err: unknown) => {
            if (!signal.aborted) {
                throw err;
            }
        });
    }
}
