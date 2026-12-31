import { z } from "zod";

/** An account of a harness, the one with the most budget first. */
const agentAccountSchema = z.object({
    name: z.string(),
    /** It can start now; a false one is out of budget, or nothing is known about it. */
    ready: z.boolean(),
    why: z.string(),
});

export const agentChoiceSchema = z.object({ id: z.string(), accounts: z.array(agentAccountSchema) });
export type AgentChoice = z.output<typeof agentChoiceSchema>;

export const agentStartSchema = z.object({
    item: z.string(),
    agent: z.string(),
    account: z.string(),
    folder: z.string(),
    /** The name of its session; null until it runs, or when it did not start. */
    name: z.string().nullable(),
    error: z.string().nullable(),
    ts: z.string(),
});
export type AgentStart = z.output<typeof agentStartSchema>;

export const agentsResultSchema = z.object({
    item: z.string(),
    /** Where it works; null when no checkout of the item's project is known on this Mac. */
    folder: z.string().nullable(),
    agents: z.array(agentChoiceSchema),
    brief: z.string(),
    /** What was started on this item, the newest first. */
    starts: z.array(agentStartSchema),
});
export type AgentsResult = z.output<typeof agentsResultSchema>;

export const startAgentResultSchema = z.object({
    dryRun: z.boolean(),
    brief: z.string(),
    start: agentStartSchema,
});
export type StartAgentResult = z.output<typeof startAgentResultSchema>;
