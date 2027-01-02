/**
 * An AI account of the owner, called directly. With none named, the AI account question asks him once for each integration
 * which subscription may read, and nothing is sent before his yes.
 */
import { randomBytes } from "node:crypto";
import { MODEL_ROLES } from "@genesiscz/utils/ai/catalog/roles";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { AiUseStopped, openAiUse } from "@genesiscz/utils/ai/consent/open";
import type { AiUse } from "@genesiscz/utils/ai/consent/types";
import { callLLMStructured } from "@genesiscz/utils/ai/core/call";
import { isSubscriptionTarget, ModelAccessError, resolveAllowedTarget } from "@genesiscz/utils/ai/core/model-access";
import type { ResolvedBinding } from "@genesiscz/utils/ai/core/types";
import { OPENAI_FAMILY_MODELS } from "@genesiscz/utils/ai/openai/sub-models-static";
import type { UsageTag } from "@genesiscz/utils/ai/usage/types";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { errorMessage } from "@genesiscz/utils/error-message";
import { logger } from "@genesiscz/utils/logger";
import {
    type JudgeAsk,
    type JudgeReply,
    type JudgeStopped,
    judgeReplySchema,
} from "@genesiscz/utils/work/integrations/judge";
import type { ReaderOption } from "@genesiscz/utils/work/integrations/shapes";
import { NoObjectGeneratedError } from "ai";
import { COSTS_MONEY, READER_APP, type ReaderKind, type ReaderOf, stopped, withoutKey } from "./kind";

/** The subscriptions that the question offers, best first, with the model for each. */
const OFFERS: AiUse["offers"] = [
    { provider: "anthropic-sub", model: MODEL_ROLES.anthropic.workIntake, modelTitle: "Claude Sonnet 5.6" },
    { provider: "openai-sub", model: OPENAI_FAMILY_MODELS.astra, modelTitle: "GPT-6.3 Astra" },
    { provider: "grok-sub", model: MODEL_ROLES.xai.default, modelTitle: "Grok" },
];
/** Thinking counts in it too. A page has at most 25 lines, and most of them are no task. */
const MAX_OUTPUT_TOKENS = 6_000;
const REASON_MAX = 200;

/** The next request would pass the limit of the day, so it is not sent. */
class DayIsSpent extends Error {}

/** Where a test puts an invented account, yes and model. */
export interface AccountDeps {
    openUse: typeof openAiUse;
    call: typeof callLLMStructured;
    target: typeof resolveAllowedTarget;
    accounts(): Promise<readonly { id: string; name: string; provider: string }[]>;
}

const live: AccountDeps = {
    openUse: openAiUse,
    call: callLLMStructured,
    target: resolveAllowedTarget,
    accounts: async () => (await AiConfigStore.readOnly()).accounts().filter(({ enabled }) => enabled),
};

const modelFor = (provider: string) => OFFERS.find((offer) => offer.provider === provider)?.model;

/** What the usage ledger and the account question say about one read of an integration. */
const readUse = (integration: string) => `read-${integration}`;
const aboutOf = ({ does, lines }: JudgeAsk) =>
    `It ${does}, and files them in triage. This read has ${lines.length} ${lines.length === 1 ? "row" : "rows"}.`;

