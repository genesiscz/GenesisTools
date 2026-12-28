import { join } from "node:path";
import { readLivePermissions } from "@app/control/lib/permissions";
import { abortableSleep } from "@genesiscz/utils/async";
import { execTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { type NotificationAction, sendNotification } from "@genesiscz/utils/macos/notifications";
import { type MeetingsConfig, MeetingsConfigStore, preservesSourceAudio } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore, RecordingBlock } from "@genesiscz/utils/meetings/record";
import { type LiveRecording, MEETING_SOURCE_IDS, type MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import { releaseLock, tryAcquireLock } from "@genesiscz/utils/storage/file-lock";
import { localTime } from "@genesiscz/utils/transcribe/render";
import { assignSweep, hasOpenAssignSteps } from "./assign";
import { requestAfterRecording } from "./engine-jobs/request";
import { startDueFrameCompression } from "./frame-compress";
import { linkSource } from "./link";
import { relaunchAppsOfDeadRecorder } from "./never-capture";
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
    meetingsOf,
    PAUSE_REMINDER_SEC,
    RETRY_AFTER_MS,
    readAuto,
    readPendingRefreshes,
    WATCH_INTERVAL_MS,
    writeAuto,
    writePendingRefreshes,
} from "./watch-auto";
import {
    freshMeetings,
    lookAtSources,
    type SourceLooks,
    settledLooks,
    stillRuns,
    type WatchedSource,
    withOtherSources,
} from "./watch-looks";

const { log } = logger.scoped("meetings-watch");

/** How long after the source ended a meeting the watcher keeps refreshing the record from it (title, end, people). */
export const REFRESH_FOR_MS = 10 * 60_000;
const TOOL_TIMEOUT_MS = 120_000;

export { RETRY_AFTER_MS, WATCH_INTERVAL_MS };

/** The first source the watcher asks: the first one in the registry with autoRecord on, else the first one. */
export function watchedSourceId(config: MeetingsConfig): MeetingSourceId {
    return MEETING_SOURCE_IDS.find((id) => config.sources[id].autoRecord.enabled) ?? MEETING_SOURCE_IDS[0];
}

/** A notification the watcher posts. A click must do something: the body opens `open`, a button runs its command. */
export interface WatchNote {
    title: string;
    message: string;
    subtitle?: string;
    open?: string;
    actions?: NotificationAction[];
}

/** What the watcher reads and does, so a test can replace each part. */
export interface WatchDeps {
    /** Archives local completed media and keeps discovery alive independently of capture. */
    archiveAudio: () => Promise<boolean>;
    /** The sources with autoRecord on, in the order of the registry. None: the autostart is off. */
    sources: () => Promise<WatchedSource[]>;
    liveRecording: (id: MeetingSourceId) => Promise<LiveRecording | null>;
    recorder: () => ReturnType<typeof readRecorderState>;
    /** The `recording` block of a meeting record. */
    recording: (meetingId: string) => RecordingBlock | undefined;
    /** Links a provider's meeting to the recording that another source started. */
    link: (meetingId: string, sourceRef: string) => Promise<unknown>;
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
    let config: Promise<MeetingsConfig> | undefined;
    // One config read per look: every part of this look follows the same sources.
    const current = () => (config ??= new MeetingsConfigStore().read());

