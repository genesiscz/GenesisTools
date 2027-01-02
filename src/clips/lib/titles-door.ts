import { MODEL_ROLES } from "@genesiscz/utils/ai/catalog/roles";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { callLLMStructured } from "@genesiscz/utils/ai/core/call";
import { fromTaskDefault } from "@genesiscz/utils/ai/core/resolve";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { aiAccountsListCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { logger } from "@genesiscz/utils/logger";
import { APICallError, defaultSettingsMiddleware, NoObjectGeneratedError, RetryError, wrapLanguageModel } from "ai";
import { type ClipsAsk, openClipsUse, saveClipsAccount, savedTitleAccount } from "./ai-uses";
import { BadAnswerError, type TitleDoor } from "./titles";

export { savedTitleAccount };

const { log } = logger.scoped("clips-titles");

/**
 * The only door to a model for clips texts (the owner's decision D4): Claude Sonnet 5.6 at low effort, through a
 * Claude subscription that the person allowed for this kind of work. There is no API key to fall back to.
 */
export const TITLE_PROVIDER = "anthropic-sub";
export const TITLE_EFFORT = "low";
export const TITLE_MODEL = MODEL_ROLES.anthropic.clipTitles;
const APP = "clips";
const API_HOST = "api.anthropic.com";
/** Thinking is counted in it too; the answer itself is a few hundred tokens. */
const MAX_OUTPUT_TOKENS = 4_000;

export async function saveTitleAccount(account: string): Promise<void> {
    const store = await AiConfigStore.readOnly();
    await saveClipsAccount(subscriptionAccount(store, account, "--save-account").id);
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
            throw new Error(`The words go to ${API_HOST} only, not to ${url.host} (is ANTHROPIC_BASE_URL set?).`);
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

export type TitleAsk = Omit<ClipsAsk, "fetch">;

/** The account that a flag names, by id or name, checked to be a Claude subscription. */
async function namedAccount(flag: string): Promise<string> {
    return subscriptionAccount(await AiConfigStore.readOnly(), flag, "--account").id;
}

/** Asks for the account first, when nobody said yes yet. Each question to the model goes through the accounts of the yes. */
export async function openTitleDoor(ask: TitleAsk): Promise<TitleDoor> {
    const account = ask.account ? await namedAccount(ask.account) : null;
    const session = await openClipsUse({ ...ask, account, fetch: onlyAnthropic(fetch) });
    const door: TitleDoor = {
        provider: TITLE_PROVIDER,
        model: TITLE_MODEL,
        effort: TITLE_EFFORT,
        close: () => session.close().catch((error) => log.warn({ error }, "what was used could not be told")),
        async ask({ system, prompt, schema, signal }) {
            try {
                // The call lets the provider's error through as it is: the session needs it to try the next account.
                const reply = await session.call((resolved, usageTag) => {
                    door.model = resolved.model.id;
                    const language = (modelId: string) => {
                        const model = resolved.binding.language(modelId);

                        if (typeof model === "string") {
                            throw new Error("The Claude binding gave no model");
                        }

                        return atLowEffort(model as Parameters<typeof atLowEffort>[0]);
                    };
                    return callLLMStructured({
                        model: { ...resolved, binding: { ...resolved.binding, language } },
                        app: APP,
                        usageTag,
                        systemPrompt: system,
                        userPrompt: prompt,
                        schema,
                        maxTokens: MAX_OUTPUT_TOKENS,
                        // A full account answers 429 for hours; the session goes to the next one instead.
                        maxRetries: 0,
                        abortSignal: signal,
                    });
                });
                return { object: reply.object, costUsd: reply.costUsd ?? null };
            } catch (error) {
                if (NoObjectGeneratedError.isInstance(error)) {
                    throw new BadAnswerError("the answer does not have the asked shape");
                }

                const sentence = refusalSentence(error);
                log.warn({ error, sentence }, "the titles call failed");
                throw sentence ? new Error(sentence, { cause: error }) : error;
            }
        },
    };
    return door;
}
