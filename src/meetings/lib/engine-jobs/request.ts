import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { isPersonActor, type MeetingStore } from "@genesiscz/utils/meetings/record";
import type { ServiceLaunch } from "@genesiscz/utils/rpc/service-host";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import { isInTestTempRoot, isTestProcess } from "@genesiscz/utils/test-process";
import type { JournalEntry } from "../decision-actions";
import { wantsOwnWords } from "../own-recording/setting";
import { openQuestions } from "../questions";
import { launchMeetingsService, meetingsServiceDir } from "../service/launch";
import { meetingsOfNamedVoices, settleAfterDecision } from "../shared-voices/settle";
import { type EngineJob, type EngineJobTrigger, isActive, KEPT_VOICES_TRIGGERS, quietMs } from "./job";
import { ownRunSetting, resolveEngineRun } from "./setting";
import { EngineJobStore } from "./store";
import { noteVoiceChange, VoiceRounds } from "./voice-round";

const { log } = logger.scoped("meetings-engine-jobs");

/**
 * How long the run after answers waits for one more. A clip plays 30 seconds at most, and 93 % of the gaps inside the
 * owner's rounds are shorter than this (ADR 0119).
 */
export const QUIET_AFTER_ANSWER_MS = 60_000;

export type LaunchEngine = () => Promise<ServiceLaunch>;
export interface AfterOptions {
    jobs?: EngineJobStore;
    /** False: the caller is the service, or starts it itself. */
    launch?: LaunchEngine | false;
    config?: Pick<MeetingsConfigStore, "read">;
    rounds?: VoiceRounds;
}

/** Starts the Meetings service, which runs the jobs; a running one hears the new job from the jobs folder. */
export const launchEngineService: LaunchEngine = async () => {
    // A child that a test starts with a bare environment looks like a user's process, except for its home.
    if (isTestProcess() || isInTestTempRoot(meetingsServiceDir())) {
        return { status: "failed", reason: "a test starts no service" };
    }

    return launchMeetingsService();
};

