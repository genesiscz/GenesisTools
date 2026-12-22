import { MODEL_RUNS } from "@genesiscz/utils/meetings/config";
import { z } from "zod";
import { MODEL_REFUSALS } from "./models/types";

/** The file in a meeting's folder that holds its one saved summary. */
export const SUMMARY_FILE = "summary.json";

const count = z.number().int().nonnegative();

const citedLineSchema = z
    .object({
        /** The line's index in the source transcript: the address the items and `--line` use. */
        line: count,
        startSec: z.number().optional(),
        /** `startSec` on the meeting clock. */
        at: z.string().optional(),
        /** As the transcript showed it, so a guessed name keeps its mark (`[Name: 60 %]`). */
        speaker: z.string(),
        text: z.string(),
    })
    .meta({ title: "CitedLine" });

const pointSchema = z
    .object({
        text: z.string(),
        lines: z.array(citedLineSchema).min(1),
    })
    .meta({ title: "SummaryPoint" });

/** The saved summary of one meeting: `summary.json` in its folder. */
export const meetingSummarySchema = z.object({
    version: z.literal(1),
    meeting: z.string(),
    madeAt: z.string(),
    /** What was read: a digest of the corrected transcript, and its count of lines. */
    transcript: z.object({ revision: z.string(), lines: count }),
    /** The log of the model call (`tools meetings models call <meeting> <id>`). */
    call: z.string(),
    model: z.string().optional(),
    decisions: z.array(pointSchema),
    asks: z.array(
        pointSchema.extend({
            /** Who has to do it. `guess` when no cited line shows the name; absent when the model named nobody. */
            owner: z.object({ name: z.string(), guess: z.boolean() }).optional(),
        })
    ),
    questions: z.array(pointSchema),
    /** Points of the model's answer that cited no line or a line that does not exist. */
    dropped: count,
});
export type MeetingSummary = z.infer<typeof meetingSummarySchema>;
export type SummaryPoint = z.infer<typeof pointSchema>;
export type SummaryAsk = MeetingSummary["asks"][number];
export type CitedLine = z.infer<typeof citedLineSchema>;

export const OLDER_SUMMARY_TEXT = "Made from an older version of the transcript.";

export const summaryReadSchema = z.object({
    meeting: z.string(),
    title: z.string(),
    /** `unknown`: there is a summary, and the transcript cannot be read now to compare. */
    state: z.enum(["none", "current", "older", "unknown"]),
    /** What the state means to a reader; absent for `current`. */
    note: z.string().optional(),
    summary: meetingSummarySchema.optional(),
});
export type SummaryRead = z.infer<typeof summaryReadSchema>;

const refusalSchema = z.object({ code: z.enum(MODEL_REFUSALS), text: z.string() });

export const summaryPreviewSchema = z.object({
    meeting: z.string(),
    title: z.string(),
    lines: count,
    runs: z.enum(MODEL_RUNS),
    account: z.object({ id: z.string(), name: z.string(), provider: z.string(), billing: z.string() }).optional(),
    model: z.string().optional(),
    /** An estimate on the high side, and the most the answer may take. */
    tokens: z.object({ inputMax: count, answerMax: count }),
    maxListPriceUsd: z.number().optional(),
    /** The saved summary a new one would replace. */
    replaces: z.object({ madeAt: z.string(), state: summaryReadSchema.shape.state }).optional(),
    /** Why the model would not be asked as the settings are now. */
    refusal: refusalSchema.optional(),
});
export type SummaryPreview = z.infer<typeof summaryPreviewSchema>;

export const summaryMadeSchema = z.discriminatedUnion("made", [
    z.object({ made: z.literal(true), summary: meetingSummarySchema }),
    z.object({
        made: z.literal(false),
        /** `exists`: a summary is saved, and the call did not say to replace it. */
        code: z.enum([...MODEL_REFUSALS, "exists"]),
        text: z.string(),
        /** The log of the call, when one was begun. */
        call: z.string().optional(),
    }),
]);
export type SummaryMade = z.infer<typeof summaryMadeSchema>;
