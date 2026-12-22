import type { ModelRuns } from "@genesiscz/utils/meetings/config";
import type { Job, Profile, Result } from "../compute/contract";
import type { WorkerBinding } from "../compute/local";
import type { ModelWorkerOptions } from "../compute/model-ask";
import type { AnsweredTask, TaskFacts } from "./call-log";

/** Why a model call gave no answer. A refusal is a value: the engine goes on without the model. */
export const MODEL_REFUSALS = [
    /** `models.access` is off, or holds a value this version does not know. */
    "off",
    /** The account is not a subscription, and the access does not allow others. */
    "not-subscription",
    /** No account can serve the call. */
    "no-account",
    /** `models.runs` is server, and this version connects to none. */
    "no-server",
    /** The text is too long, or the account has no room left in its plan. */
    "limit",
    "timeout",
    "cancelled",
    /** The model answered, and the answer does not fit the task. */
    "bad-answer",
    "failed",
] as const;
export type ModelRefusal = (typeof MODEL_REFUSALS)[number];

/** The words of a question, before its kind adds its rules and closed lists. */
export interface TaskText {
    readonly system: string;
    readonly prompt: string;
    readonly maxOutputTokens: number;
}

/** One bounded question (`tasks.ts` makes them). `plan` binds its words to its kind for one run. */
export interface ModelTask<T> extends TaskText {
    readonly plan: (text: TaskText) => TaskPlan<T>;
}

/** All the door needs of a question's kind, so it names none itself. */
export interface TaskPlan<T> {
    /** The kind and its counts, for the call's log file. */
    readonly facts: TaskFacts;
    /** The whole system text the model reads, for the log. */
    readonly system: string;
    readonly maxBytes: number;
    readonly lifetimeMs: number;
    /** Why there is nothing to ask, or what the contract refuses. */
    readonly problem?: string;
    job(profile: string): Job;
    /** The profile of the worker on this Mac. `route` is the account and the model the settings name. */
    profile(route: unknown): Profile;
    worker(options: ModelWorkerOptions): WorkerBinding;
    /** The checked answer in the client's own words; undefined for the answer of another kind. */
    read(output: Result["output"]): { value: T; log: AnsweredTask } | undefined;
}

export interface ModelScope {
    /** The meeting's id: its folder gets the call's log file. */
    readonly meeting: string;
    readonly project?: string;
    /** The engine job that asks, for the log. */
    readonly job?: string;
    readonly signal: AbortSignal;
}

/** `call` is the id of the log file (`tools meetings models call <meeting> <id>`). */
export type ModelOutcome<T> =
    | { ok: true; value: T; call: string }
    | { ok: false; code: ModelRefusal; text: string; call?: string };

export interface ModelRunner {
    readonly id: ModelRuns;
    run<T>(task: ModelTask<T>, scope: ModelScope): Promise<ModelOutcome<T>>;
}