export function accountReader(deps: Partial<AccountDeps> = {}): ReaderKind<"account"> {
    const { openUse, call, target, accounts } = { ...live, ...deps };

    /** The named account, refused before a credential is read when it costs money and the owner did not say so. */
    const named = async ({ account, model, paid }: ReaderOf<"account">) => {
        const provider = (await accounts()).find(({ id }) => id === account)?.provider;
        const chosen = model ?? (provider === undefined ? undefined : modelFor(provider));
        return target({
            access: paid ? "all" : "subscriptions",
            app: READER_APP,
            ...(account !== undefined ? { account } : {}),
            ...(chosen !== undefined ? { model: chosen } : {}),
        });
    };

    const read = async (model: ResolvedBinding, { system, prompt, signal }: JudgeAsk, usageTag?: UsageTag) => {
        const { object } = await call({
            systemPrompt: system,
            userPrompt: prompt,
            schema: judgeReplySchema,
            app: READER_APP,
            maxTokens: MAX_OUTPUT_TOKENS,
            maxRetries: 0,
            abortSignal: signal,
            model,
            ...(usageTag !== undefined ? { usageTag } : {}),
        });
        return object;
    };

    /** `sending` is called right before a request goes out. */
    const byNamed = async (reader: ReaderOf<"account">, ask: JudgeAsk, sending: () => void) => {
        const found = await named(reader);
        ask.signal.throwIfAborted();
        const binding = await found.plugin.bind({ account: found.account });
        // Naming the account was the yes, so there is no question and no session that would tag the tokens.
        const tag: UsageTag = {
            use: readUse(ask.integration),
            run: randomBytes(6).toString("hex"),
            about: aboutOf(ask),
        };

        try {
            sending();
            return await read({ ...found, binding }, ask, tag);
        } finally {
            binding.dispose?.();
        }
    };

    const byQuestion = async (ask: JudgeAsk, sending: () => void) => {
        const { integration, label, system, prompt, signal } = ask;
        const session = await openUse(
            {
                // One yes for each integration: who may read his chats may not read his mail by that.
                use: {
                    tool: READER_APP,
                    toolTitle: "Work",
                    use: readUse(integration),
                    title: `Read ${label} and find your tasks`,
                    offers: OFFERS,
                },
                about: aboutOf(ask),
                counted: Math.ceil((system.length + prompt.length) / 4) + MAX_OUTPUT_TOKENS / 4,
                asker: "background",
            },
            { signal }
        );
        // Not closed on purpose, like the reply check: closing tells "this used your account" after each read.
        return session.call<JudgeReply>((model, usageTag) => {
            sending();
            return read(model, ask, usageTag);
        });
    };

    return {
        async problem(reader) {
            if (reader.account === undefined && reader.model === undefined) {
                return null;
            }

            try {
                await named(reader);
                return null;
            } catch (error) {
                return error instanceof ModelAccessError && error.code === "not-subscription"
                    ? COSTS_MONEY
                    : errorMessage(error);
            }
        },

        async ask(reader, ask) {
            const asks = reader.account === undefined && reader.model === undefined;
            // A wait can begin after a request, such as the limit that the last account hits with it.
            let sent = false;
            const sending = () => {
                // The first request is counted before the call. One on the next account is one more.
                if (sent && !ask.another()) {
                    throw new DayIsSpent();
                }

                sent = true;
            };
            const waits = (reason: string, fix: JudgeStopped["fix"] = null): JudgeStopped => ({
                ...stopped("waits", `The model waits: ${reason}`, fix),
                ...(sent ? { sent: true } : {}),
            });

            try {
                return {
                    ok: true,
                    reply: await (asks ? byQuestion(ask, sending) : byNamed(reader, ask, sending)),
                };
            } catch (error) {
                if (error instanceof AiUseStopped) {
                    return waits(error.message, FIX[error.code] ?? null);
                }

                if (error instanceof DayIsSpent) {
                    return waits("it read as often as you allow in a day. It goes on tomorrow.");
                }

                if (error instanceof ModelAccessError) {
                    return waits(error.code === "not-subscription" ? COSTS_MONEY : error.message);
                }

                const noKey = withoutKey(error, ask.integration);

                if (noKey !== null) {
                    return noKey;
                }

                return NoObjectGeneratedError.isInstance(error)
                    ? stopped("unreadable", "The model did not answer: its answer does not read")
                    : stopped("failed", `The model did not answer: ${errorMessage(error).slice(0, REASON_MAX)}`);
            }
        },

        async options() {
            const question: ReaderOption = {
                reader: { by: "account" },
                title: "Ask me which subscription",
                costs: "plan",
                note: "A window asks once, before the first read.",
            };
            const found = await Promise.all(
                (await accounts()).map(async ({ id, name, provider }): Promise<ReaderOption | null> => {
                    const model = modelFor(provider);

                    try {
                        const at = await target({
                            access: "all",
                            app: READER_APP,
                            account: id,
                            ...(model !== undefined ? { model } : {}),
                        });

                        // The proxy has a reader of its own, which looks through to the account behind it.
                        if (at.plugin.kind === "gateway" || !at.plugin.capabilities.has("chat")) {
                            return null;
                        }

                        const title = `${name}, ${at.model.id}`;
                        const plan = isSubscriptionTarget(at);
                        return {
                            reader: { by: "account", account: id, model: at.model.id, ...(plan ? {} : { paid: true }) },
                            title,
                            costs: plan ? "plan" : at.plugin.kind === "local" ? "nothing" : "money",
                            note: null,
                        };
                    } catch (error) {
                        // An account that has no chat model cannot read.
                        logger.debug({ error, account: id }, "work intake: this account is not offered as a reader");
                        return null;
                    }
                })
            );
            return [question, ...found.filter((option) => option !== null)];
        },
    };
}

const said = toolCommand("ai", "consent", "list");
const FIX: Partial<Record<AiUseStopped["code"], { command: string; sentence: string }>> = {
    refused: { command: said, sentence: "You said not now. It asks again tomorrow." },
    waiting: { command: said, sentence: "Answer the question about the AI account in the window of GenesisTools." },
    "no-account": {
        command: toolCommand("ai", "config", "account", "list"),
        sentence: "Add a subscription, or choose another reader for this integration.",
    },
};
