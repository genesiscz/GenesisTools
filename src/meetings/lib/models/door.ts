import type { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { errorMessage } from "@genesiscz/utils/error-message";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore, type ModelRuns } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import {
    type Compute,
    type Failure,
    type Fault,
    type Job,
    kindLimits,
    type Profile,
    type Result,
    type VoiceNamesRequest,
    validateResult,
    voiceNamesRequest,
} from "../compute/contract";
import { localCompute } from "../compute/local";
import {
    namedVoices,
    nameVoicesJob,
    nameVoicesProfile,
    nameVoicesWorker,
    voiceNamesSystem,
} from "../compute/voice-naming";
import { type AccountAskOptions, accessRefusal, accountAsk, type CallFacts } from "./account-ask";
import { type ModelCall, newCallId, writeModelCall } from "./call-log";
import { changeCommand, type ResolvedModels, resolveModels } from "./settings";
import type { ModelOutcome, ModelRefusal, ModelRunner, ModelScope, ModelTask } from "./types";

const { log } = logger.scoped("meetings-models");

/** A place that runs the job: this process, or a host behind `delegatedCompute`. */
export interface ModelPlace {
    readonly profile: Profile;
    readonly compute: Compute;
}

export interface ModelDoorDeps {
    store?: MeetingStore;
    config?: MeetingsConfigStore;
    /** The server's side of `runs: "server"`. Nothing supplies one yet, so that setting answers `no-server`. */
    server?: ModelPlace;
    /** For tests: the accounts, their usage and the call itself. */
    accounts?: AiConfigStore;
    snapshots?: AccountAskOptions["snapshots"];
    call?: AccountAskOptions["call"];
}

type Refusal = { code: ModelRefusal; text: string };

/** What a fault of the compute layer means to the caller, when the call itself left no better reason. */
const FAULT_REFUSALS = {
    invalid: { code: "bad-answer", text: "The model's answer does not fit the voices and names it was given." },
    unauthenticated: { code: "failed", text: "The server does not accept this Mac's sign-in." },
    missing: { code: "failed", text: "The server does not know this call any more." },
    conflict: { code: "failed", text: "The meeting or the call changed while it ran, so its answer was not used." },
    limit: { code: "limit", text: "The model or the server has no room for this call now." },
    unavailable: { code: "failed", text: "The model is not available where the call ran." },
    timeout: { code: "timeout", text: "The model did not answer in time." },
    cancelled: { code: "cancelled", text: "The model call was cancelled." },
    failed: { code: "failed", text: "The model call failed." },
    unknown: { code: "failed", text: "It is not known how the call ended, so its answer was not used." },
    expired: { code: "timeout", text: "The answer was not collected in time." },
} as const satisfies Record<Fault, Refusal>;

/** What the settings alone refuse, before any account or server is looked at. */
function settingsRefusal(settings: ResolvedModels, server: ModelPlace | undefined, id: ModelRuns): Refusal | undefined {
    const { runs, project } = settings;

    if (settings.access.value === "off") {
        return accessRefusal("off", settings, "");
    }

    if (id === "server" && !server) {
        const why = runs.unknown
            ? `Model calls are set to run on "${runs.unknown}", which this version does not know`
            : "Model calls are set to run on a server, and none is connected yet";
        return {
            code: "no-server",
            text: `${why}. To run them on this Mac: ${changeCommand("models.runs", "here", { from: runs.from, project })}`,
        };
    }

    return undefined;
}

function jobOf(request: VoiceNamesRequest, profile: Profile): Job | Refusal {
    const checked = voiceNamesRequest.safeParse(request);

    if (!checked.success) {
        const issue = checked.error.issues[0];
        return { code: "failed", text: `The task is not valid (${issue?.path.join(".")}): ${issue?.message}` };
    }

    if (request.voices.length === 0 || request.people.length === 0) {
        return { code: "failed", text: "The task names no voice or no person, so there is nothing to ask." };
    }

    const max = kindLimits["name-voices"].bytes;
    const bytes = Buffer.byteLength(request.system) + Buffer.byteLength(request.prompt);

    if (bytes > max) {
        return tooLong(bytes, max);
    }

    try {
        return nameVoicesJob(request, profile.id);
    } catch (error) {
        // JSON escapes can push a text over the limit that is under it as plain bytes.
        log.debug({ error, bytes }, "the model task does not fit the contract");
        return tooLong(bytes, max);
    }
}

function tooLong(bytes: number, max: number): Refusal {
    return { code: "limit", text: `The text is too long for one call: ${bytes} bytes, and the limit is ${max}.` };
}

/** One call from its first log line to its checked answer. The same steps run for this Mac and for a server. */
class LoggedRunner implements ModelRunner {
    constructor(
        readonly id: ModelRuns,
        private readonly settings: ResolvedModels,
        private readonly deps: ModelDoorDeps
    ) {}