/** Adds or joins the job of a meeting, then makes sure a service runs that will look at it. */
export async function requestEngineJob(options: {
    store: MeetingStore;
    meeting: string;
    trigger: EngineJobTrigger;
    quietUntil?: string;
    onPower?: boolean;
    reason?: string;
    jobs?: EngineJobStore;
    launch?: LaunchEngine | false;
}): Promise<{ job: EngineJob; joined: boolean; launch?: ServiceLaunch }> {
    const project = options.store.read(options.meeting)?.project;
    const jobs = options.jobs ?? new EngineJobStore();
    const added = await jobs.request({
        meeting: options.meeting,
        trigger: options.trigger,
        ...(project ? { project } : {}),
        ...(options.quietUntil ? { quietUntil: options.quietUntil } : {}),
        ...(options.onPower ? { onPower: true } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
    });

    if (options.launch === false) {
        return added;
    }

    const launch = await (options.launch ?? launchEngineService)();

    if (launch.status === "failed") {
        log.warn({ job: added.job.id, reason: launch.reason }, "the service that runs the engine did not start");
    }

    return { ...added, launch };
}

/**
 * The end of a recording, whoever saw it: the recorder, a source link, the watcher that closed an interrupted one. It
 * adds a job unless the project or the global setting says `off`, and also then when the recording has no transcript and
 * its own setting asks for one. A store outside the normal home keeps the job for
 * the next service somebody starts there and launches none, as it gets no watcher either. Never throws: a recording
 * must end whatever the engine does.
 */
export async function requestAfterRecording(
    store: MeetingStore,
    meeting: string,
    options: AfterOptions = {}
): Promise<EngineJob | undefined> {
    return requestByItself(store, meeting, { trigger: "recording-end" }, options);
}

/**
 * A meeting the engine already worked on got its project: the project's dictionary and its proven samples now count, so
 * the run after a recording runs once more, under the same setting. A run that still waits or works needs nothing: it
 * reads the record when it starts, and an edit during it makes it try again. Only a run on the kept voices
 * does less than this one, so that job becomes a full run. Never throws.
 */
export async function requestAfterProject(
    store: MeetingStore,
    meeting: string,
    options: AfterOptions = {}
): Promise<EngineJob | undefined> {
    try {
        const ended = (options.jobs ?? new EngineJobStore()).list({ meeting });
        return ended.length > 0 && ended.every((job) => !isActive(job) || KEPT_VOICES_TRIGGERS.has(job.trigger))
            ? await requestByItself(store, meeting, { trigger: "project-set" }, options)
            : undefined;
    } catch (error) {
        log.warn({ error, meeting }, "the engine's jobs do not read, so its run after the project was not added");
        return undefined;
    }
}

/** The decisions that can say who speaks. A skip, a new wording, a renamed label and an added guess say nothing new. */
const SPEAKER_ACTIONS: ReadonlySet<JournalEntry["action"]["kind"]> = new Set([
    "answer",
    "assign",
    "split",
    "confirm",
    "reject",
    "respell",
    "reopen",
    "revert",
] as const);

/**
 * Whether a person said or took back who speaks on a line: an assignment, a decided speaker range, or an answered
 * question about a speaker, on either side of the change. An agent and a rule never count, so no run causes a run.
 */
export function saysWhoSpeaks(entry: JournalEntry): boolean {
    return (
        isPersonActor(entry.actor.kind) &&
        SPEAKER_ACTIONS.has(entry.action.kind) &&
        (Boolean(entry.assignments?.length) ||
            entry.changes.some(({ before, after }) =>
                [before, after].some(
                    (item) =>
                        (item?.kind === "speaker-range" && item.status !== "suggested") ||
                        (item?.kind === "question" && item.about === "speaker" && item.status === "confirmed")
                )
            ))
    );
}

/**
 * A person decided something in a meeting. When it says who speaks, the engine guesses the other lines again once the
 * decisions stop: each one moves the start of the same job (ADR 0119). The answer to the last open question starts it
 * at once. The same decision can teach or take back a voice sample, so the other meetings hear of it too (ADR 0123).
 * The service starts in the background, so an answer never waits for it. Never throws.
 */
export async function requestAfterDecision(
    store: MeetingStore,
    entry: JournalEntry | undefined,
    options: AfterOptions = {}
): Promise<EngineJob | undefined> {
    const { config, rounds } = options;
    const speaks = entry !== undefined && saysWhoSpeaks(entry);

    if (entry && (speaks || entry.voices?.length)) {
        await noteVoiceChange({
            meeting: entry.meeting,
            at: entry.at,
            ...(config ? { config: () => config.read() } : {}),
            ...(rounds ? { rounds } : {}),
        });
    }

    if (entry && isPersonActor(entry.actor.kind)) {
        await compareElsewhere(store, entry, options);
    }

    if (!entry || !speaks) {
        return undefined;
    }

    const record = store.read(entry.meeting);
    const last = entry.action.kind === "answer" && record !== undefined && openQuestions(record).length === 0;
    const quietUntil = new Date(Date.parse(entry.at) + (last ? 0 : QUIET_AFTER_ANSWER_MS)).toISOString();
    const job = await requestByItself(
        store,
        entry.meeting,
        { trigger: "answers", quietUntil },
        { ...options, launch: false }
    );

    if (job) {
        launchLater(options.launch);
    }

    return job;
}

/**
 * The question asked for a voice of several meetings: the others go on from its answer (ADR 0128). Their runs have the
 * rank of the runs for a changed voice, so they wait for the end of the answers and for power. Never throws.
 */
async function compareElsewhere(store: MeetingStore, entry: JournalEntry, options: AfterOptions): Promise<void> {
    try {
        const config = await (options.config ?? new MeetingsConfigStore()).read();
        const rounds = options.rounds ?? new VoiceRounds();
        // The answer is saved already, and a second look would not ask for these meetings again. So they are written
        // down until their job is queued, each before its record is written, and every later decision tries the ones
        // that are left.
        await settleAfterDecision({ store, config, owe: (meetings) => rounds.owe(meetings) }, entry);
        await queueOwedVoices({
            store,
            rounds,
            reasonOf: () => "The question about a voice of this meeting was answered in another one.",
            after: options,
        });
    } catch (error) {
        log.warn({ error, meeting: entry.meeting }, "the other meetings of an answered voice were not told");
    }
}

/**
 * Queues the run of every meeting that is written down as owed a comparison of its voices. One whose job cannot be added
 * stays owed, and the next call tries it again.
 */
export async function queueOwedVoices(options: {
    store: MeetingStore;
    rounds: VoiceRounds;
    reasonOf: (meeting: string) => string;
    after?: AfterOptions;
}): Promise<void> {
    const { store, rounds, reasonOf, after } = options;
    for (const meeting of rounds.owed()) {
        try {
            const run = { trigger: "voices", reason: reasonOf(meeting) } as const;
            await queueByItself(store, meeting, run, { ...after, launch: false });
            await rounds.paid(meeting);
        } catch (error) {
            log.warn({ error, meeting }, "the comparison of a voice could not be added; it stays owed");
        }
    }
}

/**
 * The run after a new recording is done, and the facts of the meeting may name a voice that older meetings only number.
 * Each of those compares its kept voices again. Only a new recording and a new project do this, so no run starts a run
 * that starts it again. Never throws, because the guesses of the run itself are saved.
 */
export async function requestForNamedVoices(
    store: MeetingStore,
    meeting: string,
    options: AfterOptions = {}
): Promise<void> {
    try {
        const config = await (options.config ?? new MeetingsConfigStore()).read();
        for (const other of await meetingsOfNamedVoices({ store, config, meeting })) {
            await requestByItself(
                store,
                other,
                { trigger: "voices", reason: "Another meeting shows who a voice of this meeting is." },
                { ...options, launch: false }
            );
        }
    } catch (error) {
        log.warn({ error, meeting }, "the older meetings of a named voice were not told");
    }
}

/** The person ended the round, so the run after the answers of this meeting starts now. Never throws. */
export async function endAnswerWait(meeting: string, options: AfterOptions = {}): Promise<void> {
    try {
        const jobs = options.jobs ?? new EngineJobStore();
        const job = jobs.activeFor(meeting);
        const now = new Date();

        if (job && quietMs(job, now) > 0) {
            await jobs.change(job.id, { set: { quietUntil: now.toISOString() }, line: "The round ended." });
            launchLater(options.launch);
        }
    } catch (error) {
        log.warn({ error, meeting }, "the wait after the answers did not end; the run starts when its time is over");
    }
}

/** Makes sure a service runs, without a wait. A store outside the normal home gets none. */
function launchLater(launch: LaunchEngine | false | undefined): void {
    if (launch === false || (launch === undefined && sandboxInstalled())) {
        return;
    }

    void (launch ?? launchEngineService)()
        .then((result) => {
            if (result.status === "failed") {
                log.warn({ reason: result.reason }, "the service that guesses after answers did not start");
            }
        })
        .catch((error: unknown) => log.warn({ error }, "the service that guesses after answers did not start"));
}

interface OwnRun {
    trigger: EngineJobTrigger;
    quietUntil?: string;
    reason?: string;
}

/** Nothing: the meeting is gone or the run is off. Throws when a wanted job could not be added. */
async function queueByItself(
    store: MeetingStore,
    meeting: string,
    { trigger, quietUntil, reason }: OwnRun,
    options: AfterOptions
): Promise<EngineJob | undefined> {
    const record = store.read(meeting);

    if (!record) {
        return undefined;
    }

    const config = await (options.config ?? new MeetingsConfigStore()).read();
    const setting = resolveEngineRun({ record, config })[ownRunSetting(trigger).name];

    if (setting.value === "off" && (KEPT_VOICES_TRIGGERS.has(trigger) || !wantsOwnWords(store, record, config))) {
        log.info({ meeting, trigger, from: setting.from }, "the engine's own run is off");
        return undefined;
    }

    const launch = options.launch ?? (sandboxInstalled() ? false : undefined);
    const { job } = await requestEngineJob({
        store,
        meeting,
        trigger,
        ...(quietUntil ? { quietUntil } : {}),
        ...(reason ? { reason } : {}),
        ...(options.jobs ? { jobs: options.jobs } : {}),
        ...(launch === undefined ? {} : { launch }),
    });
    return job;
}

async function requestByItself(
    store: MeetingStore,
    meeting: string,
    run: OwnRun,
    options: AfterOptions
): Promise<EngineJob | undefined> {
    try {
        return await queueByItself(store, meeting, run, options);
    } catch (error) {
        log.warn({ error, meeting, trigger: run.trigger }, "the engine's own run for this meeting could not be added");
        return undefined;
    }
}
