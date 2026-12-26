import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { type NewQuestion, NONE_OF_THESE, type QuestionContext, type QuestionItem } from "../../questions";
import { aboutVoice, onLineOfSeveral, wholeVoiceQuestions } from "./WholeVoiceQuestions";

interface VoiceAnswers {
    /** The answers that name a person, or nobody of the choices. */
    readonly named: readonly QuestionItem[];
    /** The questions whose clip had several people: they closed without a person. */
    readonly several: readonly QuestionItem[];
}

/** Every question about the voice that somebody answered, by what the answer said. */
function answersAbout(items: readonly MeetingItem[], voice: string, context: QuestionContext): VoiceAnswers {
    const asked = items.filter((item): item is QuestionItem => aboutVoice(item) && item.evidence?.voiceGroup === voice);
    const heardByMany = new Set(items.filter((item) => onLineOfSeveral(item, context)).map(({ id }) => id));
    return {
        named: asked.filter(({ status }) => status === "confirmed"),
        several: asked.filter(
            ({ status, evidence, decides }) =>
                status === "rejected" && evidence?.retired === undefined && decides.some((id) => heardByMany.has(id))
        ),
    };
}

/** Why the voice asks again: the answer does not fit the rest of the voice. */
function reasonOf({ named, several }: VoiceAnswers): string | undefined {
    const answer = named.at(-1)?.answer;
    if (answer === undefined) {
        return several.length > 0
            ? "You said that several people speak in the last clip of this voice. This is another clip."
            : undefined;
    }

    const said =
        answer.toLowerCase() === NONE_OF_THESE
            ? "You said that the last clip of this voice is nobody of these people"
            : `You gave the last clip of this voice to ${answer}`;
    return `${said}, but the rest of the voice sounds like somebody else. This is another clip.`;
}

/**
 * One more question about a voice whose answer says nothing of the rest of it: it does not fit
 * (`AnsweredVoice.unproven`), or the clip had several people. The answer is about that line and no other, so without
 * this question the name that somebody just refused would stay on the rest of the voice for good, and a voice without a
 * name would never get one. The played line is decided, so the question plays another one. After the second answer
 * nothing asks again.
 */
export function secondClipQuestions(items: readonly MeetingItem[], context: QuestionContext): NewQuestion[] {
    return [...(context.voiceNames?.voices.values() ?? [])].flatMap(({ voice, contested }) => {
        const answers = answersAbout(items, voice, context);
        const { named, several } = answers;
        if (several.length === 0 ? contested !== 1 : named.length + several.length > 1) {
            return [];
        }

        const reason = reasonOf(answers);
        const others = items.filter((item) => ![...named, ...several].some((one) => one === item));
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

        const answers = answersAbout(items, voice, context);
        const again = answers.several.length > 0 || context.voiceNames?.voices.get(voice)?.contested;
        const reason = again ? reasonOf(answers) : undefined;
        if (reason && !item.question.startsWith(reason)) {
            item.question = `${reason} ${item.question}`;
        }
    }
}
