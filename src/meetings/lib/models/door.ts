import { catalogKeysFor } from "@genesiscz/utils/ai/catalog/keys";
import { effectivePricing } from "@genesiscz/utils/ai/catalog/pricing-rules";
import { byId } from "@genesiscz/utils/ai/catalog/static";
import type { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { estimateLlmCallCostUsd } from "@genesiscz/utils/ai/llm-cost";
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
    type Profile,
    type Result,
    validateResult,
} from "../compute/contract";
import { localCompute } from "../compute/local";
import { type AccountAskOptions, accessRefusal, accountAsk, type CallFacts, firstTarget } from "./account-ask";
import { type ModelCall, newCallId, writeModelCall } from "./call-log";
import { changeCommand, type ResolvedModels, resolveModels } from "./settings";
import type { ModelOutcome, ModelRefusal, ModelRunner, ModelScope, ModelTask, TaskPlan, TaskText } from "./types";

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
    invalid: { code: "bad-answer", text: "The model's answer does not fit what the task asked for." },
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

/** What the question itself refuses: nothing to ask, or a text too long for its kind. */
function taskRefusal(text: TaskText, plan: TaskPlan<unknown>): Refusal | undefined {
    if (plan.problem) {
        return { code: "failed", text: plan.problem };
    }

    const bytes = Buffer.byteLength(text.system) + Buffer.byteLength(text.prompt);
    return bytes > plan.maxBytes ? tooLong(bytes, plan.maxBytes) : undefined;
}

