import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { ServiceLaunch } from "@genesiscz/utils/rpc/service-host";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import { isTestProcess } from "@genesiscz/utils/test-process";
import { launchMeetingsService } from "../service/launch";
import { type EngineJob, type EngineJobTrigger, isActive } from "./job";
import { resolveEngineRun } from "./setting";
import { EngineJobStore } from "./store";

const { log } = logger.scoped("meetings-engine-jobs");

export type LaunchEngine = () => Promise<ServiceLaunch>;
interface AfterOptions {
    jobs?: EngineJobStore;
    launch?: LaunchEngine;
    config?: MeetingsConfigStore;
}

/** Starts the Meetings service, which runs the jobs; a running one hears the new job from the jobs folder. */
export const launchEngineService: LaunchEngine = async () => {
    if (isTestProcess()) {
        return { status: "failed", reason: "a test starts no service" };
    }

    return launchMeetingsService();
};

/** Adds or joins the job of a meeting, then makes sure a service runs that will look at it. */
export async function requestEngineJob(options: {
    store: MeetingStore;
    meeting: string;
    trigger: EngineJobTrigger;
    jobs?: EngineJobStore;
    launch?: LaunchEngine | false;
}): Promise<{ job: EngineJob; joined: boolean; launch?: ServiceLaunch }> {
    const project = options.store.read(options.meeting)?.project;
    const jobs = options.jobs ?? new EngineJobStore();
    const added = await jobs.request({
        meeting: options.meeting,
        trigger: options.trigger,
        ...(project ? { project } : {}),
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
 * adds a job unless the project or the global setting says `off`. A store outside the normal home keeps the job for
 * the next service somebody starts there and launches none, as it gets no watcher either. Never throws: a recording
 * must end whatever the engine does.
 */
export async function requestAfterRecording(
    store: MeetingStore,
    meeting: string,
    options: AfterOptions = {}
): Promise<EngineJob | undefined> {
    return requestByItself(store, meeting, "recording-end", options);
}

/**
 * A meeting the engine already worked on got its project: the project's dictionary and its proven samples now count, so
 * the run after a recording runs once more, under the same setting. A run that still waits or works needs nothing: it
 * reads the record when it starts, and an edit during it makes it try again. Never throws.
 */
export async function requestAfterProject(
    store: MeetingStore,
    meeting: string,
    options: AfterOptions = {}
): Promise<EngineJob | undefined> {
    try {
        const ended = (options.jobs ?? new EngineJobStore()).list({ meeting });
        return ended.length > 0 && ended.every((job) => !isActive(job))
            ? await requestByItself(store, meeting, "project-set", options)
            : undefined;
    } catch (error) {
        log.warn({ error, meeting }, "the engine's jobs do not read, so its run after the project was not added");
        return undefined;
    }
}

async function requestByItself(
    store: MeetingStore,
    meeting: string,
    trigger: EngineJobTrigger,
    options: AfterOptions
): Promise<EngineJob | undefined> {
    try {
        const record = store.read(meeting);

        if (!record) {
            return undefined;
        }

        const config = await (options.config ?? new MeetingsConfigStore()).read();
        const { afterRecording } = resolveEngineRun({ record, config });

        if (afterRecording.value === "off") {
            log.info({ meeting, from: afterRecording.from }, "the engine's run after a recording is off");
            return undefined;
        }

        const launch = options.launch ?? (sandboxInstalled() ? false : undefined);
        const { job } = await requestEngineJob({
            store,
            meeting,
            trigger,
            ...(options.jobs ? { jobs: options.jobs } : {}),
            ...(launch === undefined ? {} : { launch }),
        });
        return job;
    } catch (error) {
        log.warn({ error, meeting, trigger }, "the engine's own run for this meeting could not be added");
        return undefined;
    }
}
