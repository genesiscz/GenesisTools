import { MODEL_ROLES } from "@genesiscz/utils/ai/catalog/roles";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { callLLMStructured } from "@genesiscz/utils/ai/core/call";
import { resolveAllowedTarget } from "@genesiscz/utils/ai/core/model-access";
import { fromTaskDefault } from "@genesiscz/utils/ai/core/resolve";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { aiAccountsListCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";
import { APICallError, defaultSettingsMiddleware, NoObjectGeneratedError, RetryError, wrapLanguageModel } from "ai";
import { BadAnswerError, type TitleDoor } from "./titles";

const { log } = logger.scoped("clips-titles");

/**
 * The only door to a model for clips titles (the owner's decision D4): Claude Sonnet 5.6 at low effort, through one
 * Claude subscription account. There is no second account, provider or API key to fall back to.
 */
export const TITLE_PROVIDER = "anthropic-sub";
export const TITLE_EFFORT = "low";
export const TITLE_MODEL = MODEL_ROLES.anthropic.clipTitles;
const APP = "clips";
const API_HOST = "api.anthropic.com";
/** Thinking is counted in it too; the answer itself is a few hundred tokens. */
const MAX_OUTPUT_TOKENS = 4_000;

const storage = new Storage(APP);

export async function savedTitleAccount(): Promise<string | null> {
    return (await storage.getConfigValue<string>("titlesAccount")) ?? null;
}

export async function saveTitleAccount(account: string): Promise<void> {
    const store = await AiConfigStore.readOnly();
    subscriptionAccount(store, account, "--save-account");
    await storage.setConfigValue("titlesAccount", account);
}

const nameOne = () =>
    `Name a Claude subscription account: ${toolCommand("clips titles <clip> --save-account <name>")} (${aiAccountsListCommand()}).`;

function subscriptionAccount(store: AiConfigStore, selector: string, from: string): AccountEntry {
    const account = store.account(selector) ?? store.accounts().find((entry) => entry.name === selector);

    if (!account) {
        throw new Error(`${from} names an account that does not exist. ${nameOne()}`);
    }

    if (account.provider !== TITLE_PROVIDER || account.billing.mode !== "subscription") {
        throw new Error(
            `${from} names an account that is not a Claude subscription. Titles never use an API key or another provider. ${nameOne()}`
        );
    }

    return account;
}

/** The account: the clips setting, else what the shared AI config names for clips, else for claude. */
export function titleAccount(
    store: AiConfigStore,
    named: { flag?: string | null; setting?: string | null }
): AccountEntry {
    if (named.flag) {
        return subscriptionAccount(store, named.flag, "--account");
    }

    if (named.setting) {
        return subscriptionAccount(store, named.setting, "The clips setting");
    }

    const config = store.data();

    for (const app of [APP, "claude"]) {
        const rung = config.defaults.app?.[app]?.chat;
        const via = `defaults.app.${app}.chat`;
        const id = rung?.model ? fromTaskDefault(rung, config, via).accountId : undefined;

        if (id) {
            return subscriptionAccount(store, id, via);
        }
    }

    throw new Error(`No account is named for clips titles. ${nameOne()}`);
}

/** Refuses every host but Anthropic's, so no environment variable can send the words and the token elsewhere. */
export function onlyAnthropic(base: typeof fetch): typeof fetch {
    const guarded = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(input instanceof Request ? input.url : input);

        if (url.protocol !== "https:" || url.hostname !== API_HOST) {
            throw new Error(`Titles go to ${API_HOST} only, not to ${url.host} (is ANTHROPIC_BASE_URL set?).`);
        }

        return base(input, init);
    };
    return Object.assign(guarded, { preconnect: base.preconnect });
}

/** The same model, with low reasoning effort on every request. */
export function atLowEffort(model: Parameters<typeof wrapLanguageModel>[0]["model"]) {
    return wrapLanguageModel({
        model,
        middleware: defaultSettingsMiddleware({
            settings: { providerOptions: { anthropic: { effort: TITLE_EFFORT } } },
        }),
    });
}

/** A refusal as a sentence for the person. The provider's words stay out: they can quote the request. */
export function refusalSentence(error: unknown): string | null {
    const cause = RetryError.isInstance(error) ? error.lastError : error;
    const status = APICallError.isInstance(cause) ? cause.statusCode : undefined;

    if (status === 429) {
        return `The Claude account has reached the limit of its plan (429). Try again after it resets, or name another subscription account. ${nameOne()}`;
    }

    if (status === 401 || status === 403) {
        return `The Claude account was refused (${status}). Log it in again: ${toolCommand("ai accounts login claude")}`;
    }

    return status === undefined ? null : `The model call failed (HTTP ${status}).`;
}

export async function openTitleDoor(options: { account?: string | null } = {}): Promise<TitleDoor> {
    const store = await AiConfigStore.readOnly();
    const account = titleAccount(store, { flag: options.account, setting: await savedTitleAccount() });
    const target = await resolveAllowedTarget({
        access: "subscriptions",
        app: APP,
        account: account.id,
        model: TITLE_MODEL,
        store,
    });

    if (target.plugin.id !== TITLE_PROVIDER) {
        throw new Error(`Titles use a Claude subscription only, and the account resolves to ${target.plugin.id}.`);
    }

    return {
        provider: target.plugin.id,
        model: target.model.id,
        effort: TITLE_EFFORT,
        async ask({ system, prompt, schema, signal }) {
            const binding = await target.plugin.bind({ account: target.account, fetch: onlyAnthropic(fetch) });

            try {
                const language = (modelId: string) => {
                    const model = binding.language(modelId);

                    if (typeof model === "string") {
                        throw new Error("The Claude binding gave no model");
                    }

                    return atLowEffort(model as Parameters<typeof atLowEffort>[0]);
                };
                const reply = await callLLMStructured({
                    model: { ...target, binding: { ...binding, language } },
                    app: APP,
                    systemPrompt: system,
                    userPrompt: prompt,
                    schema,
                    maxTokens: MAX_OUTPUT_TOKENS,
                    // A full account answers 429 for hours, and there is no other one to try.
                    maxRetries: 0,
                    abortSignal: signal,
                });
                return { object: reply.object, costUsd: reply.costUsd ?? null };
            } catch (error) {
                if (NoObjectGeneratedError.isInstance(error)) {
                    throw new BadAnswerError("the answer does not have the asked shape");
                }

                const sentence = refusalSentence(error);
                log.warn({ error, sentence }, "the titles call failed");
                throw sentence ? new Error(sentence, { cause: error }) : error;
            } finally {
                binding.dispose?.();
            }
        },
    };
}
