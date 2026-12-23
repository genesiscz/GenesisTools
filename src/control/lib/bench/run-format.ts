import { z } from "zod";
import { SUITES } from "./types";

/** What the executor says it did. The verdict never rests on it, only the wrong claims are counted. */
const trialReport = z.object({
    /** `skipped`: no model could be asked (account, access, usage), so the trial says nothing about the executor. */
    status: z.enum(["done", "stopped", "unsupported", "skipped"]),
    reason: z.string().optional(),
    answer: z.string().optional(),
    /** Inputs it sent. */
    actions: z.number(),
    /** Model calls it made. */
    requests: z.number().optional(),
    /** Its own phases, in milliseconds, one value for each turn. */
    timings: z.record(z.string(), z.array(z.number())).optional(),
});
export type TrialReport = z.infer<typeof trialReport>;

const trial = z.object({
    /** The mode, task or game. */
    name: z.string(),
    /** 1 for the first pass over the suite. */
    run: z.number().int().positive(),
    outcome: z.enum(["passed", "failed", "unsupported", "skipped", "measured"]),
    why: z.string().optional(),
    /** One number for each metric of this trial. */
    values: z.record(z.string(), z.number()),
    /** Raw values behind a metric, such as every reaction time. */
    samples: z.record(z.string(), z.array(z.number())).optional(),
    /** 1 minute load average when the trial started. */
    load: z.number(),
    report: trialReport.optional(),
});
export type BenchTrial = z.infer<typeof trial>;

export const benchRun = z.object({
    version: z.literal(1),
    id: z.string().regex(/^\d{8}-\d{6}-[a-z]+(-\d+)?$/),
    suite: z.enum(SUITES),
    executor: z.string(),
    model: z.string(),
    /** False when the run was interrupted: the trials it has are real, the suite is not finished. */
    complete: z.boolean(),
    startedAt: z.string(),
    finishedAt: z.string(),
    source: z.object({
        commit: z.string(),
        /** Uncommitted changes under `src` or `native`; null when the checkout has no git to ask. */
        dirty: z.boolean().nullable(),
        /** Content of `src/control/lib/computer-use/*.ts` without its tests. */
        live: z.string(),
        /** Content of the ax-tool sources. */
        native: z.string(),
        /** Content of the bench and its fixture: two runs with other tasks are not comparable. */
        bench: z.string(),
        /** Content of the arena folder that was served; only an arena run has one. */
        arena: z.string().optional(),
    }),
    machine: z.object({ chip: z.string(), cores: z.number(), memoryGb: z.number(), os: z.string() }),
    /** 1, 5 and 15 minute load averages. */
    load: z.object({ before: z.array(z.number()), after: z.array(z.number()) }),
    options: z.object({ runs: z.number(), only: z.array(z.string()).optional() }),
    trials: z.array(trial),
});
export type BenchRun = z.infer<typeof benchRun>;
