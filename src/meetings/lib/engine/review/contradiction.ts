import { strongestRange } from "@genesiscz/utils/meetings/range-strength";
import { type MeetingItem, type MeetingRecord, meetingItemSchema, nextId } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";

/** The `evidence.reason` of a question about lines that an earlier answer gave to the wrong voice. */
export const CONTRADICTED_ANSWER = "contradicted-answer";

/**
 * What names the voice against the answer: `ear` a line a person named by ear, `voice` the samples of other meetings,
 * the call and the words, `answers` the person's other answers about the same voice.
 */
const contradictionSchema = z.object({
    /** Whose voice is heard. */
    voice: z.string(),
    /** Whom the earlier answer named. */
    answer: z.string(),
    source: z.enum(["ear", "voice", "answers"]),
    lines: z
        .array(
            z.object({
                index: z.number().int().nonnegative(),
                /** The range that names the line now. */
                item: z.string(),
                label: z.string(),
                fromSec: z.number(),
                endSec: z.number(),
                /** Every line of that range is one of these, so the range itself changes. */
                whole: z.boolean(),
            })
        )
        .min(1),
});
export type Contradiction = z.infer<typeof contradictionSchema>;
type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

export function contradictionOf(item: Pick<MeetingItem, "evidence"> | undefined): Contradiction | undefined {
    return item?.evidence?.reason === CONTRADICTED_ANSWER
        ? contradictionSchema.safeParse(item.evidence.contradiction).data
        : undefined;
}

/** The one-line range that an answer added over a longer range keeps the decision it stands over, for the samples. */
const replacedSchema = z.object({ item: z.string(), token: z.string().optional() });
export function replacedRange(item: Pick<MeetingItem, "evidence"> | undefined) {
    return replacedSchema.safeParse(item?.evidence?.replacedRange).data;
}

/** The start of a line named by ear lies inside an assignment, which names it whatever its ranges say. */
export function assignedLine(record: MeetingRecord, line: { label: string; fromSec: number }): boolean {
    return (record.speakers.assignments ?? []).some(
        (one) => one.label === line.label && one.fromSec <= line.fromSec && one.toSec >= line.fromSec
    );
}

/** Whether a range names the line: the span, and the line address of a range of one moment. */
export function coversLine(range: RangeItem, line: { index: number; label: string; fromSec: number }): boolean {
    const address = range.evidence?.transcriptLine;
    return (
        range.label === line.label &&
        line.fromSec >= range.fromSec &&
        line.fromSec <= range.toSec &&
        (range.toSec !== range.fromSec || typeof address !== "number" || address === line.index)
    );
}

/** Whether somebody decided the item after the question was asked: the later word stands. */
export function decidedSince(item: MeetingItem, asked: string): boolean {
    return item.decidedAt !== undefined && Date.parse(item.decidedAt) > Date.parse(asked);
}

/**
 * Writes the answer to a question about a contradicted answer. The person of the earlier answer keeps the lines, so
 * nothing changes. Anybody else takes exactly the lines of the question that the earlier answer still names: a range
 * changes when all its lines are among them, and a longer range keeps its other lines under a new one-line range.
 * Mutates `record`.
 */
export function settleContradiction(options: {
    record: MeetingRecord;
    question: Extract<MeetingItem, { kind: "question" }>;
    contradiction: Contradiction;
    answer: string;
    now: string;
    name: (name: string) => string;
}): void {
    const { record, question, contradiction, answer, now, name } = options;
    if (sameName(name(contradiction.answer), name(answer))) {
        return;
    }

    const ranges = record.items.filter((item): item is RangeItem => item.kind === "speaker-range");
    const changed = new Set<string>();
    for (const line of contradiction.lines) {
        const naming = strongestRange(
            ranges.filter((range) => range.status !== "rejected" && range.speaker && coversLine(range, line))
        );
        if (
            changed.has(line.item) ||
            naming?.id !== line.item ||
            !question.decides.includes(line.item) ||
            decidedSince(naming, question.suggestedAt) ||
            assignedLine(record, line)
        ) {
            continue;
        }

        if (line.whole) {
            changed.add(line.item);
            naming.status = "confirmed";
            naming.speaker = answer;
            naming.decidedAt = now;
            // The journal stamps the new decision over the one it replaces.
            delete naming.decision;
            continue;
        }

        const id = nextId("i", record.items);
        question.decides.push(id);
        record.items.push(
            meetingItemSchema.parse({
                id,
                kind: "speaker-range",
                label: line.label,
                fromSec: line.fromSec,
                toSec: line.fromSec,
                speaker: answer,
                status: "confirmed",
                rules: [...question.rules, MeetingRule.User],
                suggestedAt: now,
                decidedAt: now,
                evidence: {
                    transcriptLine: line.index,
                    endSec: line.endSec,
                    replacedRange: { item: naming.id, ...(naming.decision ? { token: naming.decision.token } : {}) },
                },
            })
        );
    }
}
