import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_ACCESS } from "@genesiscz/utils/ai/core/model-access";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { MODEL_LOGS, MODEL_RUNS } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { MODEL_REFUSALS } from "./types";

const { log } = logger.scoped("meetings-models");

/** The folder of a meeting that holds one file per model call; it goes away with the meeting. */
export const MODEL_CALLS_FOLDER = "model-calls";

const count = z.number().int().nonnegative();
/** Written before anything is sent. A file that stays here belongs to a process that ended in the middle. */
const startedSchema = z.object({ state: z.literal("started") });
const refusedSchema = z.object({ state: z.literal("refused"), code: z.enum(MODEL_REFUSALS), text: z.string() });
const namedSchema = z.object({ state: z.literal("ok"), named: count, dropped: count });
const summarizedSchema = z.object({ state: z.literal("ok"), points: count, dropped: count });

const factsShape = {
    id: z.string(),
    /** When the call began, ISO. */
    at: z.string(),
    meeting: z.string(),
    project: z.string().optional(),
    /** The engine job that asked. */
    job: z.string().optional(),
    runs: z.enum(MODEL_RUNS),
    access: z.enum(MODEL_ACCESS),
    log: z.enum(MODEL_LOGS),
    /** Who answered: the account's id and how it is billed. Absent when nothing was asked, and for a server. */
    account: z.object({ id: z.string(), provider: z.string(), billing: z.string() }).optional(),
    model: z.string().optional(),
    /** Whether the text left this process. */
    sent: z.boolean(),
    tokens: z.object({ input: count, output: count, cacheRead: count, cacheWrite: count }).optional(),
    /** The provider's charge or the list price. A subscription bills none of it. */
    costUsd: z.number().optional(),
    ms: count.optional(),
};
/** Each task counts what it sent and what it got in its own words. */
const nameVoicesCall = z.object({
    ...factsShape,
    task: z.literal("name-voices"),
    voices: count,
    people: count,
    outcome: z.discriminatedUnion("state", [startedSchema, namedSchema, refusedSchema]),
});
const summarizeCall = z.object({
    ...factsShape,
    task: z.literal("summarize"),
    /** The lines of the transcript, and the names an ask could get as its owner. */
    lines: count,
    owners: count,
    outcome: z.discriminatedUnion("state", [startedSchema, summarizedSchema, refusedSchema]),
});
const textsShape = {
    /** The whole system text, prompt and raw answer (or the provider's error). Absent with `models.log` off. */
    texts: z.object({ system: z.string(), prompt: z.string(), answer: z.string().optional() }).optional(),
};
export const modelCallFactsSchema = z.discriminatedUnion("task", [nameVoicesCall, summarizeCall]);
export const modelCallSchema = z.discriminatedUnion("task", [
    nameVoicesCall.extend(textsShape),
    summarizeCall.extend(textsShape),
]);
export type TaskFacts =
    | Pick<z.infer<typeof nameVoicesCall>, "task" | "voices" | "people">
    | Pick<z.infer<typeof summarizeCall>, "task" | "lines" | "owners">;
/** What the task alone knows of a call that got an answer. */
export type AnsweredTask =
    | (Extract<TaskFacts, { task: "name-voices" }> & { outcome: z.infer<typeof namedSchema> })
    | (Extract<TaskFacts, { task: "summarize" }> & { outcome: z.infer<typeof summarizedSchema> });
export type ModelCallFacts = z.infer<typeof modelCallFactsSchema>;
export type ModelCall = z.infer<typeof modelCallSchema>;

export const modelCallsSchema = z.object({
    meeting: z.string(),
    /** Newest first. */
    calls: z.array(modelCallFactsSchema),
    /** Files that do not read as a call of this version. */
    unreadable: z.array(z.string()),
});
export type ModelCalls = z.infer<typeof modelCallsSchema>;

const callId = /^[0-9A-Za-z-]+$/;

/** Sorts by time to the millisecond and stays unique when two calls begin in one. An id from before had no milliseconds. */
export function newCallId(at: Date): string {
    return `${at.toISOString().slice(0, 23).replace(/[-:.]/g, "")}-${randomBytes(3).toString("hex")}`;
}

function folderOf(store: MeetingStore, meeting: string): string {
    return join(store.folder(meeting), MODEL_CALLS_FOLDER);
}

/** Replaces the call's file. The owner alone may read it: it can hold the whole transcript. */
export function writeModelCall(store: MeetingStore, call: ModelCall): void {
    const folder = folderOf(store, call.meeting);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(
        join(folder, `${call.id}.json`),
        `${SafeJSON.stringify(modelCallSchema.parse(call), { strict: true }, 2)}\n`,
        { mode: 0o600, followSymlinks: false }
    );
}

function idsOf(store: MeetingStore, meeting: string): string[] {
    const folder = folderOf(store, meeting);

    if (!existsSync(folder)) {
        return [];
    }

    return readdirSync(folder)
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length))
        .sort()
        .reverse();
}

function readCall(store: MeetingStore, meeting: string, id: string): ModelCall {
    const text = readFileSync(join(folderOf(store, meeting), `${id}.json`), "utf8");
    return modelCallSchema.parse(SafeJSON.parse(text, { strict: true }));
}

/** The facts of every model call of a meeting, without its texts. */
export function listModelCalls(store: MeetingStore, meeting: string): ModelCalls {
    const calls: ModelCallFacts[] = [];
    const unreadable: string[] = [];

    for (const id of idsOf(store, meeting)) {
        try {
            calls.push(modelCallFactsSchema.parse(readCall(store, meeting, id)));
        } catch (error) {
            log.warn({ error, meeting, id }, "a model call file does not read");
            unreadable.push(`${id}.json`);
        }
    }

    return { meeting, calls, unreadable };
}

/** One call with its texts: an id, a unique start of one, or `last`. */
export function readModelCall(store: MeetingStore, meeting: string, ref: string): ModelCall {
    const ids = idsOf(store, meeting);
    const found = ref === "last" ? ids.slice(0, 1) : callId.test(ref) ? ids.filter((id) => id.startsWith(ref)) : [];
    const id = found.find((each) => each === ref) ?? (found.length === 1 ? found[0] : undefined);

    if (!id) {
        const why = found.length > 1 ? `${found.length} model calls start with "${ref}"` : `No model call "${ref}"`;
        throw new Error(`${why} in ${meeting}. The calls: ${ids.join(", ") || "none"}`);
    }

    return readCall(store, meeting, id);
}
