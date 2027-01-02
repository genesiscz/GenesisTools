/**
 * Jev, a paid classifier. It gives a probability for a closed question and writes no words, so an item gets the title of its
 * source, and no day.
 */
import { booleanProbability } from "@genesiscz/utils/ai/evaluation/answers";
import type { Evaluator } from "@genesiscz/utils/ai/evaluation/service";
import { errorMessage } from "@genesiscz/utils/error-message";
import { judgeRows } from "@genesiscz/utils/work/integrations/judge";
import { READER_APP, type ReaderKind, stopped, withoutKey } from "./kind";

/** Below it, Jev is not sure enough: a false task costs a person a look. */
const SURE = 0.7;
const TIMEOUT_MS = 30_000;
const REASON_MAX = 200;

const liveEvaluator = async (): Promise<Evaluator> =>
    (await import("@genesiscz/utils/ai/evaluation/service")).createEvaluator({ usageLabel: READER_APP });

export function jevReader(evaluator: () => Promise<Evaluator> = liveEvaluator): ReaderKind<"jev"> {
    return {
        problem: async () => null,

        async ask(_reader, { integration, lines, task, signal }) {
            const rows = judgeRows(lines);
            const questions = Object.fromEntries(
                rows.flatMap(({ ref }) => [
                    [`${ref} mine`, `By "task", is the row ${ref} a task that the owner still has to do?`],
                    [`${ref} urgent`, `Does it harm the owner when he leaves the row ${ref} until tomorrow?`],
                ])
            );

            try {
                const evaluate = await evaluator();
                const answer = await evaluate({
                    input: {
                        state: { task, rows },
                        questions: Object.fromEntries(
                            Object.entries(questions).map(([id, instructions]) => [
                                id,
                                { type: "boolean", instructions },
                            ])
                        ),
                    },
                    timeoutMs: TIMEOUT_MS,
                    signal,
                });
                const says = (id: string) => booleanProbability(answer, id);
                return {
                    ok: true,
                    reply: {
                        // A row that Jev left out has no answer, which is never a no.
                        lines: rows
                            .filter(({ ref }) => says(`${ref} mine`) !== null)
                            .map(({ ref }) => ({
                                ref,
                                mine: (says(`${ref} mine`) ?? 0) >= SURE,
                                urgent: (says(`${ref} urgent`) ?? 0) >= SURE,
                                title: null,
                                due: null,
                                // It is not asked, so an answer only tells and ends nothing.
                                reply: false,
                                // Jev is not asked who has to do it, so nothing waits by its word.
                                waits: false,
                            })),
                    },
                };
            } catch (error) {
                return (
                    withoutKey(error, integration) ??
                    stopped("failed", `Jev did not answer: ${errorMessage(error).slice(0, REASON_MAX)}`)
                );
            }
        },

        options: async () => [
            {
                reader: { by: "jev", paid: true },
                title: "Jev",
                costs: "money",
                note: "$0.042 for a million tokens that it reads. It says yes or no, so an item keeps the title of its source.",
            },
        ],
    };
}
