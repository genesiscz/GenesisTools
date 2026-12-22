import { formatCount } from "@genesiscz/utils/format";
import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";
import type { QuestionItem } from "../questions";
import { singleSpeaker } from "../voice-samples";

/** Why the question about a voice is closed while the question of another meeting asks about the same voice. */
export const ASKED_ELSEWHERE = "asked-in-another-meeting";

const memberSchema = z.object({
    meeting: z.string(),
    voice: z.string(),
    seconds: z.number(),
    question: z.string().optional(),
});
export type SharedVoiceMember = z.infer<typeof memberSchema>;

export const sharedVoiceSchema = z.object({
    /** The voices of all meetings that are this one unknown person, this meeting's own among them. */
    voices: z.array(memberSchema).min(1),
    /** The question that asks for all of them. Absent: this one does. */
    askedIn: z
        .object({
            meeting: z.string(),
            question: z.string(),
            /** The person it was answered with. The next run of this meeting compares the voice again. */
            answer: z.string().optional(),
        })
        .optional(),
});
/** What the question about a voice knows of the other meetings where the voice speaks (`evidence.sharedVoice`). */
export type SharedVoice = z.infer<typeof sharedVoiceSchema>;

export function sharedVoiceOf(item: Pick<MeetingItem, "evidence">): SharedVoice | undefined {
    const parsed = sharedVoiceSchema.safeParse(item.evidence?.sharedVoice);
    return parsed.success ? parsed.data : undefined;
}

/** Whether the question waits for the answer in another meeting. Nobody decided it. */
export function waitsElsewhere(question: QuestionItem): boolean {
    return question.status === "rejected" && !question.decision && question.evidence?.retired === ASKED_ELSEWHERE;
}

/** The one person a question was answered with, or nothing while it is open, skipped or answered "somebody else". */
export function answeredWith(question: QuestionItem): string | undefined {
    return question.status === "confirmed" && singleSpeaker(question.answer) ? question.answer : undefined;
}

/** Whether the answer in the other meeting is the name that the voice has here now. */
export function answeredAs(question: QuestionItem, person: string | undefined): boolean {
    const answer = sharedVoiceOf(question)?.askedIn?.answer;
    return answer !== undefined && person !== undefined && sameName(answer, person);
}

export const meetingsOf = ({ voices }: SharedVoice) => new Set(voices.map(({ meeting }) => meeting)).size;

function longText(seconds: number): string {
    return seconds < 90 ? formatCount(Math.round(seconds), "second") : formatCount(Math.round(seconds / 60), "minute");
}

/** How far a voice reaches, as its question says it first. A voice of one meeting says nothing. */
export function spanText(shared: SharedVoice | undefined): string {
    if (!shared || meetingsOf(shared) < 2) {
        return "";
    }

    const seconds = shared.voices.reduce((sum, voice) => sum + voice.seconds, 0);
    return `This voice speaks in ${meetingsOf(shared)} meetings, ${longText(seconds)} in all. `;
}

/** Gives a question what it now knows of the other meetings: its evidence, its first sentence, and whether it asks. */
export function shareQuestion(question: QuestionItem, shared: SharedVoice | undefined): void {
    const before = spanText(sharedVoiceOf(question));
    const text = question.question.startsWith(before) ? question.question.slice(before.length) : question.question;
    const { sharedVoice: _shared, retired: _retired, ...evidence } = question.evidence ?? {};
    question.question = `${spanText(shared)}${text}`;
    question.status = shared?.askedIn ? "rejected" : "suggested";
    question.evidence = {
        ...evidence,
        ...(shared ? { sharedVoice: shared } : {}),
        ...(shared?.askedIn ? { retired: ASKED_ELSEWHERE } : {}),
    };
}

/** Where the question about a voice of this meeting is asked instead, or nothing when it asks here or nowhere. */
export function askedInAnother(items: readonly MeetingItem[], voice: unknown): SharedVoice["askedIn"] {
    const question = items.find(
        (item) => item.kind === "question" && item.evidence?.voiceGroup === voice && waitsElsewhere(item)
    );
    return question && sharedVoiceOf(question)?.askedIn;
}

/** The same as a sentence for the lines of the voice. */
export function askedInText(
    askedIn: NonNullable<SharedVoice["askedIn"]>,
    name: (person: string) => string = (person) => person
): string {
    const { meeting, question, answer } = askedIn;
    return answer === undefined
        ? `The question who this is, is open in the meeting ${meeting} (${question}).`
        : `The same voice was named ${name(answer)} in the meeting ${meeting} (${question}).`;
}