function jobOf(text: TaskText, plan: TaskPlan<unknown>, profile: Profile): Job | Refusal {
    const refused = taskRefusal(text, plan);

    if (refused) {
        return refused;
    }

    try {
        return plan.job(profile.id);
    } catch (error) {
        // JSON escapes can push a text over the limit that is under it as plain bytes.
        const bytes = Buffer.byteLength(text.system) + Buffer.byteLength(text.prompt);
        log.debug({ error, bytes }, "the model task does not fit the contract");
        return tooLong(bytes, plan.maxBytes);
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
        const text: TaskText = {
            system: task.system,
            prompt: task.prompt,
            maxOutputTokens: task.maxOutputTokens,
        };
        const plan = task.plan(text);
        const now = new Date();
        const first: ModelCall = {
            id: newCallId(now),
            at: now.toISOString(),
            meeting: scope.meeting,
            ...(project ? { project } : {}),
            ...(scope.job ? { job: scope.job } : {}),
            runs: this.id,
            access: settings.access.value,
            log: settings.log.value,
            sent: false,
            ...plan.facts,
            outcome: { state: "started" },
            ...(settings.log.value === "full" ? { texts: { system: plan.system, prompt: text.prompt } } : {}),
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

        const answered = await this.answer({ text, plan, scope, facts });
        const { answer, account, model, tokens, costUsd, sent } = facts;
        const { outcome: _started, ...begun } = first;
        const ended: ModelCall =
            "refusal" in answered
                ? { ...first, outcome: { state: "refused", ...answered.refusal } }
                : { ...begun, ...answered.log };

        try {
            writeModelCall(store, {
                ...ended,
                ...(account ? { account } : {}),
                ...(model ? { model } : {}),
                ...(tokens ? { tokens } : {}),
                ...(costUsd === undefined ? {} : { costUsd }),
                sent,
                ms: Math.round(performance.now() - started),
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

        return "refusal" in answered
            ? { ok: false, ...answered.refusal, call: first.id }
            : { ok: true, value: answered.value, call: first.id };
    }

    private async answer<T>(input: {
        text: TaskText;
        plan: TaskPlan<T>;
        scope: ModelScope;
        facts: CallFacts;
    }): Promise<{ refusal: Refusal } | NonNullable<ReturnType<TaskPlan<T>["read"]>>> {
        const { text, plan, scope, facts } = input;
        const refused = settingsRefusal(this.settings, this.deps.server, this.id);

        if (refused) {
            return { refusal: refused };
        }

        const place = this.id === "server" && this.deps.server ? this.deps.server : this.here(plan, facts);
        const job = jobOf(text, plan, place.profile);

        if ("code" in job) {
            return { refusal: job };
        }

        // A host answers with the checked names only, so its account and tokens stay unknown here.
        facts.sent = this.id === "server";
        const raw: Result | Failure = await place.compute.run(job, {
            signal: scope.signal,
            deadlineMs: Date.now() + plan.lifetimeMs,
            onProgress: (seq) => log.debug({ seq, meeting: scope.meeting }, "model call moved on"),
        });

        if ("fault" in raw) {
            const interrupted = raw.fault === "cancelled" || raw.fault === "timeout";
            return { refusal: (interrupted ? undefined : facts.refusal) ?? FAULT_REFUSALS[raw.fault] };
        }

        const result = validateResult({ raw, submission: job.submission, profile: place.profile });

        const read = result && plan.read(result.output);

        if (!read) {
            return { refusal: FAULT_REFUSALS.invalid };
        }

        if (this.id === "server") {
            facts.answer = SafeJSON.stringify(read.value, { strict: true });
        }

        return read;
    }

    private here(plan: TaskPlan<unknown>, facts: CallFacts): ModelPlace {
        const { settings, deps } = this;
        const profile = plan.profile([settings.account.value, settings.name.value ?? null]);
        const accessNow = async () =>
            resolveModels({
                config: await (deps.config ?? new MeetingsConfigStore()).read(),
                ...(settings.project ? { project: settings.project } : {}),
            }).access.value;
        return {
            profile,
            compute: localCompute({
                worker: plan.worker({ profile, ask: accountAsk({ ...deps, settings, accessNow, facts }) }),
            }),
        };
    }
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

/**
 * The input a preview counts: high on purpose, since a person agrees to a price by it. A real call of 30 short lines
 * took 1.9 characters per token with its answer schema, and four per token had shown half of that.
 */
const CHARS_PER_TOKEN = 2;
const SCHEMA_TOKENS = 500;

/** What a call would send and cost at most, before it is made. */
export interface ModelCallPreview {
    runs: ModelRuns;
    /** Absent for a server, which picks its own, and when the call would be refused. */
    account?: { id: string; name: string; provider: string; billing: string };
    model?: string;
    tokens: { inputMax: number; answerMax: number };
    /** The list price of these tokens. Absent for a model with no known price. */
    maxListPriceUsd?: number;
    /** Why the call would not be made as the settings are now. */
    refusal?: { code: ModelRefusal; text: string };
}

function listPrice(provider: string, model: string, tokens: ModelCallPreview["tokens"]): number | undefined {
    const pricing = catalogKeysFor(provider)
        .map((key) => byId(model, key)?.pricing)
        .find((found) => found !== undefined);
    const usd = estimateLlmCallCostUsd({
        pricing: pricing && effectivePricing(pricing, { at: new Date(), contextTokens: tokens.inputMax }),
        inputTokens: tokens.inputMax,
        outputTokens: tokens.answerMax,
    });
    return usd ?? undefined;
}

/** The answer of `askModel`'s settings and accounts for this task, without the call: no credential, no log file. */
export async function previewModel(
    task: ModelTask<unknown>,
    scope: Pick<ModelScope, "project">,
    deps: ModelDoorDeps = {}
): Promise<ModelCallPreview> {
    const config = await (deps.config ?? new MeetingsConfigStore()).read();
    const settings = resolveModels({ config, ...(scope.project ? { project: scope.project } : {}) });
    const plan = task.plan({ system: task.system, prompt: task.prompt, maxOutputTokens: task.maxOutputTokens });
    const chars = plan.system.length + task.prompt.length;
    const tokens = { inputMax: SCHEMA_TOKENS + Math.ceil(chars / CHARS_PER_TOKEN), answerMax: task.maxOutputTokens };
    const runs = settings.runs.value;
    const refusal = settingsRefusal(settings, deps.server, runs) ?? taskRefusal(task, plan);

    if (refusal || runs === "server") {
        return { runs, tokens, ...(refusal ? { refusal } : {}) };
    }

    const first = await firstTarget({ ...deps, settings });

    if ("refusal" in first) {
        return { runs, tokens, refusal: first.refusal };
    }

    const { account, model } = first.target;
    const price = listPrice(account.provider, model.id, tokens);
    return {
        runs,
        account: { id: account.id, name: account.name, provider: account.provider, billing: account.billing.mode },
        model: model.id,
        tokens,
        ...(price === undefined ? {} : { maxListPriceUsd: price }),
    };
}
