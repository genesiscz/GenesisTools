import { SOURCE_FACTS } from "@genesiscz/utils/meetings/sources";
import { z } from "zod";
import { MARKS_VERDICTS } from "./own-recording/marks-check-schema";

export const sourceFactReportSchema = z.object({
    fact: z.enum(SOURCE_FACTS),
    /** The fact in words: "Speaking marks". */
    label: z.string(),
    /** `whole`: nothing worth a word is missing. */
    state: z.enum(["whole", "part", "none"]),
    /** The seconds of the meeting it covers; absent for a fact without a time (the people). */
    coveredSec: z.number().optional(),
    /** The lines, or the people. */
    count: z.number().int().optional(),
    /** What is there, or why nothing is, in sentences for a person. */
    text: z.string(),
});
export type SourceFactReport = z.infer<typeof sourceFactReportSchema>;

export const meetingSourcesReportSchema = z.object({
    meeting: z.string(),
    /** The length of the meeting on the clock of its lines. */
    lengthSec: z.number(),
    sources: z.array(
        z.object({
            id: z.string(),
            label: z.string(),
            /** Its words are the lines of the transcript. Exactly one source owns them, or none. */
            ownsWords: z.boolean(),
            facts: z.array(sourceFactReportSchema),
        })
    ),
    /** The facts that the sources together do not cover, without those that this meeting cannot have. */
    incomplete: z.array(z.enum(SOURCE_FACTS)),
    /** Whether the marks that our own recorder read can be believed; absent when it read no call window. */
    marks: z.object({ verdict: z.enum(MARKS_VERDICTS), text: z.string() }).optional(),
    /** One line for a closed block. */
    summary: z.string(),
});
export type MeetingSourcesReport = z.infer<typeof meetingSourcesReportSchema>;
export type SourceReport = MeetingSourcesReport["sources"][number];
