import type { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { runWithAutoAccount } from "@genesiscz/utils/ai/core/auto-account";
import { callLLMStructured } from "@genesiscz/utils/ai/core/call";
import {
    allowedAutoAccounts,
    checkModelAccess,
    type ModelAccess,
    ModelAccessError,
    resolveAllowedTarget,
} from "@genesiscz/utils/ai/core/model-access";
import type { ResolvedBinding, ResolvedTarget } from "@genesiscz/utils/ai/core/types";
import type { AccountUsageSnapshot } from "@genesiscz/utils/ai/providers/account-features";
import {
    usageCacheReadTokens,
    usageCacheWriteTokens,
    usageInputNoCacheTokens,
} from "@genesiscz/utils/ask/usage-tokens";
import { errorMessage } from "@genesiscz/utils/error-message";
import { logger } from "@genesiscz/utils/logger";
import { redactSecretsInText } from "@genesiscz/utils/transclude/redact";
import { APICallError, type LanguageModelUsage, NoObjectGeneratedError, RetryError } from "ai";
import type { Fault } from "../compute/contract";
import { type ModelAsk, ModelAskError } from "../compute/model-ask";
import type { ModelCall } from "./call-log";
import { changeCommand, type ResolvedModels } from "./settings";
import type { ModelRefusal } from "./types";

const { log } = logger.scoped("meetings-models");
const APP = "meetings";

/** What the log file learns while the call runs. */
export interface CallFacts extends Partial<Pick<ModelCall, "account" | "model" | "tokens" | "costUsd">> {
    sent: boolean;
    /** The raw answer, or what the provider said instead of one. It is kept with the call's texts only. */
    answer?: string;
    refusal?: { code: ModelRefusal; text: string };
}

export interface AccountAskOptions {
    settings: ResolvedModels;
    /** The saved access at this moment: the second check runs on it, right before the call. */
    accessNow: () => Promise<ModelAccess>;
    facts: CallFacts;
    /** For tests: the AI config, the accounts' usage and the call itself. */
    accounts?: AiConfigStore;
    snapshots?: readonly AccountUsageSnapshot[];
    call?: typeof callLLMStructured;
}

/** The sentence of a policy refusal, with the command that changes it. */
export function accessRefusal(
    code: ModelAccessError["code"],
    settings: ResolvedModels,
    detail: string
): { code: ModelRefusal; text: string } {
    const { access, account, project } = settings;

    switch (code) {
        case "off": {
            const why = access.unknown
                ? `The saved access "${access.unknown}" is unknown to this version, so meetings ask no model`
                : "Models are off for meetings";
            return {
                code,
                text: `${why}. To allow subscription accounts: ${changeCommand("models.access", "subscriptions", { from: access.from, project })}`,
            };
        }
        case "not-subscription":
            return {
                code,
                text: `${detail} Meetings use only subscription accounts. To allow API accounts, which can cost money: ${changeCommand("models.access", "all", { from: access.from, project })}`,
            };
        case "no-account":
            return {
                code,
                text: `${detail} To pick another account: ${changeCommand("models.account", "auto", { from: account.from, project })}`,
            };
        default: {
            const never: never = code;
            return never;
        }
    }
}

const FAULTS = {
    off: "unavailable",
    "not-subscription": "unavailable",
    "no-account": "unavailable",
    "no-server": "unavailable",
    limit: "limit",
    timeout: "timeout",
    cancelled: "cancelled",
    "bad-answer": "invalid",
    failed: "failed",
} as const satisfies Record<ModelRefusal, Fault>;

/** The error behind the SDK's retries. */
function causeOf(error: unknown): unknown {
    return RetryError.isInstance(error) ? error.lastError : error;
}

/** What went wrong without the provider's words: they can quote the request, and this text is always logged and kept. */
function kindOfFailure(error: unknown): string {
    const cause = causeOf(error);
    const status = APICallError.isInstance(cause) ? cause.statusCode : undefined;
    return String(status ?? (cause instanceof Error ? cause.name : "unknown error"));
}

/** The provider's words, for the texts of the call: `models.log` decides whether those are kept. */
function providerWords(error: unknown): string | undefined {
    return error instanceof ModelAccessError
        ? undefined
        : redactSecretsInText(errorMessage(causeOf(error))).slice(0, 300);
}

function refusalOf(error: unknown, settings: ResolvedModels): { code: ModelRefusal; text: string } {
    if (error instanceof ModelAccessError) {
        return accessRefusal(error.code, settings, error.message);
    }

    if (NoObjectGeneratedError.isInstance(error)) {
        return { code: "bad-answer", text: "The model's answer does not have the asked shape." };
    }

    const kind = kindOfFailure(error);
    const where =
        settings.log.value === "full"
            ? "The log of the call keeps the provider's own words."
            : "The provider's own words were not kept, because models.log is off.";

    return kind === "429"
        ? { code: "limit", text: `The account has no room left in its plan (429). ${where}` }
        : { code: "failed", text: `The model call failed (${kind}). ${where}` };
}

function tokensOf(usage: LanguageModelUsage | undefined): ModelCall["tokens"] {
    if (!usage || (usage.inputTokens === undefined && usage.outputTokens === undefined)) {
        return undefined;
    }

    return {
        input: usageInputNoCacheTokens(usage),
        output: usage.outputTokens ?? 0,
        cacheRead: usageCacheReadTokens(usage),
        cacheWrite: usageCacheWriteTokens(usage),
    };
}

/** The account and model the next call would try first. It reads no credential and sends nothing. */
export async function firstTarget(
    options: Pick<AccountAskOptions, "settings" | "accounts" | "snapshots">
): Promise<{ target: ResolvedTarget } | { refusal: { code: ModelRefusal; text: string } }> {
    const { settings, accounts: store, snapshots } = options;
    const model = settings.name.value;
    const common = { access: settings.access.value, ...(model ? { model } : {}), ...(store ? { store } : {}) };

    try {
        if (settings.account.value !== "auto") {
            return { target: await resolveAllowedTarget({ ...common, app: APP, account: settings.account.value }) };
        }

        const [first] = await allowedAutoAccounts({ ...common, ...(snapshots ? { snapshots } : {}) });
        return { target: first!.target };
    } catch (error) {
        return { refusal: refusalOf(error, settings) };
    }
}

/** Asks the owner's own accounts. The policy is checked before a credential is read, and again right before the call. */
export function accountAsk(options: AccountAskOptions): (request: ModelAsk) => Promise<unknown> {
    const { settings, facts, accessNow, accounts: store } = options;
    const access = settings.access.value;
    const model = settings.name.value;
    const callModel = options.call ?? callLLMStructured;

    const askOne = async (resolved: ResolvedBinding, request: ModelAsk, maxRetries: number) => {
        const now = await accessNow();
        checkModelAccess(resolved, access);
        checkModelAccess(resolved, now);
        request.signal.throwIfAborted();
        const { account } = resolved;
        facts.account = { id: account.id, provider: account.provider, billing: account.billing.mode };
        facts.model = resolved.model.id;
        facts.sent = true;

        try {
            const reply = await callModel({
                model: resolved,
                app: APP,
                systemPrompt: request.system,
                userPrompt: request.prompt,
                schema: request.schema,
                maxTokens: request.maxOutputTokens,
                maxRetries,
                abortSignal: request.signal,
            });
            facts.answer = reply.content;
            facts.tokens = tokensOf(reply.usage);
            facts.costUsd = reply.costUsd;
            return reply.object;
        } catch (error) {
            if (NoObjectGeneratedError.isInstance(error)) {
                facts.answer = error.text;
                facts.tokens = tokensOf(error.usage);
            }

            throw error;
        }
    };

    const ask = async (request: ModelAsk) => {
        const common = { access, ...(model ? { model } : {}), ...(store ? { store } : {}) };

        if (settings.account.value === "auto") {
            const candidates = await allowedAutoAccounts({
                ...common,
                ...(options.snapshots ? { snapshots: options.snapshots } : {}),
            });
            // No SDK retries: a full account answers 429 for hours, and the next account is the better retry.
            return runWithAutoAccount({
                candidates,
                app: APP,
                run: (resolved) => askOne(resolved, request, 0),
                refusalText: kindOfFailure,
            });
        }

        const target = await resolveAllowedTarget({ ...common, app: APP, account: settings.account.value });
        request.signal.throwIfAborted();
        const binding = await target.plugin.bind({ account: target.account });

        try {
            return await askOne({ ...target, binding }, request, 1);
        } finally {
            binding.dispose?.();
        }
    };

    return async (request) => {
        try {
            return await ask(request);
        } catch (error) {
            // An abort is the caller's or the deadline's: the compute layer knows which.
            request.signal.throwIfAborted();
            const refusal = refusalOf(error, settings);
            log.warn({ code: refusal.code, text: refusal.text }, "a meetings model call gave no answer");
            facts.refusal = refusal;
            facts.answer ??= providerWords(error);
            throw new ModelAskError(FAULTS[refusal.code], refusal.text);
        }
    };
}