    return {
        sources: async () => {
            const { sources } = await current();
            return Promise.all(
                MEETING_SOURCE_IDS.filter((id) => sources[id].autoRecord.enabled).map(async (id) => ({
                    id,
                    label: (await meetingSource(id, store)).label,
                    settings: sources[id].autoRecord,
                }))
            );
        },
        archiveAudio: () => archiveAvailableSourceAudio(store),
        liveRecording: async (id) => (await meetingSource(id, store)).liveRecording(),
        recorder: () => readRecorderState(store),
        recording: (meetingId) => store.read(meetingId)?.recording,
        link: (meetingId, sourceRef) =>
            linkSource({
                store,
                config: new MeetingsConfigStore(),
                sourceRef,
                meetingRef: meetingId,
                command: "watch link",
                createdBy: "autostart",
                quiet: true,
            }),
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
            await relaunchAppsOfDeadRecorder({ store, config: await current() }).catch((error: unknown) =>
                log.warn({ error, meetingId }, "the apps that the dead recorder quit could not be started again")
            );
            await requestAfterRecording(store, meetingId);
        },
        inbox: startFailureDelivery.inbox,
        grants: readLivePermissions,
        grantCard: showRecordingGrantCard,
        logStart: (fields) => log.info(fields, "live grants at recording start"),
        wantsMicrophone: async () => {
            const { capture } = (await current()).global;
            return capture.backend === "native" && capture.recorders.native.audio.sources.includes("mic");
        },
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

/** What a start records: a meeting that exists, a provider's meeting, or a new one that the calendar names. */
type StartTarget = { meeting: string } | { source: string } | { call: string };

async function startFromWatch(options: {
    store: MeetingStore;
    deps: WatchDeps;
    target: StartTarget;
    title: string;
    now: number;
}) {
    const { store, deps, target, title, now } = options;
    const [ref, args] =
        "meeting" in target
            ? [target.meeting, ["--meeting", target.meeting]]
            : "source" in target
              ? [target.source, ["--source", target.source]]
              : [target.call, []];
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
        .run(["meetings", "record", "start", ...args, "--yes", "--from-watcher"])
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
        const record = "meeting" in target ? store.read(ref) : undefined;
        const source = record && sourceRefOf(record);
        const key = source ? `${source.sourceId}:${source.sourceMeetingId}` : ref;
        await deliverStartFailures(
            store,
            {
                key,
                meeting: record?.title || title,
                problem,
                partial: result.success,
                ...("call" in target ? { startArgs: [] } : {}),
            },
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
    /** Whether the meeting of the auto recording still runs. */
    meetingRuns: boolean;
    now: number;
}): Promise<WatchResult | undefined> {
    const { store, deps, meetingRuns, now } = options;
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
    const endedMeeting = ownAuto && !meetingRuns;

    if (endedMeeting || now - lastActivity > RESUME_WITHIN_MS) {
        await deps.endInterrupted(state.meetingId, new Date(lastActivity).toISOString());
        log.info({ meeting: state.meetingId, endedMeeting }, "a dead recorder's recording ended as interrupted");
        return undefined;
    }

    if (now - (resumeTries.get(state.meetingId) ?? 0) < RESUME_GAP_MS) {
        return "idle";
    }

    resumeTries.set(state.meetingId, now);
    const target = { meeting: state.meetingId };
    const result = await startFromWatch({ store, deps, target, title: state.meetingId, now });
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

    const target = { meeting: auto.meetingId };
    const result = await startFromWatch({ store, deps, target, title: auto.meetingId, now });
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
    auto: AutoRecording;
    now: number;
}): Promise<boolean> {
    const { store, deps, auto, now } = options;

    if (!auto.refreshUntil || !auto.meetingId) {
        return true;
    }

    const record = await deps
        .refresh(auto.meetingId, `${meetingsOf(auto)[0].sourceId}:${auto.sourceMeetingId}`)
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

/**
 * The meeting of an auto recording ended. The provider it is linked to gives its final facts for a while. A source whose
 * files are in the meeting folder has none to give, and its next call can have the same id, so nothing is kept of it.
 */
async function endAuto(options: {
    store: MeetingStore;
    deps: WatchDeps;
    auto: AutoRecording;
    now: number;
}): Promise<void> {
    const { store, deps, now } = options;
    const { also: _also, unseenSince: _unseenSince, ...auto } = options.auto;
    const provider = meetingsOf(options.auto).find((one) => !inRecordFolder(one.sourceId) && one.linked !== false);

    if (!provider || !auto.meetingId) {
        clearAuto(store);
        return;
    }

    const pending = {
        ...auto,
        sourceId: provider.sourceId,
        sourceMeetingId: provider.sourceMeetingId,
        refreshUntil: new Date(now + REFRESH_FOR_MS).toISOString(),
    };
    writeAuto(store, pending);
    await refreshEnded({ store, deps, auto: pending, now });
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

/** Says once per pause that the meeting goes on while the screen is not recorded. */
async function remindOfPause(options: {
    store: MeetingStore;
    deps: WatchDeps;
    sources: readonly WatchedSource[];
    auto: AutoRecording;
    looks: SourceLooks;
    paused: boolean;
    now: number;
}): Promise<void> {
    const { store, deps, sources, auto, looks, paused, now } = options;
    const [{ sourceId, sourceMeetingId }] = meetingsOf(auto);
    const source = sources.find((one) => one.id === sourceId);

    if (!auto.meetingId || !paused || !source?.settings.notify) {
        return;
    }

    const after = source.settings.pauseReminderSec ?? PAUSE_REMINDER_SEC;
    const pause = screenPauses(deps.recording(auto.meetingId), now).at(-1);

    if (after <= 0 || !pause?.active || pause.seconds < after || auto.pauseNotifiedFor === pause.from) {
        return;
    }

    // The recording can go on for another source after this one stopped.
    const look = looks.get(sourceId);
    const stillHas = look !== "unread" && look?.sourceMeetingId === sourceMeetingId;
    const goesOn =
        stillHas && !inRecordFolder(source.id) ? `${source.label} is still recording.` : "The call still runs.";
    const posted = await deps.notify({
        title: "The recording is still paused",
        message: `${pause.summary} ${goesOn} No sound and no screenshots are recorded.`,
        open: store.folder(auto.meetingId),
    });

    if (posted) {
        writeAuto(store, { ...auto, pauseNotifiedFor: pause.from });
    }
}

/** Whether a meeting holds one of the calls of an auto state; a call of our own recording is a meeting made for it. */
function recordsCall(record: MeetingRecord | undefined, auto: AutoRecording): boolean {
    return (
        record !== undefined &&
        meetingsOf(auto).some(({ sourceId, sourceMeetingId }) =>
            inRecordFolder(sourceId)
                ? record.createdBy === "record" && record.start >= auto.startedAt && !sourceRefOf(record)
                : record.sources[sourceId]?.meetingId === sourceMeetingId
        )
    );
}

/**
 * A recorder that the watcher started can report after its start was given up as failed. It is still the watcher's own:
 * without this nothing ended it with its call, and every later call found the recorder busy.
 */
async function adoptLateRecorder(options: {
    store: MeetingStore;
    deps: WatchDeps;
    sources: readonly WatchedSource[];
    auto: AutoRecording;
    recorder: ReturnType<WatchDeps["recorder"]>;
}): Promise<AutoRecording> {
    const { store, deps, sources, auto, recorder } = options;
    const { state } = recorder;
    const known = auto.meetingId !== undefined && auto.recorderStartedAt === state?.startedAt;

    if (state?.startedBy !== "watcher" || known || auto.refreshUntil) {
        return auto;
    }

    if (auto.meetingId !== undefined && auto.meetingId !== state.meetingId) {
        return auto;
    }

    // With no meeting saved for the failed start, only a recorder of that call is its own: a recording that resumed
    // for another meeting is not, and would be stopped when this call ends.
    if (auto.meetingId === undefined && !recordsCall(store.read(state.meetingId), auto)) {
        return auto;
    }

    const own = { ...auto, meetingId: state.meetingId, recorderStartedAt: state.startedAt };
    writeAuto(store, own);
    log.warn({ meeting: state.meetingId, startedAt: state.startedAt }, "took over a recorder that reported late");
    const [{ sourceId }] = meetingsOf(auto);

    if (sources.find((one) => one.id === sourceId)?.settings.notify) {
        await deps.notify({
            title: "The recording runs after all",
            message: "Its start took longer than expected. It ends with the call.",
            open: store.folder(state.meetingId),
        });
    }

    return own;
}

/**
 * One look: a followed source sees a meeting and nothing else is recording, so start (and post a notification); the
 * meeting of the recording the watcher started has ended for every source that saw it, so stop it. Silence never stops it: a listener who stays quiet is still in the
 * meeting. A recording a person started is never stopped here.
 */

export async function watchOnce(
    store: MeetingStore,
    options: { deps?: Partial<WatchDeps>; now?: number; archiveBudgetMs?: number } = {}
): Promise<WatchResult> {
    const deps: WatchDeps = { ...defaultDeps(store), ...options.deps };
    const now = options.now ?? Date.now();
    const sources = await deps.sources();
    const enabled = sources.length > 0;
    await checkRecordingGrants(store, {
        enabled,
        cardEnabled: sources.some(({ settings }) => settings.permissionCard),
        needsMic: enabled && (await deps.wantsMicrophone()),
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

    if (!enabled) {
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

        const resumed = await resumeInterrupted({ store, deps, meetingRuns: false, now });
        return resumed ?? (audioPending ? "idle" : "disabled");
    }

    const pendingRefreshes = readPendingRefreshes(store);
    const remaining: AutoRecording[] = [];

    for (const pending of pendingRefreshes) {
        const done = await refreshEnded({ store, deps, auto: pending, now });

        if (!done) {
            remaining.push(pending);
        }
    }

    if (remaining.length !== pendingRefreshes.length) {
        writePendingRefreshes(store, remaining);
    }

    const looked = await lookAtSources(sources, deps.liveRecording);
    const recorder = deps.recorder();
    let auto = readAuto(store);
    const { looks, unseenSince } = settledLooks(looked, auto, now);

    if (auto && auto.unseenSince !== unseenSince) {
        auto = { ...auto, unseenSince };
        writeAuto(store, auto);
    }

    const fresh = freshMeetings(sources, looks, now);
    const meetingRuns = auto !== undefined && stillRuns(auto, looks, fresh);
    log.debug({ looks: Object.fromEntries(looks), running: recorder.running, auto, meetingRuns }, "watch tick");

    /** Saves what the other sources see of the same meeting. */
    const noteSources = async (own: AutoRecording): Promise<AutoRecording> => {
        const noted = await withOtherSources({ auto: own, fresh, link: deps.link });

        if (noted !== own) {
            writeAuto(store, noted);
        }

        return noted;
    };

    if (!recorder.running) {
        const resumed = await resumeInterrupted({ store, deps, meetingRuns, now });

        if (resumed) {
            return resumed;
        }
    }

    if (!recorder.running && auto?.refreshUntil) {
        await refreshEnded({ store, deps, auto, now });
        auto = readAuto(store);
    }

    if (recorder.running && auto) {
        auto = await adoptLateRecorder({ store, deps, sources, auto, recorder });
    }

    if (recorder.running) {
        if (
            !auto?.meetingId ||
            auto.recorderStartedAt === undefined ||
            recorder.state?.meetingId !== auto.meetingId ||
            recorder.state?.startedAt !== auto.recorderStartedAt
        ) {
            return "busy";
        }

        if (meetingRuns) {
            auto = await noteSources(auto);
            const paused = recorder.state.paused === true;
            await remindOfPause({ store, deps, sources, auto, looks, paused, now });
            return "recording";
        }

        const result = await deps.run([
            "meetings",
            "record",
            "stop",
            "--meeting",
            auto.meetingId,
            "--started-at",
            auto.recorderStartedAt,
        ]);
        log.info({ meeting: auto.meetingId, exitCode: result.exitCode }, "auto recording stopped: its meeting ended");

        // Not stopped yet: the next look tries again, and still knows the recording is its own.
        if (!result.success || deps.recorder().running) {
            return "failed";
        }

        await endAuto({ store, deps, auto, now });
        return "stopped";
    }

    const same = (one: (typeof fresh)[number]) =>
        auto !== undefined &&
        meetingsOf(auto).some(
            (seen) => seen.sourceId === one.source.id && seen.sourceMeetingId === one.live.sourceMeetingId
        );

    if (auto && !auto.refreshUntil) {
        if (meetingRuns) {
            // The recording ended before its meeting did, or never started.
            const seenNow = fresh.some(same);
            auto = await noteSources(auto);
            return seenNow && auto.meetingId
                ? await retryFailed({ store, deps, auto: { ...auto, meetingId: auto.meetingId }, now })
                : "idle";
        }

        await endAuto({ store, deps, auto, now });
        auto = readAuto(store);
    }

    const next = fresh[0];

    if (!next) {
        return "idle";
    }

    if (auto?.meetingId && same(next)) {
        return await retryFailed({ store, deps, auto: { ...auto, meetingId: auto.meetingId }, now });
    }

    const { live, source } = next;
    const { settings } = source;
    const since = localTime(live.startedAt).slice(11);
    const ownCall = inRecordFolder(source.id);
    const sourceRef = `${source.id}:${live.sourceMeetingId}`;
    let title = live.title.trim() || (ownCall ? `Call since ${since}` : `${source.label} meeting since ${since}`);
    const result = await startFromWatch({
        store,
        deps,
        // The files of such a source are the recording itself, so there is nothing to link. Its next call can have the
        // same id, so an alert of this start is named by its time too.
        target: ownCall ? { call: `${sourceRef}@${live.startedAt}` } : { source: sourceRef },
        title,
        now,
    });
    log.info({ live, exitCode: result.exitCode, stderr: result.stderr.slice(-400) }, "auto recording start");
    const seen = { sourceId: source.id, sourceMeetingId: live.sourceMeetingId, startedAt: new Date(now).toISOString() };

    if (!result.success) {
        // Remember the meeting, so a missing grant does not retry and notify every 15 s.
        writeAuto(store, seen);
        await noteSources(seen);
        return "failed";
    }

    const startedRecorder = deps.recorder().state;
    const meetingId = startedRecorder?.meetingId;
    const started = {
        ...seen,
        ...(meetingId ? { meetingId } : {}),
        ...(startedRecorder ? { recorderStartedAt: startedRecorder.startedAt } : {}),
    };
    writeAuto(store, started);
    await noteSources(started);

    if (ownCall && meetingId) {
        title = store.read(meetingId)?.title || title;
    }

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
