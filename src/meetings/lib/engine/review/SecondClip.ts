import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { type NewQuestion, NONE_OF_THESE, type QuestionContext, type QuestionItem } from "../../questions";
import { aboutVoice, wholeVoiceQuestions } from "./WholeVoiceQuestions";

const answeredAbout = (item: MeetingItem, voice: string): item is QuestionItem =>
    aboutVoice(item) && item.status === "confirmed" && item.evidence?.voiceGroup === voice;

/** Why the voice asks again: the answer was about a clip that does not sound like the rest of the voice. */
function reasonOf(items: readonly MeetingItem[], voice: string): string | undefined {
    const answer = items.findLast((item) => answeredAbout(item, voice))?.answer;
    if (answer === undefined) {
        return undefined;
    }

    const said =
        answer.toLowerCase() === NONE_OF_THESE
            ? "You said that the last clip of this voice is nobody of these people"
            : `You gave the last clip of this voice to ${answer}`;
    return `${said}, but that clip does not sound like the rest of the voice. This is another clip.`;
}

/**
 * One more question about a voice whose answer was about a line that does not sound like it. The answer names that line
 * and no other, so without this question the name that somebody just refused would stay on the rest of the voice for
 * good. The played line is decided, so the question plays another one. After the second answer nothing asks again.
 */
export function secondClipQuestions(items: readonly MeetingItem[], context: QuestionContext): NewQuestion[] {
    const contested = [...(context.voiceNames?.voices.values() ?? [])].filter((voice) => voice.contested === 1);
    return contested.flatMap(({ voice }) => {
        const others = items.filter((item) => !answeredAbout(item, voice));
        const reason = reasonOf(items, voice);
        return wholeVoiceQuestions(others, context)
            .filter((question) => question.evidence?.voiceGroup === voice)
            .map((question) => (reason ? { ...question, question: `${reason} ${question.question}` } : question));
    });
}

/** Keeps that reason on an open second question, whose text a run writes again. */
export function explainSecondClips(items: readonly MeetingItem[], context: QuestionContext): void {
    for (const item of items) {
        const voice = item.evidence?.voiceGroup;
        if (!aboutVoice(item) || item.status !== "suggested" || typeof voice !== "string") {
            continue;
        }

        const reason = context.voiceNames?.voices.get(voice)?.contested ? reasonOf(items, voice) : undefined;
        if (reason && !item.question.startsWith(reason)) {
            item.question = `${reason} ${item.question}`;
        }
    }
}
