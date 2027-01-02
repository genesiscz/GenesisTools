/**
 * The area `gpu`: the card "Rented GPU" of the AI accounts page. Reading it asks nothing of the company's servers that
 * run a model, so it never wakes a GPU. Only a person sets it up, changes its limit or removes it.
 */
import { agentHere } from "@genesiscz/utils/cli/person";
import { type ActionContext, defineAction, defineArea } from "@genesiscz/utils/genesis-tools/actions/define";
import { z } from "zod";

const okSchema = z.object({ ok: z.boolean() });
const PERSON_ONLY = "Only a person does this, in the settings window or in a terminal of their own.";
/** Past the desk's own deadline for a set-up, so the desk always answers first. */
const SETUP_TIMEOUT_MS = 31 * 60_000;

const desk = () => import("@genesiscz/utils/ai/gpu/desk");

const busySchema = z.object({ words: z.string(), share: z.number().nullable() });

const cardSchema = z.object({
    model: z.string(),
    title: z.string(),
    company: z.string(),
    site: z.string(),
    budget: z.string(),
    state: z.string(),
    words: z.string(),
    /** This Mac's own count of the month. */
    usedUsd: z.number().nullable(),
    limitUsd: z.number().nullable(),
    accounts: z.array(z.string()),
    /** The program of the company that this Mac does not have. */
    missing: z.object({ name: z.string(), install: z.string() }).nullable(),
    /** What to do when something is missing. */
    help: z.string().nullable(),
    /** Set when the deployed program is not the one of this tool. */
    outdated: z.string().nullable().default(null),
    /** The set-up that runs now. */
    busy: busySchema.nullable(),
});

/** In the service the caller is somebody else. In this process it is whoever started it. */
const isAgent = ({ facts, service }: Pick<ActionContext<unknown, unknown>, "facts" | "service">) =>
    facts.isAgent() || (service === null && agentHere() !== null);

export const gpu = defineArea({
    area: "gpu",
    summary: "The rented GPU: its company, the money of the month and the limit",
    events: { changed: z.object({}), progress: busySchema },
    actions: {
        card: defineAction({
            summary: "The company, the money of this month against the limit, and what is missing",
            args: z.object({}),
            result: cardSchema,
            native: async () => (await desk()).gpuCard(),
        }),
        setUp: defineAction({
            summary: "Build the model on a rented GPU with a limit for the month (a person only)",
            args: z.object({ account: z.string().trim().min(1), monthLimitUsd: z.number().positive() }),
            result: okSchema,
            timeoutMs: SETUP_TIMEOUT_MS,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                try {
                    await (await desk()).setUpGpuAtDesk({
                        ...ctx.args,
                        signal: ctx.signal,
                        told: (now) => ctx.emit("progress", now),
                    });
                } finally {
                    ctx.emit("changed", {});
                }

                return { ok: true };
            },
        }),
        setUpAgain: defineAction({
            summary: "Deploy the program of this tool again, with the same account and limit (a person only)",
            args: z.object({}),
            result: okSchema,
            timeoutMs: SETUP_TIMEOUT_MS,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                try {
                    await (await desk()).setUpGpuAgainAtDesk({
                        signal: ctx.signal,
                        told: (now) => ctx.emit("progress", now),
                    });
                } finally {
                    ctx.emit("changed", {});
                }

                return { ok: true };
            },
        }),
        stop: defineAction({
            summary: "Stop the set-up that runs (a person only)",
            args: z.object({}),
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                (await desk()).stopGpuSetUp();
                return { ok: true };
            },
        }),
        setLimit: defineAction({
            summary: "Change the limit of the month in dollars (a person only)",
            args: z.object({ usd: z.number().positive() }),
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                await (await desk()).setLimitAtDesk(ctx.args.usd);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        remove: defineAction({
            summary: "Remove everything of this model at the company (a person only)",
            args: z.object({}),
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                await (await desk()).removeGpuAtDesk();
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
    },
});

declare module "@genesiscz/utils/genesis-tools/actions/registry" {
    interface GenesisToolsAreas {
        gpu: typeof gpu;
    }
}
