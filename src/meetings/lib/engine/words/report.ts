import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { z } from "zod";
import { askedInAnother, sharedVoiceSchema } from "../../shared-voices/evidence";
import { voiceFindingOf, voiceFindingSchema } from "./finding";

/** One anonymous voice of a meeting, and why its lines show the name they show. */
export const voiceReportSchema = voiceFindingSchema.extend({
    voice: z.string(),
    /** The guess the voice's lines show. Absent for a voice that shows its number (`shownAs`). */
    person: z.string().optional(),
    confidence: z.number().optional(),
    /** The lines that show it, and the first of them. */
    lines: z.number().int(),
    firstLine: z.number().int().optional(),
    /** The open question about the whole voice. */
    question: z.string().optional(),
    /** The question about this voice is asked in another meeting where the same voice speaks. */
    askedIn: sharedVoiceSchema.shape.askedIn,
});
export type VoiceReport = z.infer<typeof voiceReportSchema>;

/** The voices behind the open guesses of a record, the voice with the most lines first. */
export function voiceReports(record: Pick<MeetingRecord, "items">): VoiceReport[] {
    const reports = new Map<string, VoiceReport>();
    const questions = new Map<string, string>();
    for (const item of record.items) {
        const finding = voiceFindingOf(item.evidence);
        const voice = item.evidence?.voiceGroup;
        if (!finding || typeof voice !== "string" || item.status !== "suggested") {
            continue;
        }

        if (item.kind === "question") {
            questions.set(voice, item.id);
            continue;
        }

        if (item.kind !== "speaker-range") {
            continue;
        }

        const line = item.evidence?.transcriptLine;
        const report = reports.get(voice) ?? { ...finding, voice, lines: 0 };
        report.lines += 1;
        if (typeof line === "number") {
            report.firstLine = Math.min(report.firstLine ?? line, line);
        }

        // A line carries less than its voice (`mainVoiceConfidence`). A range from before that kept only its own.
        if (item.speaker && item.evidence?.mainVoice === undefined) {
            const { voiceConfidence } = item.evidence ?? {};
            report.person ??= item.speaker;
            report.confidence ??= typeof voiceConfidence === "number" ? voiceConfidence : item.confidence;
        }

        reports.set(voice, report);
    }

    return [...reports.values()]
        .map((report) => {
            const question = questions.get(report.voice);
            const askedIn = question ? undefined : askedInAnother(record.items, report.voice);
            return { ...report, ...(question ? { question } : {}), ...(askedIn ? { askedIn } : {}) };
        })
        .sort((a, b) => b.lines - a.lines);
}
