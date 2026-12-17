import { promptCancelSymbol } from "@genesiscz/utils/prompts/cancel";
import type { ConfirmOpts, MultiSelectOpts, PromptBackend, SelectOpts, TextOpts } from "@genesiscz/utils/prompts/p";

/**
 * Give this as an answer to cancel that prompt, as Escape does. The facade then follows the call's `cancel` option:
 * "back" hands the cancel symbol to the caller, the default "exit" throws PromptCancelledError (a test never exits).
 */
export const CANCEL_ANSWER = promptCancelSymbol;

function orCancel<T>(value: unknown, read: (value: unknown) => T): T | symbol {
    return value === promptCancelSymbol ? promptCancelSymbol : read(value);
}

/**
 * A simple test backend that returns pre-canned answers for each prompt type.
 *
 * Keys in `answers` map:
 *   - "text"        → string returned by text()
 *   - "confirm"     → boolean returned by confirm()
 *   - "typedConfirm"→ boolean returned by typedConfirm()
 *   - "select"      → value returned by select()
 *   - "multiselect" → array returned by multiselect()
 *   - "password"    → string returned by password()
 *
 * For sequential calls of the same type, use indexed keys:
 *   - "text.0", "text.1", … (falls back to "text" when index key not found)
 *
 * Any answer may be CANCEL_ANSWER, which cancels that prompt.
 */
export function makeTestBackend(answers: Record<string, unknown> = {}): PromptBackend {
    const counters: Record<string, number> = {};

    function next(key: string): unknown {
        const idx = counters[key] ?? 0;
        counters[key] = idx + 1;
        const indexedKey = `${key}.${idx}`;
        return indexedKey in answers ? answers[indexedKey] : answers[key];
    }

    return {
        intro: () => {},
        outro: () => {},
        cancel: () => {},
        note: () => {},

        text: async () => orCancel(next("text"), (v) => (v as string) ?? ""),
        confirm: async () => orCancel(next("confirm"), (v) => (v as boolean) ?? false),
        typedConfirm: async () => orCancel(next("typedConfirm"), (v) => (v as boolean) ?? true),
        select: async <V>() => orCancel(next("select"), (v) => v as V),
        multiselect: async <V>() => orCancel(next("multiselect"), (v) => (v as V[]) ?? []),
        password: async () => orCancel(next("password"), (v) => (v as string) ?? ""),

        // Canonical PromptBackend methods added in COS-T2 (Agent B); their
        // test stubs were deferred to the integrator since Agent A's
        // inquirer-backend was being written in parallel.
        search: async <T>() => orCancel(next("search"), (v) => v as T),
        editor: async () => orCancel(next("editor"), (v) => (v as string) ?? ""),
        number: async () => orCancel(next("number"), (v) => (v as number) ?? 0),

        spinner: () => ({
            start: () => {},
            stop: () => {},
            message: () => {},
        }),

        log: {
            info: () => {},
            success: () => {},
            warn: () => {},
            warning: () => {},
            error: () => {},
            step: () => {},
            message: () => {},
        },
    };
}

/** What a prompt hands back in a script: a value of its own kind, or CANCEL_ANSWER (Escape). */
interface ScriptedAnswers {
    select: string;
    multiselect: string[];
    text: string;
    confirm: boolean;
}

export type ScriptedKind = keyof ScriptedAnswers;

/** One scripted prompt: the kind of prompt the flow must ask next, and its answer. */
export type ScriptedStep = {
    [K in ScriptedKind]: { kind: K; answer: ScriptedAnswers[K] | typeof CANCEL_ANSWER };
}[ScriptedKind];

/** Builds the steps of a script: `step.select("done")`, `step.confirm(false)`, `step.text(CANCEL_ANSWER)`. */
export const step = {
    select: (answer: string | typeof CANCEL_ANSWER): ScriptedStep => ({ kind: "select", answer }),
    multiselect: (answer: string[] | typeof CANCEL_ANSWER): ScriptedStep => ({ kind: "multiselect", answer }),
    text: (answer: string | typeof CANCEL_ANSWER): ScriptedStep => ({ kind: "text", answer }),
    confirm: (answer: boolean | typeof CANCEL_ANSWER): ScriptedStep => ({ kind: "confirm", answer }),
};

/** One prompt the flow asked: its kind, message and the options it offered (select and multiselect). */
export interface AskedPrompt {
    kind: ScriptedKind;
    message: string;
    options?: Array<{ value: unknown; hint?: string }>;
}

export interface ScriptedBackend {
    backend: PromptBackend;
    /** Replaces the queue with these steps and forgets the prompts asked so far. */
    play(steps: ScriptedStep[]): void;
    /** Every prompt asked since the last `play`, in order. */
    asked: AskedPrompt[];
    /** The steps no prompt took yet. */
    left(): number;
}

/**
 * A backend that answers from a queue of typed steps. Each prompt takes the next step and throws when the step is of
 * another kind, when a select or multiselect answer is no option of the prompt, or when the queue is empty, so a
 * script that drifts from the flow fails at its first wrong prompt instead of steering the flow somewhere else.
 */
export function makeScriptedBackend(): ScriptedBackend {
    const queue: ScriptedStep[] = [];
    const asked: AskedPrompt[] = [];

    function take(prompt: AskedPrompt): ScriptedStep["answer"] {
        asked.push(prompt);
        const next = queue.shift();
        if (next === undefined) {
            throw new Error(`the flow asked one ${prompt.kind} more than the script holds: "${prompt.message}"`);
        }

        if (next.kind !== prompt.kind) {
            throw new Error(
                `the flow asked a ${prompt.kind} ("${prompt.message}") where the script holds a ${next.kind}`
            );
        }

        return next.answer;
    }

    function optionOf<V>(options: Array<{ value: V }>, answer: unknown, message: string): V {
        const option = options.find((candidate) => candidate.value === answer);
        if (option === undefined) {
            throw new Error(`"${message}" offers no option ${String(answer)}`);
        }

        return option.value;
    }

    const backend: PromptBackend = {
        ...makeTestBackend(),
        select: async <V>(opts: SelectOpts<V>): Promise<V | symbol> => {
            const answer = take({ kind: "select", message: opts.message, options: opts.options });
            return answer === CANCEL_ANSWER ? CANCEL_ANSWER : optionOf(opts.options, answer, opts.message);
        },
        multiselect: async <V>(opts: MultiSelectOpts<V>): Promise<V[] | symbol> => {
            const answer = take({ kind: "multiselect", message: opts.message, options: opts.options });
            if (answer === CANCEL_ANSWER) {
                return CANCEL_ANSWER;
            }

            if (!Array.isArray(answer)) {
                throw new Error(`"${opts.message}" needs a list answer`);
            }

            return answer.map((value) => optionOf(opts.options, value, opts.message));
        },
        text: async (opts: TextOpts): Promise<string | symbol> => {
            const answer = take({ kind: "text", message: opts.message });
            if (answer !== CANCEL_ANSWER && typeof answer !== "string") {
                throw new Error(`"${opts.message}" needs a text answer`);
            }

            return answer;
        },
        confirm: async (opts: ConfirmOpts): Promise<boolean | symbol> => {
            const answer = take({ kind: "confirm", message: opts.message });
            if (answer !== CANCEL_ANSWER && typeof answer !== "boolean") {
                throw new Error(`"${opts.message}" needs a yes or no answer`);
            }

            return answer;
        },
    };

    return {
        backend,
        play(steps) {
            queue.length = 0;
            asked.length = 0;
            queue.push(...steps);
        },
        asked,
        left: () => queue.length,
    };
}
