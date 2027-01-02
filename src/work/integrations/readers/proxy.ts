/**
 * A model of the ai-proxy on this Mac. The proxy hides which account pays, so the route is looked up first, and one that
 * ends at an API key is refused before anything is sent.
 */

import { failureWords } from "@genesiscz/utils/ai/core/failure-words";
import { METERED_REFUSED } from "@genesiscz/utils/ai/proxy/access";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { errorMessage } from "@genesiscz/utils/error-message";
import { judgeReplySchema } from "@genesiscz/utils/work/integrations/judge";
import type { ReaderOption } from "@genesiscz/utils/work/integrations/shapes";
import { z } from "zod";
import { COSTS_MONEY, READER_APP, type ReaderKind, type ReaderOf, stopped } from "./kind";

const MAX_OUTPUT_TOKENS = 6_000;
/** A paid account with more models than this (openrouter has hundreds) is not listed. A person names one by its id. */
const PAID_MAX = 30;
const REPLY_SHAPE = { name: "tasks", schema: z.toJSONSchema(judgeReplySchema) };

export interface ProxyModel {
    id: string;
    billed: boolean;
}

/** Where a test puts an invented proxy. */
export interface ProxyDeps {
    /** Which account pays for this model. It throws for a model that the proxy does not serve. */
    route(model: string): Promise<{ billed: boolean }>;
    models(): Promise<readonly ProxyModel[]>;
    /** What the model answered, as JSON; undefined when it is none. Without `paid` the proxy refuses an account that costs money. */
    chat(ask: { model: string; paid: boolean; system: string; prompt: string; signal: AbortSignal }): Promise<unknown>;
    up(): Promise<boolean>;
}

/** The ai-proxy loads for a real question only: every `tools work` command imports the table of the readers. */
const live: ProxyDeps = {
    async route(model) {
        const [{ loadConfigFresh }, { resolveProxyRoute }, { costsMoney, describeAccountCredential }] =
            await Promise.all([
                import("@app/ai-proxy/lib/config"),
                import("@app/ai-proxy/lib/account-model-ref"),
                import("@app/ai-proxy/lib/account-config"),
            ]);
        // Read again each time, as the proxy does: a copy kept in this process can name an account that costs nothing.
        const { account } = await resolveProxyRoute(model, (await loadConfigFresh()).accounts);
        return { billed: costsMoney(describeAccountCredential(account)) };
    },
    async models() {
        const [{ loadConfigFresh }, { costsMoney, describeAccountCredential }, { AiProxyClient }] = await Promise.all([
            import("@app/ai-proxy/lib/config"),
            import("@app/ai-proxy/lib/account-config"),
            import("@genesiscz/utils/ai/proxy/AiProxyClient"),
        ]);
        // The proxy that runs knows its models by heart (1 s); to build its catalog here asks each provider (3 minutes).
        const [{ accounts }, ids] = await Promise.all([loadConfigFresh(), new AiProxyClient().models()]);
        return accounts.flatMap((account) => {
            const own = ids.filter((id) => id.startsWith(`${account.name}/`));
            const paid = costsMoney(describeAccountCredential(account));
            return paid && own.length > PAID_MAX ? [] : own.map((id) => ({ id, billed: paid }));
        });
    },
    async chat({ model, paid, system, prompt, signal }) {
        const { AiProxyClient } = await import("@genesiscz/utils/ai/proxy/AiProxyClient");
        const { parsed } = await new AiProxyClient().chat({
            model,
            messages: [
                { role: "system", content: system },
                { role: "user", content: prompt },
            ],
            maxTokens: MAX_OUTPUT_TOKENS,
            jsonSchema: REPLY_SHAPE,
            tags: { label: READER_APP },
            ...(paid ? {} : { access: "subscriptions" }),
            signal,
        });
        return parsed;
    },
    async up() {
        const { AiProxyClient } = await import("@genesiscz/utils/ai/proxy/AiProxyClient");
        return new AiProxyClient().health();
    },
};

export function proxyReader(deps: Partial<ProxyDeps> = {}): ReaderKind<"proxy"> {
    const { route, models, chat, up } = { ...live, ...deps };

    const problem = async ({ model, paid }: ReaderOf<"proxy">) => {
        try {
            return (await route(model)).billed && !paid ? COSTS_MONEY : null;
        } catch (error) {
            return errorMessage(error);
        }
    };

    return {
        problem,

        async ask(reader, { system, prompt, signal }) {
            // Looked up again for each call: the accounts of the proxy can change after the choice.
            const why = await problem(reader);

            if (why !== null) {
                return stopped("waits", `The model waits: ${why}`);
            }

            if (!(await up())) {
                const fix = { command: toolCommand("ai-proxy", "up"), sentence: "Start the ai-proxy." };
                return stopped("waits", "The model waits: the ai-proxy does not run.", fix);
            }

            try {
                const { model, paid = false } = reader;
                const reply = judgeReplySchema.safeParse(await chat({ model, paid, system, prompt, signal }));
                return reply.success
                    ? { ok: true, reply: reply.data }
                    : stopped("unreadable", "The model did not answer: its answer does not read");
            } catch (error) {
                // The account behind the model changed after the look at it.
                if (errorMessage(error).includes(METERED_REFUSED)) {
                    return stopped("waits", `The model waits: ${COSTS_MONEY}`);
                }

                return stopped("failed", `The model did not answer. ${failureWords(error)}`);
            }
        },

        async options() {
            return (await models()).map(
                ({ id, billed }): ReaderOption => ({
                    reader: { by: "proxy", model: id, ...(billed ? { paid: true } : {}) },
                    title: id,
                    costs: billed ? "money" : "plan",
                    note: null,
                })
            );
        },
    };
}
