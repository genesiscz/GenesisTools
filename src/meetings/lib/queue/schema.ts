import { z } from "zod";

/** The version of the queue's JSON. A field can be added under the same number; a changed or removed one raises it. */
export const QUEUE_SCHEMA = 1;

/** How many questions a reading of the queue shows when it names no number. */
export const QUEUE_LIMIT = 20;

/** `--limit` as typed. */
export function queueLimit(text: string | undefined): number | undefined {
    if (text === undefined) {
        return undefined;
    }

    const limit = Number(text);

    if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`--limit ${text} is not a count of questions (try ${QUEUE_LIMIT}).`);
    }

    return limit;
}

/** A meeting where one answer changes open lines. */
const queueMeetingSchema = z.object({
    meeting: z.string(),
    title: z.string(),
    /** When the meeting started (ISO). */
    start: z.string(),
    project: z.string().optional(),
    /** The open lines there that the answer names or gives a guess. */
    items: z.number().int().nonnegative(),
});

export const queueQuestionSchema = z.object({
    /** `<meeting>/<item id>`: the same question has the same key in each reading of the queue. */
    key: z.string(),
    meeting: z.string(),
    title: z.string(),
    start: z.string(),
    project: z.string().optional(),
    /** The question's item id, and its number as listen shows it. */
    question: z.string(),
    label: z.string(),
    text: z.string(),
    choices: z.array(z.string()),
    /** The name that the lines show now, with how sure the engine is of it (0..1). */
    suggested: z.string().optional(),
    confidence: z.number().optional(),
    fromSec: z.number(),
    toSec: z.number(),
    /** The open lines that one answer decides or gives a name, over all meetings of `meetings`. The order of the queue. */
    settles: z.number().int().nonnegative(),
    /** Where these lines are: the meeting that asks first, then the others where the same voice speaks. */
    meetings: z.array(queueMeetingSchema).min(1),
});
export type QueueQuestion = z.infer<typeof queueQuestionSchema>;

export const questionQueueSchema = z.object({
    schema: z.literal(QUEUE_SCHEMA),
    /** The project it was read for; absent for all meetings. */
    project: z.string().optional(),
    /** How many questions wait, also those that `limit` left out, and how many open lines they settle together. */
    total: z.object({ questions: z.number().int(), settles: z.number().int(), meetings: z.number().int() }),
    questions: z.array(queueQuestionSchema),
});
export type QuestionQueue = z.infer<typeof questionQueueSchema>;
