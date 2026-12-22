import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { formatClock } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { localTime } from "@genesiscz/utils/transcribe/render";
import type { Command } from "commander";
import { waitForJob } from "../lib/engine-jobs/gate";
import { describeJob, type EngineJob, type EngineJobLine, followCommand, isActive } from "../lib/engine-jobs/job";
import { launchEngineService } from "../lib/engine-jobs/request";
import { parseEngineSettingKey } from "../lib/engine-jobs/setting";
import type { EngineSettingsReport } from "../lib/engine-jobs/settings-schema";
import { ASKED_BY, EngineJobStore } from "../lib/engine-jobs/store";
import { withMeetingsClient } from "../lib/service/client";
import { settingOrigin } from "../lib/settings/levels";
import { errorText, fail, unknownMeetingText } from "../lib/shared";

interface JsonFlag {
    json?: boolean;
}

/** `follow` gives up after this long: longer than any meeting, so only a job that never starts reaches it. */
const FOLLOW_HOURS = 12;

const json = (value: unknown) => SafeJSON.stringify(value, { strict: true }, 2);

function titleOf(store: MeetingStore, job: EngineJob): string {
    return store.read(job.meeting)?.title || job.meeting;
}

function requireJob(jobs: EngineJobStore, ref: string): EngineJob | undefined {
    const job = jobs.resolve(ref);

    if (!job) {
        fail(`No engine job "${ref}". List them: ${toolCommand("meetings jobs")}`);
    }

    return job;
}

function printLine(line: EngineJobLine): void {
    out.println(`${formatClock(line.at, { seconds: true })}  ${line.text}`);
}

/** Reads the queue on disk, so it answers the same with and without the service. */
function list(opts: JsonFlag & { meeting?: string; active?: boolean }): void {
    const store = new MeetingStore();
    let meeting: string | undefined;

    if (opts.meeting !== undefined) {
        meeting = store.resolve(opts.meeting)?.id;

        if (!meeting) {
            fail(unknownMeetingText(store, opts.meeting));
            return;
        }
    }

    const jobs = new EngineJobStore().list({
        ...(meeting ? { meeting } : {}),
        ...(opts.active ? { active: true } : {}),
    });

    if (opts.json) {
        out.result(json(jobs));
        return;
    }

    if (jobs.length === 0) {
        ui.info(opts.active ? "The engine has nothing to do." : "The engine has had no job yet.");
        return;
    }

    for (const job of jobs) {
        out.println(`${job.id}  ${localTime(job.queuedAt).slice(0, 16)}  ${titleOf(store, job)}`);

        for (const line of job.reason ? [job.reason, describeJob(job)] : [describeJob(job)]) {
            out.println(`           ${line}`);
        }

        for (const note of job.result?.notes ?? []) {
            out.println(`           ${note}`);
        }
    }
}

function show(ref: string, opts: JsonFlag): void {
    const job = requireJob(new EngineJobStore(), ref);

    if (!job) {
        return;
    }

    if (opts.json) {
        out.result(json(job));
        return;
    }

    const store = new MeetingStore();
    const asked = ASKED_BY[job.trigger];
    out.println(`${job.id}  ${titleOf(store, job)} (${job.meeting})`);
    out.println(describeJob(job));
    out.println(`Asked for by ${asked} at ${localTime(job.queuedAt)}.`);

    if (job.reason) {
        out.println(job.reason);
    }

    if (job.startedAt) {
        out.println(`Started at ${localTime(job.startedAt)}.`);
    }

    if (job.endedAt) {
        out.println(`Ended at ${localTime(job.endedAt)}.`);
    }

    if (job.result) {
        out.println(`Mode: ${job.result.mode}. Word witness: ${job.result.words}.`);
    }

    if (job.calls?.length) {
        const count = job.calls.length === 1 ? "one model call" : `${job.calls.length} model calls`;
        out.println(`It made ${count}: ${toolCommand("meetings models calls", job.meeting)}`);
    }

    for (const note of job.result?.notes ?? []) {
        out.println(note);
    }

    if (isActive(job)) {
        out.println(`Follow it: ${followCommand(job)}`);
    } else if (job.state !== "done") {
        out.println(`Start it again: ${toolCommand("meetings jobs start", job.meeting)}`);
    }
}

