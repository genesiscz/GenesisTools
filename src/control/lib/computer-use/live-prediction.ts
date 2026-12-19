import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import type { z } from "zod";
import type { Condition, LiveStep, predictionSchema } from "./live-contract";
import type { LiveDecision } from "./live-decision";

export type ScheduledStep = LiveStep | { op: "guard"; when: Condition; image: boolean };
interface PredictionTrace {
    adapter: string;
    choice?: string;
    decisionMs?: number;
    overlapMs?: number;
    waitedMs?: number;
    admitted: boolean;
}

/** Start inference once, concurrently with an independently authorized prefix.
 * Only this generator can introduce the non-mutating guard. It is not a wire action. */
export function predictContinuation(input: z.output<typeof predictionSchema>, decision: LiveDecision) {
    const trace: PredictionTrace = { adapter: decision.config.kind, admitted: false };
    async function* steps(budget: OperationBudget): AsyncGenerator<ScheduledStep> {
        await decision.authorize();
        budget.take("request");
        const stop = new AbortController();
        const started = performance.now();
        // Attach both handlers immediately. A provider can fail before the first
        // native action finishes, or after the consumer cancelled the iterator.
        const pending = decision
            .choose({
                goal: input.goal,
                descriptions: input.choices.map((c) => c.description),
                signal: AbortSignal.any([budget.signal, stop.signal]),
                timeoutMs: budget.remaining(),
            })
            .then(
                (index) => ({ ok: true as const, index, ended: performance.now() }),
                (error) => ({ ok: false as const, error })
            );
        try {
            yield* input.prefix;
            const verified = performance.now();
            const result = await pending;
            budget.remaining();
            if (!result.ok) {
                throw result.error;
            }
            const choice = input.choices[result.index];
            trace.choice = choice.id;
            trace.decisionMs = result.ended - started;
            trace.overlapMs = input.prefix.length ? Math.min(result.ended, verified) - started : 0;
            trace.waitedMs = Math.max(0, result.ended - verified);
            yield { op: "guard", when: choice.when, image: "ocr" in choice.when || choice.steps[0].op === "click_ocr" };
            trace.admitted = true;
            yield* choice.steps;
        } finally {
            stop.abort();
        }
    }
    return { steps, trace };
}
