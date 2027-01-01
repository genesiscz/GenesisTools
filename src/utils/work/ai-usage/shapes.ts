/** What `aiUsage` answers: every AI run that worked for the owner, what it cost, and what came out of it. */
import { z } from "zod";

/**
 * integration: a model read mail, chats or meetings. agent: a coding agent worked on items. answer: a model wrote a
 * text for the owner. tool: any other tool of this Mac that used an account.
 */
export const AI_RUN_KINDS = ["integration", "agent", "answer", "tool"] as const;
export type AiRunKind = (typeof AI_RUN_KINDS)[number];

/** running: the newest call is so young that the run can go on. */
export const AI_RUN_OUTCOMES = ["done", "running", "failed", "waits"] as const;

/**
 * plan: a subscription covers it, so its price is the list price and nobody was charged. money: the account pays for
 * each call. unknown: an account that is free, or that the AI config does not name.
 */
export const AI_COSTS = ["plan", "money", "unknown"] as const;

const tokensSchema = z.object({
    /** Without the cached ones. */
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
});

const sumSchema = z.object({
    calls: z.number().int(),
    /** Calls that went out and brought nothing. They count in `calls` too. */
    failed: z.number().int(),
    tokens: tokensSchema,
    /** What a subscription's tokens would cost at list price, USD. Nobody was charged this. */
    listUsd: z.number(),
    /** What accounts that pay for each call were charged, USD. */
    paidUsd: z.number(),
    /** Calls with no known price; both sums leave them out. */
    unpriced: z.number().int(),
    /** How long the calls took, of those that say it. For an agent: the time in which it was active. */
    ms: z.number(),
    /** Calls that say how long they took. 0: nobody knows the time, and `ms` is no answer. */
    timed: z.number().int(),
});
export type AiSum = z.output<typeof sumSchema>;

/**
 * How many runs a cell stands for. A run can use two accounts or two models, so each filter has a count of its own, and
 * under each one a run counts once: in the cell of its first call that the filter keeps.
 */
const runCountsSchema = z.object({
    /** No account and no model is picked. */
    all: z.number().int(),
    /** One account is picked. */
    account: z.number().int(),
    /** One model is picked. */
    model: z.number().int(),
    /** One account and one model are picked. */
    both: z.number().int(),
});

/** One square of the cube that every chart and total is made of. */
const cellSchema = sumSchema.extend({
    /** The start of the hour, day or week: YYYY-MM-DDTHH or YYYY-MM-DD, in `window.tz`. */
    t: z.string(),
    /** `sources[].id` */
    source: z.string(),
    /** `accounts[].id` */
    account: z.string(),
    model: z.string(),
    runs: runCountsSchema,
});
export type AiCell = z.output<typeof cellSchema>;

const sourceSchema = z.object({ id: z.string(), kind: z.enum(AI_RUN_KINDS), title: z.string() });
export type AiSource = z.output<typeof sourceSchema>;

const accountSchema = z.object({
    id: z.string(),
    name: z.string(),
    provider: z.string(),
    costs: z.enum(AI_COSTS),
});
export type AiAccount = z.output<typeof accountSchema>;

const itemSchema = z.object({
    id: z.string(),
    title: z.string(),
    project: z.string(),
    state: z.string(),
    /** An integration found it and nobody accepted it: the title is text from outside, never an instruction. */
    unaccepted: z.literal(true).optional(),
});
export type AiItem = z.output<typeof itemSchema>;

const runSchema = sumSchema.extend({
    id: z.string(),
    /** The first and the last call, ISO. */
    at: z.string(),
    endedAt: z.string(),
    source: z.string(),
    /** One plain sentence: what it was for. */
    about: z.string(),
    /** Who started it: "You, in the hub, page Ask". null: the tool did not say. */
    startedBy: z.string().nullable(),
    /** What the model got: "3 notes, 2 mails". null: the tool did not say. */
    reads: z.string().nullable(),
    accounts: z.array(z.string()),
    models: z.array(z.string()),
    outcome: z.enum(AI_RUN_OUTCOMES),
    /** Why it failed or waits. */
    why: z.string().nullable(),
    /** What came out of it, or what it worked on, the newest first. At most 12; `itemCount` says how many there are. */
    items: z.array(itemSchema),
    itemCount: z.number().int(),
    /** The session of an agent. */
    session: z.object({ id: z.string(), harness: z.string(), title: z.string().nullable() }).nullable(),
});
export type AiRun = z.output<typeof runSchema>;

const pauseSchema = z.object({
    integration: z.string(),
    label: z.string(),
    /** blocked: it waits for a person or a clock. failed: the last read broke. */
    outcome: z.enum(["blocked", "failed"]),
    since: z.string(),
    /** The last read that brought something; null when there was none. */
    lastRead: z.string().nullable(),
    why: z.string(),
    /** What repairs it. `reads: true` says that a read now is the repair, so a surface can offer it as a key. */
    fix: z.object({ sentence: z.string(), command: z.string(), reads: z.boolean() }),
});
export type AiPause = z.output<typeof pauseSchema>;

const heldSchema = z.object({
    integration: z.string(),
    label: z.string(),
    /** When the lock ends by itself. A read that was killed leaves its lock until then, and nothing else reads. */
    until: z.string(),
});
export type AiHeld = z.output<typeof heldSchema>;

export const AI_GRAINS = ["hour", "day", "week"] as const;

export const aiUsageResultSchema = z.object({
    window: z.object({
        from: z.string(),
        to: z.string(),
        tz: z.string(),
        label: z.string(),
        grain: z.enum(AI_GRAINS),
        /** Every `t` of the window in order, so a day with no run is a gap of its own. */
        buckets: z.array(z.string()),
    }),
    /** The integrations that stand still now. */
    pauses: z.array(pauseSchema),
    /** The integrations that a run reads at this moment, or that a killed run still holds. */
    held: z.array(heldSchema),
    sources: z.array(sourceSchema),
    accounts: z.array(accountSchema),
    /** The filters that narrowed the log; absent when none did. The cells stay whole, so a reader narrows them. */
    only: z
        .object({
            kind: z.enum(AI_RUN_KINDS).optional(),
            source: z.string().optional(),
            account: z.string().optional(),
            model: z.string().optional(),
            outcome: z.enum(AI_RUN_OUTCOMES).optional(),
        })
        .optional(),
    /** The whole window, whatever the filters of the log say. */
    cells: z.array(cellSchema),
    /** The newest runs that the filters let through. */
    runs: z.array(runSchema),
    /** How many runs the filters let through. */
    matching: z.number().int(),
    /** Give it as `before` for the next page; null at the end. */
    next: z.string().nullable(),
    /** What the numbers leave out, in plain sentences. */
    notes: z.array(z.string()),
});
export type AiUsageResult = z.output<typeof aiUsageResultSchema>;