function logLines(ref: string, opts: JsonFlag & { after?: string }): void {
    const jobs = new EngineJobStore();
    const job = requireJob(jobs, ref);

    if (!job) {
        return;
    }

    const after = Number(opts.after ?? 0);

    if (!Number.isInteger(after) || after < 0) {
        fail(`--after ${opts.after} is not a line number.`);
        return;
    }

    const lines = jobs.log(job.id, after);

    if (opts.json) {
        out.result(json(lines));
        return;
    }

    lines.forEach(printLine);
}

/** Prints each line as it is saved and ends with the job: 0 when it is done, 1 when it failed or was cancelled. */
async function follow(ref: string, opts: JsonFlag): Promise<void> {
    const jobs = new EngineJobStore();
    const job = requireJob(jobs, ref);

    if (!job) {
        return;
    }

    if (isActive(job) && job.state !== "running") {
        const launch = await launchEngineService();

        if (launch.status === "failed") {
            ui.warn(`The service that runs the engine did not start: ${launch.reason}`);
        }
    }

    let after = 0;
    const ended = await withInterrupt((signal) =>
        waitForJob({
            id: job.id,
            jobs,
            timeoutMs: FOLLOW_HOURS * 60 * 60_000,
            signal,
            onChange: () => {
                for (const line of jobs.log(job.id, after)) {
                    after = line.n;

                    if (opts.json) {
                        out.println(SafeJSON.stringify({ line }, { strict: true }));
                    } else {
                        printLine(line);
                    }
                }
            },
        })
    );

    if (opts.json) {
        out.println(SafeJSON.stringify({ job: ended ?? null }, { strict: true }));
    }

    if (ended && isActive(ended)) {
        ui.warn(`The job has not ended yet. ${describeJob(ended)}`);
    }

    process.exitCode = ended?.state === "done" ? 0 : 1;
}

async function start(ref: string, opts: JsonFlag & { follow?: boolean; onPower?: boolean }): Promise<void> {
    try {
        const job = await withMeetingsClient((client) =>
            client.call("jobs.start", { meeting: ref, onPower: opts.onPower })
        );

        if (opts.follow) {
            await follow(job.id, opts);
            return;
        }

        if (opts.json) {
            out.result(json(job));
            return;
        }

        out.println(`${job.id}: ${describeJob(job)} Follow it: ${followCommand(job)}`);
    } catch (error) {
        fail(error);
    }
}

async function cancel(ref: string, opts: JsonFlag): Promise<void> {
    const found = requireJob(new EngineJobStore(), ref);

    if (!found) {
        return;
    }

    try {
        const job = await withMeetingsClient((client) => client.call("jobs.cancel", { id: found.id }));

        if (opts.json) {
            out.result(json(job));
            return;
        }

        out.println(job ? `${job.id}: ${describeJob(job)}` : `No engine job "${ref}".`);
    } catch (error) {
        ui.err(errorText(error));
        process.exitCode = 1;
    }
}

function printSettings(report: EngineSettingsReport, opts: JsonFlag): void {
    if (opts.json) {
        out.result(json(report));
        return;
    }

    for (const row of report.settings) {
        const picked = row.choices?.find((choice) => choice.id === row.value);
        const others = row.choices?.filter((choice) => choice.id !== row.value).map((choice) => choice.id) ?? [];
        out.println(`${row.key}: ${row.value} (${settingOrigin(row, report.project)}; also: ${others.join(", ")})`);
        out.println(`  ${row.title}: ${picked?.title}. ${picked?.description}`);
    }
}

