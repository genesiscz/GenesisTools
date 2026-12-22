import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { requestEngineJob } from "../engine-jobs/request";
import { engineSettings, setEngineSetting } from "../engine-jobs/setting";
import { EngineJobStore } from "../engine-jobs/store";
import type { MeetingsParsedParams, MeetingsResult } from "./api";
import { type MeetingsCallContext, type MeetingsHandlerDeps, recordOf } from "./handlers";

/** The `jobs.*` methods. Without the service they read and write the same queue on disk, and a start launches one. */
export function listJobs(params: MeetingsParsedParams<"jobs.list">, store: MeetingStore): MeetingsResult<"jobs.list"> {
    return new EngineJobStore().list({
        ...(params.meeting === undefined ? {} : { meeting: recordOf(store, params.meeting).id }),
        ...(params.active === undefined ? {} : { active: params.active }),
    });
}

export function showJob({ id }: MeetingsParsedParams<"jobs.show">): MeetingsResult<"jobs.show"> {
    return new EngineJobStore().read(id) ?? null;
}

export function jobLog({ id, after }: MeetingsParsedParams<"jobs.log">): MeetingsResult<"jobs.log"> {
    return new EngineJobStore().log(id, after);
}

export async function startJob(
    params: MeetingsParsedParams<"jobs.start">,
    context: MeetingsCallContext,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"jobs.start">> {
    const { actorOfCall } = await import("./decision-handlers");
    const jobs = new EngineJobStore();
    const { job } = await requestEngineJob({
        store,
        jobs,
        meeting: recordOf(store, params.meeting).id,
        trigger: actorOfCall(context).kind === "agent" ? "agent" : "person",
        onPower: params.onPower,
        ...(deps.engineJobs ? { launch: false } : {}),
    });
    await deps.engineJobs?.wake();
    return jobs.read(job.id) ?? job;
}

export async function cancelJob(
    { id }: MeetingsParsedParams<"jobs.cancel">,
    context: MeetingsCallContext,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"jobs.cancel">> {
    const { actorOfCall } = await import("./decision-handlers");
    const by = actorOfCall(context).kind === "agent" ? "an agent" : "a person";
    const job = await new EngineJobStore().cancel(id, `Cancelled by ${by}.`);
    await deps.engineJobs?.wake();
    return job ?? null;
}

export function readSettings(
    { meeting, project }: MeetingsParsedParams<"jobs.settings">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"jobs.settings">> {
    return engineSettings({
        config: deps.configStore?.() ?? new MeetingsConfigStore(),
        ...(meeting === undefined ? {} : { record: recordOf(store, meeting) }),
        ...(project === undefined ? {} : { project }),
    });
}

/** Saves the setting and lets the waiting jobs follow it at once. */
export async function saveSetting(
    params: MeetingsParsedParams<"jobs.set">,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"jobs.set">> {
    const report = await setEngineSetting({ config: deps.configStore?.() ?? new MeetingsConfigStore(), ...params });
    await deps.engineJobs?.wake();
    return report;
}
