/**
 * One structured call on a subscription account: the app's own default binding when the owner set one, else the
 * account with the most room. A caller that must never spend money asks for `subscriptionOnly`, and then a default
 * that bills per call is refused before anything is sent.
 */
import { aiConfigDefaultSetCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import type { z } from "zod";
import { AiConfigStore } from "../config/AiConfigStore";
import type { UsageTag } from "../usage/types";
import { autoAccountCandidates, runWithAutoAccount } from "./auto-account";
import { callLLMStructured } from "./call";
import { resolveModelTarget } from "./resolve";

export class NoSubscriptionAccount extends Error {
    constructor(
        message: string,
        /** The command that repairs it. */
        readonly fix: string
    ) {
        super(message);
        this.name = "NoSubscriptionAccount";
    }
}

export interface SubscriptionCall<T> {
    app: string;
    system: string;
    prompt: string;
    schema: z.ZodType<T>;
    signal?: AbortSignal;
    subscriptionOnly?: boolean;
    /** What the call is for, in the log of the AI runs. */
    usageTag?: UsageTag;
    /** Tests supply their own. */
    store?: AiConfigStore;
    call?: typeof callLLMStructured;
}

export async function askSubscriptionModel<T>(ask: SubscriptionCall<T>): Promise<{ object: T; by: string }> {
    const store = ask.store ?? (await AiConfigStore.readOnly());
    const call = ask.call ?? callLLMStructured;
    const request = {
        systemPrompt: ask.system,
        userPrompt: ask.prompt,
        schema: ask.schema,
        app: ask.app,
        task: "chat" as const,
        ...(ask.signal ? { abortSignal: ask.signal } : {}),
        ...(ask.usageTag ? { usageTag: ask.usageTag } : {}),
    };
    const fix = `Name one: ${aiConfigDefaultSetCommand("chat")} --app ${ask.app}`;

    if (store.data().defaults.app?.[ask.app]?.chat !== undefined) {
        // Resolved once: the account that is checked is the account that is asked.
        const target = await resolveModelTarget(undefined, { app: ask.app, task: "chat", store });

        if (ask.subscriptionOnly && target.account.billing.mode !== "subscription") {
            throw new NoSubscriptionAccount(
                `The ${ask.app} model is on the account "${target.account.name}", which bills per call.`,
                fix
            );
        }

        const binding = await target.plugin.bind({ account: target.account });

        try {
            const { object } = await call({ ...request, model: { ...target, binding } });
            return { object: ask.schema.parse(object), by: `the model that you set for ${ask.app}` };
        } finally {
            await binding.dispose?.();
        }
    }

    const candidates = await autoAccountCandidates({ task: "chat", store });

    if (candidates.length === 0) {
        throw new NoSubscriptionAccount("No subscription account can answer.", fix);
    }

    return runWithAutoAccount({
        candidates,
        app: ask.app,
        run: async (model) => {
            const { object } = await call({ ...request, model, maxRetries: 0 });
            const used = candidates.find(({ target }) => target.account.id === model.account.id);
            const by = used === undefined ? model.account.name : `${used.target.account.name}, ${used.target.model.id}`;
            return { object: ask.schema.parse(object), by };
        },
    });
}
