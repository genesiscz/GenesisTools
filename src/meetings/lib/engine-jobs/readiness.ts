import { logger } from "@genesiscz/utils/logger";
import { readPowerState } from "@genesiscz/utils/macos/power";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { MeetingsStateError } from "@genesiscz/utils/meetings/conflict";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { LiveRecording, MeetingSourceId, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { listLiveRecordings } from "@genesiscz/utils/screen-recorder/live";
import { wantsOwnWords } from "../own-recording/setting";
import { readRecorderState } from "../recorder-shared";
import { type LinkedSource, linkedSource, meetingSource, providerSourceIds } from "../sources";
import { AUTOMATIC_TRIGGERS, type EngineJob, type EngineWaitCode, quietMs } from "./job";
import { ownRunSetting, resolveEngineRun } from "./setting";
import { roundQuietMs, type VoiceRound } from "./voice-round";

const { log } = logger.scoped("meetings-engine-jobs");

/** A transcript that has lines but no end is taken as finished after this long. */
const SETTLED_AFTER_MS = 10 * 60_000;
/** A job whose transcript never comes ends after this long, so the list does not fill with jobs that cannot run. */
export const TRANSCRIPT_WITHIN_MS = 48 * 60 * 60_000;

/**
 * A source can take this long to give its meeting, and once our own words are the lines they stay (ADR 0114). So the job
 * writes a recording down only after this time, and only when no source has a meeting of the same time.
 */
export const OTHER_SOURCE_WITHIN_MS = 30 * 60_000;
/** How long before our recording a source's meeting may have started and still be the same call. */
const SAME_CALL_BEFORE_MS = 4 * 60 * 60_000;

/**
 * What a transcript check found: lines and an end, lines that may still grow, lines the source replaces when it is
 * done with them, or none.
 */
export type TranscriptState = "ended" | "growing" | "draft" | "none";

/** The readings a job waits for. Tests inject them; none of them writes. */
export interface EngineJobFacts {
    /** Any recording on this Mac: a meeting, a movie, a control session, or one the transcript source makes. */
    recording(): Promise<boolean>;
    onBattery(): Promise<boolean>;
    transcript(record: MeetingRecord): Promise<TranscriptState>;
    /** A source has a meeting of the same time that no record has yet: its lines can still come to this one. */
    unlinkedMeeting(record: MeetingRecord): Promise<boolean>;
}

type OpenSource = (id: MeetingSourceId) => Promise<TranscriptSource>;

/** Our own recordings are read from the recorder itself; a call that nobody records holds no job. */
async function sourceRecords(config: MeetingsConfig, open: OpenSource): Promise<boolean> {
    for (const id of providerSourceIds()) {
        let live: LiveRecording | null = null;

        try {
            live = await (await open(id)).liveRecording();
        } catch (error) {
            log.debug({ error, source: id }, "the source's live recording does not read; it counts as none");
        }

        const withinMs = config.sources[id].autoRecord.liveWithinSec * 1000;

        if (live && Date.now() - Date.parse(live.liveChangedAt) <= withinMs) {
            return true;
        }
    }

    return false;
}

export function engineJobFacts(options: {
    store: MeetingStore;
    config: () => Promise<MeetingsConfig>;
    /** Tests pass fakes, so no reading touches this Mac's own source. */
    linkedSource?: (record: MeetingRecord) => LinkedSource | undefined;
    sources?: OpenSource;
}): EngineJobFacts {
    const { store } = options;

    return {
        recording: async () =>
            listLiveRecordings().length > 0 ||
            readRecorderState(store).running ||
            (await sourceRecords(await options.config(), options.sources ?? meetingSource)),
        // An unreadable power source (a desktop, a virtual machine) never holds a job back.
        onBattery: async () => {
            const power = await readPowerState();
            return power !== null && power.source !== "ac";
        },
        transcript: async (record) => {
            try {
                const { source, sourceMeetingId } =
                    options.linkedSource?.(record) ?? (await linkedSource(record, store, { saveCopy: false }));
                const meeting = await source.load(sourceMeetingId);

                if (meeting.transcript.length === 0) {
                    return "none";
                }

                if (meeting.draft) {
                    return "draft";
                }

                return meeting.end || record.end ? "ended" : "growing";
            } catch (error) {
                if (!(error instanceof MeetingsStateError)) {
                    log.debug({ error, meeting: record.id }, "the transcript does not read yet");
                }

                return "none";
            }
        },
        unlinkedMeeting: async (record) => {
            const fromMs = Date.parse(record.start);
            const toMs = record.end ? Date.parse(record.end) : Date.now();
            const range = { from: new Date(fromMs - SAME_CALL_BEFORE_MS), to: new Date(toMs) };

            for (const id of providerSourceIds()) {
                try {
                    const meetings = await (await (options.sources ?? meetingSource)(id)).meetingsBetween(range);
                    const same = meetings?.filter(
                        ({ start, end, imported }) =>
                            !imported &&
                            Date.parse(start) < toMs &&
                            (end ? Date.parse(end) > fromMs : Date.parse(start) >= fromMs)
                    );
                    const linked = same?.length
                        ? new Set(store.list().map(({ sources }) => sources[id]?.meetingId))
                        : undefined;

                    if (same?.some(({ sourceMeetingId }) => !linked?.has(sourceMeetingId))) {
                        return true;
                    }
                } catch (error) {
                    log.debug({ error, source: id }, "a source's meetings do not read; it counts as having none");
                }
            }

            return false;
        },
    };
}

/** Whether the engine may look now at which meetings a round of changed voices reaches. */
export async function roundReady(input: {
    round: VoiceRound;
    config: MeetingsConfig;
    facts: EngineJobFacts;
    now: Date;
}): Promise<boolean> {
    const { round, config, facts, now } = input;

    if (roundQuietMs(round, now) > 0 || (await facts.recording())) {
        return false;
    }

    return resolveEngineRun({ record: {}, config }).onBattery.value === "run" || !(await facts.onBattery());
}

/** What a job may do now. */
export type EngineJobReadiness =
    | { kind: "ready" }
    | { kind: "wait"; code: EngineWaitCode }
    | { kind: "cancel"; text: string };

/**
 * The one rule for a job that has not started. The cheap checks come first, so a job behind a long recording never
 * reads its transcript. A run a person or an agent asked for also starts on battery, because someone waits for it, unless
 * they asked for power (`onPower`); it still waits for a recording.
 */
export async function jobReadiness(input: {
    job: EngineJob;
    store: MeetingStore;
    config: MeetingsConfig;
    facts: EngineJobFacts;
    now: Date;
    /** Somebody still answers or corrects voices, or the engine has not yet looked at what that changed. */
    voicesChanging?: boolean;
}): Promise<EngineJobReadiness> {
    const { job, store, config, facts, now } = input;
    const record = store.read(job.meeting);

    if (!record) {
        return { kind: "cancel", text: "The meeting no longer exists." };
    }

    const automatic = AUTOMATIC_TRIGGERS.has(job.trigger);
    const setting = resolveEngineRun({ record, config });

    const { name, what } = ownRunSetting(job.trigger);
    const ownWords = wantsOwnWords(store, record, config);

    // Words that are missing are their own reason for the run after a recording, whatever the guesses are set to.
    if (automatic && setting[name].value === "off" && (name !== "afterRecording" || !ownWords)) {
        return { kind: "cancel", text: `The run after ${what} was turned off in the settings.` };
    }

    if (job.trigger === "voices" && input.voicesChanging) {
        return { kind: "wait", code: "voices" };
    }

    if (quietMs(job, now) > 0) {
        return { kind: "wait", code: "answers" };
    }

    if (await facts.recording()) {
        return { kind: "wait", code: "recording" };
    }

    const needsPower = job.onPower === true || (automatic && setting.onBattery.value === "wait");

    if (needsPower && (await facts.onBattery())) {
        return { kind: "wait", code: "battery" };
    }

    const transcript = await facts.transcript(record);
    const ageMs = now.getTime() - Date.parse(job.queuedAt);

    // Names planned on a draft sit on lines that are gone when the source is done (seen 20 seconds to 24 hours after the
    // end), so a run by itself waits for the final lines. Somebody who asks for the run gets it on what is there.
    const settledAfterMs = transcript === "draft" && automatic ? TRANSCRIPT_WITHIN_MS : SETTLED_AFTER_MS;

    if (transcript === "ended" || (transcript !== "none" && ageMs >= settledAfterMs)) {
        return { kind: "ready" };
    }

    // Somebody who asks for the run waits for it, so only a run by itself gives another source its time.
    const itsTimeIsOver = !automatic || ageMs >= OTHER_SOURCE_WITHIN_MS;

    if (ownWords && transcript === "none" && itsTimeIsOver && !(await facts.unlinkedMeeting(record))) {
        return { kind: "ready" };
    }

    return ageMs >= TRANSCRIPT_WITHIN_MS
        ? { kind: "cancel", text: "No transcript came within 48 hours. Link one, then start the job again." }
        : { kind: "wait", code: "transcript" };
}
