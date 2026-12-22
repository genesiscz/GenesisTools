import { readFileSync } from "node:fs";
import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { ui } from "@genesiscz/utils/cli/ui";
import { watchFileFeed } from "@genesiscz/utils/fs/file-feed-watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { Command } from "commander";
import { gatedPaths, JOB_GATES, type JobGate } from "./gate-table";
import { describeJob, type EngineJob, followCommand, isActive, jobLine } from "./job";
import { type LaunchEngine, launchEngineService } from "./request";
import { EngineJobStore } from "./store";

const { log } = logger.scoped("meetings-engine-jobs");

/** How long `--wait` waits. A run takes minutes; a job that waits for a long recording may outlast this. */
const WAIT_MINUTES = 60;

/** A write of the items the running job writes too. `code` reaches the CLI's error line and the service's refusal. */
export class JobRunningError extends Error {
    readonly code = "job-running";

    constructor(readonly job: EngineJob) {
        super(`${jobLine(job)} Nothing was changed.`);
        this.name = "JobRunningError";
    }
}

/**
 * Refuses a call that writes the suggested items of a meeting while the engine writes them. A reference that names no
 * meeting passes: the call itself says what is wrong with it.
 */
export function refuseWhileJobRuns(store: MeetingStore, ref: string): void {
    const job = jobOfMeeting(store, new EngineJobStore(), ref);

    if (job?.state === "running") {
        throw new JobRunningError(job);
    }
}

/** Waits for the job's end, on its file. The job as it is then, also when the time is over first. */
export async function waitForJob(options: {
    id: string;
    jobs: EngineJobStore;
    timeoutMs: number;
    signal?: AbortSignal;
    /** Hears the job at the start and after each change of its file. */
    onChange?: (job: EngineJob) => void;
}): Promise<EngineJob | undefined> {
    const { id, jobs } = options;
    await watchFileFeed({
        path: jobs.path(id),
        deadlineAt: Date.now() + options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        onChange: () => {
            const job = jobs.read(id);

            if (job) {
                options.onChange?.(job);
            }

            return { done: !job || !isActive(job) };
        },
    });
    return jobs.read(id);
}

/** The job of the first meeting a `.polished.ts` names. */
function jobOfPolishedFile(jobs: EngineJobStore, file: unknown): EngineJob | undefined {
    const active = jobs.list({ active: true });

    if (active.length === 0 || typeof file !== "string") {
        return undefined;
    }

    const text = readFileSync(file, "utf8");
    return active.find((job) => text.includes(job.meeting));
}

let current: EngineJob | undefined;

/** The object a gated command prints with `--json`, with the active job of its meeting as `job`. */
export function withJob<T extends object>(value: T): T & { job?: EngineJob } {
    return current ? { ...value, job: current } : value;
}

function jobOfMeeting(store: MeetingStore, jobs: EngineJobStore, ref: unknown): EngineJob | undefined {
    if (typeof ref !== "string" || jobs.list({ active: true }).length === 0) {
        return undefined;
    }

    try {
        const meeting = store.resolve(ref)?.id;
        return meeting ? jobs.activeFor(meeting) : undefined;
    } catch (error) {
        // The command itself says what is wrong with the reference.
        log.debug({ error, ref }, "no job is looked up for this meeting reference");
        return undefined;
    }
}

function findJob(gate: JobGate, jobs: EngineJobStore, argument: unknown): EngineJob | undefined {
    switch (gate.find) {
        case "any-job":
            return jobs.list({ active: true }).at(-1);
        case "polished-file":
            return jobOfPolishedFile(jobs, argument);
        case undefined:
            return jobOfMeeting(new MeetingStore(), jobs, argument);
    }
}

async function passGate(options: {
    gate: JobGate;
    argument: unknown;
    flags: { wait?: boolean; json?: boolean; format?: string };
    launch: LaunchEngine;
}): Promise<void> {
    const { gate, flags } = options;
    const jobs = new EngineJobStore();
    current = findJob(gate, jobs, options.argument);

    if (!current) {
        return;
    }

    if (flags.wait) {
        ui.info(jobLine(current));

        if (current.state !== "running") {
            await options.launch();
        }

        const ended = await waitForJob({ id: current.id, jobs, timeoutMs: WAIT_MINUTES * 60_000 });

        if (!ended || !isActive(ended)) {
            ui.info(ended ? describeJob(ended) : "The job is gone.");
            current = undefined;
            return;
        }

        ui.warn(`The job did not end within ${WAIT_MINUTES} minutes.`);
        current = ended;
    }

    if (gate.kind === "writes" && current.state === "running") {
        const { callerActor } = await import("../decision-journal");

        if (callerActor().kind === "agent") {
            outputAgentInstructions({
                severity: "error",
                stop: false,
                text: `The engine writes the same items now, so this command did nothing. Run it again with --wait, or follow the job first: ${followCommand(current)}`,
            });
        }

        throw new JobRunningError(current);
    }

    if (gate.list && (flags.json || flags.format === "json")) {
        ui.raw(SafeJSON.stringify({ job: current, text: jobLine(current) }, { strict: true }));
    } else {
        ui.info(jobLine(current));
    }
}

function commandAt(program: Command, path: string): Command | undefined {
    let command: Command | undefined = program;

    for (const name of path.split(" ")) {
        command = command?.commands.find((each) => each.name() === name);
    }

    return command;
}

/**
 * Puts the gate before every command of `JOB_GATES` that is registered under `names`: the one place of the wiring, so
 * no command checks for a job itself.
 */
export function gateCommands(program: Command, names: readonly string[], launch = launchEngineService): void {
    for (const path of gatedPaths(names)) {
        const gate = JOB_GATES[path]!;
        const command = commandAt(program, path);

        command
            ?.option("--wait", `wait until the engine's job of the meeting ends (at most ${WAIT_MINUTES} minutes)`)
            .hook("preAction", async (_hooked, action) => {
                // A parent's hook also runs for its subcommands (`items add`), which have their own row or none.
                if (action === command) {
                    await passGate({ gate, argument: action.processedArgs[0], flags: action.opts(), launch });
                }
            });
    }
}
