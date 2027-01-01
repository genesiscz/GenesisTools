/**
 * One structured call for a tool: on the model that the owner set as the default of this tool, else on the accounts that
 * he says yes to in the AI account question. An account that bills per call is refused before anything is sent.
 */
import { randomUUID } from "node:crypto";
import { aiConfigDefaultSetCommand, aiConsentListCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { logger } from "@genesiscz/utils/logger";
import type { z } from "zod";
import { AiConfigStore } from "../config/AiConfigStore";
import { callLLMStructured } from "../core/call";
import { isSubscriptionTarget } from "../core/model-access";
import { resolveModelTarget } from "../core/resolve";
import type { ResolvedBinding } from "../core/types";
import type { UsageTag } from "../usage/types";
import { usageTagOf } from "./facts";
import { AiUseStopped, openAiUse } from "./open";
import { startedHere } from "./started-here";
import type { AiUse, Sends, StartedBy } from "./types";

/** No account may answer now, and how the owner repairs it. */
export class AccountRefusal extends Error {
    constructor(
        message: string,
        readonly fix: string
    ) {
        super(message);
        this.name = "AccountRefusal";
    }
}

/** An answer of a few sentences, for the guess that the question shows. */
const ANSWER_TOKENS = 500;

export interface ModelAsk<T> {
    /** What the question says, and the tool whose default model is looked up. */
    use: AiUse;
    /** One plain sentence about this case, for the question and for the log of the AI runs. */
    purpose: string;
    /** What the prompt is made of. */
    sources: Sends["sources"];
    /** The work items it is about, for the same log. */
    items?: readonly string[];
    /** The page it came from. Absent: this process knows who started it. */
    startedBy?: StartedBy;
    system: string;
    prompt: string;
    schema: z.ZodType<T>;
    signal?: AbortSignal;
    /** Tests supply their own. */
    store?: AiConfigStore;
    call?: typeof callLLMStructured;
    openUse?: typeof openAiUse;
}

export async function askModel<T>(ask: ModelAsk<T>): Promise<{ object: T; by: string }> {
    const { use, purpose, items, signal } = ask;
    const facts = {
        use,
        purpose,
        startedBy: ask.startedBy ?? startedHere(),
        sends: { sources: ask.sources, text: `${ask.system}\n\n${ask.prompt}` },
    };
    const store = ask.store ?? (await AiConfigStore.readOnly());
    const call = ask.call ?? callLLMStructured;
    const setDefault = `Name a model: ${aiConfigDefaultSetCommand("chat")} --app ${use.tool}`;
    const send = async (model: ResolvedBinding, tag: UsageTag): Promise<T> => {
        const { object } = await call({
            systemPrompt: ask.system,
            userPrompt: ask.prompt,
            schema: ask.schema,
            app: use.tool,
            maxRetries: 0,
            model,
            usageTag: { ...tag, ...(items ? { items } : {}) },
            ...(signal ? { abortSignal: signal } : {}),
        });
        return ask.schema.parse(object);
    };

    if (store.data().defaults.app?.[use.tool]?.chat !== undefined) {
        // Resolved once: the account that is checked is the account that is asked.
        const target = await resolveModelTarget(undefined, { app: use.tool, task: "chat", store });

        if (!isSubscriptionTarget(target)) {
            throw new AccountRefusal(
                `The ${use.tool} model is on the account "${target.account.name}", which bills per call.`,
                setDefault
            );
        }

        const binding = await target.plugin.bind({ account: target.account });

        try {
            const object = await send({ ...target, binding }, usageTagOf(facts, randomUUID()));
            return { object, by: `${target.account.name}, ${target.model.id}` };
        } finally {
            await binding.dispose?.();
        }
    }

    try {
        const counted = Math.ceil((ask.system.length + ask.prompt.length) / 4) + ANSWER_TOKENS;
        const session = await (ask.openUse ?? openAiUse)({ ...facts, counted }, { signal });
        const answer = await session.call(async (model, tag) => ({
            object: await send(model, tag),
            by: `${model.account.name}, ${model.model.id}`,
        }));

        try {
            await session.close();
        } catch (error) {
            logger.warn({ error, tool: use.tool, use: use.use }, "the use of the account could not be told");
        }

        return answer;
    } catch (error) {
        if (error instanceof AiUseStopped) {
            throw new AccountRefusal(error.message, fixOf(error, setDefault));
        }

        throw error;
    }
}

function fixOf({ code }: AiUseStopped, setDefault: string): string {
    switch (code) {
        case "waiting":
            return "Answer the question about the AI account in the window of GenesisTools, then try again.";
        case "refused":
        case "limit":
            return `See what you allowed: ${aiConsentListCommand()}`;
        case "no-person":
        case "no-account":
            return setDefault;
    }
}