async function settings(opts: JsonFlag & { project?: string }): Promise<void> {
    try {
        const params = opts.project === undefined ? {} : { project: opts.project };
        printSettings(await withMeetingsClient((client) => client.call("jobs.settings", params)), opts);
    } catch (error) {
        fail(error);
    }
}

async function set(
    key: string,
    value: string | undefined,
    opts: JsonFlag & { project?: string; clear?: boolean }
): Promise<void> {
    try {
        const params = {
            key: parseEngineSettingKey(key),
            ...(value === undefined ? {} : { value }),
            ...(opts.clear ? { clear: true as const } : {}),
            ...(opts.project === undefined ? {} : { project: opts.project }),
        };
        printSettings(await withMeetingsClient((client) => client.call("jobs.set", params)), opts);
    } catch (error) {
        fail(error);
    }
}

export function registerJobsCommand(program: Command): void {
    const jobs = program
        .command("jobs")
        .description(
            "What the engine does by itself after a recording, after answers and for a changed voice: its jobs, why one waits, how far it is and what it said. It writes guesses and applies none (jobs settings shows when it does so)"
        );
    const JOB_REF = "a job id, a unique start of it, or a meeting id for its newest job";

    jobs.command("list", { isDefault: true })
        .description("The active and the recent jobs, newest first")
        .option("--meeting <meeting>", "only the jobs of this meeting")
        .option("--active", "only the jobs that wait or run")
        .option("--json", "print the jobs as JSON")
        .action(list);
    jobs.command("show")
        .argument("<job>", JOB_REF)
        .description("One job: its state in words, its times and its result")
        .option("--json", "print the job as JSON")
        .action(show);
    jobs.command("log")
        .argument("<job>", JOB_REF)
        .description("What a job said, line by line")
        .option("--after <n>", "only the lines after this line number")
        .option("--json", "print [{ n, at, text }]")
        .action(logLines);
    jobs.command("follow")
        .argument("<job>", JOB_REF)
        .description("Print a job's lines as they come and exit with its end: 0 done, 1 failed or cancelled")
        .option("--json", "print one JSON object per line: { line }, and { job } at the end")
        .action(follow);
    jobs.command("start")
        .argument("<meeting>", "a meeting id, a unique prefix, last, or wisprflow:<id>")
        .description("Let the engine guess for a meeting now, or join the job it has")
        .option("--follow", "follow the job until it ends")
        .option("--on-power", "for many meetings at once: run only on power, and after every other job")
        .option("--json", "print the job as JSON")
        .action(start);
    jobs.command("cancel")
        .argument("<job>", JOB_REF)
        .description("End a job that waits or runs. What it wrote before stays")
        .option("--json", "print the job as JSON")
        .action(cancel);
    jobs.command("settings")
        .description(
            "What the engine does after a recording, when no other app wrote it down, after your answers, in other meetings, on battery and after a finish, whether facts of a meeting name voices, and which level says so"
        )
        .option("--project <name>", "the settings the meetings of this project run with")
        .option("--json", "print { project?, settings } as JSON")
        .action(settings);
    jobs.command("set")
        .argument(
            "<key>",
            "engine.afterRecording (guess, off), sources.recorder.words.afterRecording or ownWords (when-missing, off; for every project), engine.afterAnswers (guess, off), engine.otherMeetings (guess, off), engine.onBattery (wait, run), engine.afterFinish (off, summary) meetings.voices.witnesses or witnesses (teach, name, off; for every project) or meetings.voices.unknown or unknown (once, each; for every project)"
        )
        .argument("[value]", "the value to save")
        .description("Save one of these settings for every project, or for one")
        .option("--clear", "remove the saved value, so the next level applies")
        .option("--project <name>", "save it on this project only")
        .option("--json", "print { project?, settings } as JSON")
        .action(set);
}
