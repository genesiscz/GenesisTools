import type { ModelRuns } from "@genesiscz/utils/meetings/config";
import { z } from "zod";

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

/** One bounded question. `voices` and `people` are the closed lists the answer is checked against. */
export interface ModelTask<T> {
    readonly kind: "name-voices";
    readonly system: string;
    readonly prompt: string;
    /** Anonymous voice ids, as the prompt writes them. */
    readonly voices: readonly string[];
    /** Every name an answer may use. */
    readonly people: readonly string[];
    readonly answer: z.ZodType<T>;
    readonly maxOutputTokens: number;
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

/** What a `name-voices` answer holds once it is checked. A voice without `person` is one the model could not name. */
export const namedVoicesSchema = z.object({
    names: z.array(
        z.object({
            voice: z.string(),
            person: z.string().optional(),
            confidence: z.number().min(0).max(1),
            /** The lines of the prompt that show it. */
            lines: z.array(z.number().int().nonnegative()),
        })
    ),
    /** Entries the check took out: a voice or a name outside the lists, a voice twice, a confidence outside 0 to 1. */
    dropped: z.number().int().nonnegative(),
});
export type NamedVoices = z.infer<typeof namedVoicesSchema>;

/** The task the words witness asks: who is each of these voices, from these people. */
export function nameVoicesTask(
    input: Pick<ModelTask<NamedVoices>, "system" | "prompt" | "voices" | "people"> & { maxOutputTokens?: number }
): ModelTask<NamedVoices> {
    return { kind: "name-voices", answer: namedVoicesSchema, ...input, maxOutputTokens: input.maxOutputTokens ?? 4096 };
}