    async run<T>(task: ModelTask<T>, scope: ModelScope): Promise<ModelOutcome<T>> {
        const started = performance.now();
        const { settings } = this;
        const store = this.deps.store ?? new MeetingStore();
        const facts: CallFacts = { sent: false };
        const project = scope.project ?? settings.project;
        const request: VoiceNamesRequest = {
            system: task.system,
            prompt: task.prompt,
            voices: [...task.voices],
            people: [...task.people],
            maxOutputTokens: task.maxOutputTokens,
        };
        const now = new Date();
        const first: ModelCall = {
            id: newCallId(now),
            at: now.toISOString(),
            task: task.kind,
            meeting: scope.meeting,
            ...(project ? { project } : {}),
            ...(scope.job ? { job: scope.job } : {}),
            runs: this.id,
            access: settings.access.value,
            log: settings.log.value,
            sent: false,
            voices: request.voices.length,
            people: request.people.length,
            outcome: { state: "started" },
            ...(settings.log.value === "full"
                ? { texts: { system: voiceNamesSystem(request), prompt: request.prompt } }
                : {}),
        };

        if (!store.read(scope.meeting)) {
            return {
                ok: false,
                code: "failed",
                text: `No meeting ${scope.meeting}, so the call has no log. Nothing was sent.`,
            };
        }

        try {
            writeModelCall(store, first);
        } catch (error) {
            log.warn({ error, meeting: scope.meeting }, "no model call without its log file");
            return {
                ok: false,
                code: "failed",
                text: `The log of the call cannot be written, so nothing was sent: ${errorMessage(error)}`,
            };
        }

        const answered = await this.answer(request, scope, facts);
        const checked = "refusal" in answered ? answered : checkedAnswer(task, answered);
        const { answer, account, model, tokens, costUsd, sent } = facts;
        const outcome: ModelCall["outcome"] =
            "refusal" in checked
                ? { state: "refused", ...checked.refusal }
                : { state: "ok", named: checked.named, dropped: checked.dropped };

        try {
            writeModelCall(store, {
                ...first,
                ...(account ? { account } : {}),
                ...(model ? { model } : {}),
                ...(tokens ? { tokens } : {}),
                ...(costUsd === undefined ? {} : { costUsd }),
                sent,
                ms: Math.round(performance.now() - started),
                outcome,
                ...(first.texts ? { texts: { ...first.texts, ...(answer === undefined ? {} : { answer }) } } : {}),
            });
        } catch (error) {
            log.warn({ error, meeting: scope.meeting, call: first.id }, "a model answer without its log is not used");
            return {
                ok: false,
                code: "failed",
                text: `The answer cannot be logged, so it is not used: ${errorMessage(error)}`,
                call: first.id,
            };
        }

        return "refusal" in checked
            ? { ok: false, ...checked.refusal, call: first.id }
            : { ok: true, value: checked.value, call: first.id };
    }

    private async answer(
        request: VoiceNamesRequest,
        scope: ModelScope,
        facts: CallFacts
    ): Promise<{ refusal: Refusal } | ReturnType<typeof namedVoices>> {
        const refused = settingsRefusal(this.settings, this.deps.server, this.id);

        if (refused) {
            return { refusal: refused };
        }

        const place = this.id === "server" && this.deps.server ? this.deps.server : this.here(facts);
        const job = jobOf(request, place.profile);

        if ("code" in job) {
            return { refusal: job };
        }

        // A host answers with the checked names only, so its account and tokens stay unknown here.
        facts.sent = this.id === "server";
        const raw: Result | Failure = await place.compute.run(job, {
            signal: scope.signal,
            deadlineMs: Date.now() + kindLimits["name-voices"].lifetime,
            onProgress: (seq) => log.debug({ seq, meeting: scope.meeting }, "model call moved on"),
        });

        if ("fault" in raw) {
            const interrupted = raw.fault === "cancelled" || raw.fault === "timeout";
            return { refusal: (interrupted ? undefined : facts.refusal) ?? FAULT_REFUSALS[raw.fault] };
        }

        const result = validateResult({ raw, submission: job.submission, profile: place.profile });

        if (result?.output.kind !== "name-voices") {
            return { refusal: FAULT_REFUSALS.invalid };
        }

        const names = namedVoices(result.output, request);

        if (this.id === "server") {
            facts.answer = SafeJSON.stringify(names, { strict: true });
        }

        return names;
    }

    private here(facts: CallFacts): ModelPlace {
        const { settings, deps } = this;
        const profile = nameVoicesProfile([settings.account.value, settings.name.value ?? null]);
        const accessNow = async () =>
            resolveModels({
                config: await (deps.config ?? new MeetingsConfigStore()).read(),
                ...(settings.project ? { project: settings.project } : {}),
            }).access.value;
        return {
            profile,
            compute: localCompute({
                worker: nameVoicesWorker({ profile, ask: accountAsk({ ...deps, settings, accessNow, facts }) }),
            }),
        };
    }
}

function checkedAnswer<T>(
    task: ModelTask<T>,
    answered: ReturnType<typeof namedVoices>
): { refusal: Refusal } | { value: T; named: number; dropped: number } {
    const value = task.answer.safeParse(answered);

    if (!value.success) {
        return { refusal: { code: "bad-answer", text: "The model's answer does not fit what the task asked for." } };
    }

    return {
        value: value.data,
        named: answered.names.filter((name) => name.person !== undefined).length,
        dropped: answered.dropped,
    };
}

/** Where a call can run. Both rows are the same runner, so a server changes where the worker sits and nothing else. */
export const modelRunners: Record<ModelRuns, (settings: ResolvedModels, deps?: ModelDoorDeps) => ModelRunner> = {
    here: (settings, deps = {}) => new LoggedRunner("here", settings, deps),
    server: (settings, deps = {}) => new LoggedRunner("server", settings, deps),
};

/** The door an engine step uses: the settings of the meeting's project decide whether, where and on what it asks. */
export async function askModel<T>(
    task: ModelTask<T>,
    scope: ModelScope,
    deps: ModelDoorDeps = {}
): Promise<ModelOutcome<T>> {
    const config = await (deps.config ?? new MeetingsConfigStore()).read();
    const settings = resolveModels({ config, ...(scope.project ? { project: scope.project } : {}) });
    return modelRunners[settings.runs.value](settings, deps).run(task, scope);
}
