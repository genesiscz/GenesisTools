import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { AnswerAction, AnswerCheck } from "./decision-actions";
import { guardedSpeakerReview } from "./engine/evidence/attribution";
import { nameTokens, onePartNames, personKey } from "./listen-answers";
import { answerPeople, asksOneVoice } from "./question-answers";
import { itemsNamed, type QuestionItem } from "./questions";

/** The proposed answer of a term: its spelling, else the document line it reads aloud, else what it means. */
export function termValue(item: Extract<MeetingItem, { kind: "term" }>): string | undefined {
    return item.proposed ?? item.quote?.text ?? item.meaning;
}

/** The answer that the engine or the voice model gave a question: its first range's speaker, or its term's spelling. */
export function engineSuggestion(record: MeetingRecord, question: QuestionItem): string | undefined {
    const decided = itemsNamed(record, question.decides);
    const first = <K extends MeetingItem["kind"]>(kind: K) =>
        decided.find((item): item is Extract<MeetingItem, { kind: K }> => item.kind === kind);

    if (question.about === "speaker") {
        const range = first("speaker-range");
        return range && !guardedSpeakerReview(range) ? range.speaker : undefined;
    }

    const term = first("term");
    return term && termValue(term);
}

/** "As suggested" and its like, in English and Czech, over words without accents. */
const AS_SUGGESTED =
    /\b(?:as|like|what) (?:(?:you|it|i|was|is|were|have|had|the|agent) )*(?:suggest|propos)(?:ed|es?)?\b|\b(?:your|the) (?:suggestion|proposal)\b|\bjak(?:o)? (?:(?:jsi|js|si|jste|to|ty|vy) )*(?:navrh|doporuc)\w*|\b(?:dle|podle) (?:(?:tveho|vaseho) )?navrhu\b/;
const NOT_SO = /\b(?:not|no|never|instead|than|ne|neni|nikoli|misto|nez)\b/;

function agreesWithSuggestion(comment: string): boolean {
    const words = comment
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ");
    return AS_SUGGESTED.test(words) && !NOT_SO.test(words);
}

/** One answer, its voices without the way they were joined: "A, then B" and "A + B" are the same people. */
function answerKey(answer: string): string {
    return answer
        .split(/\s*,\s*then\s+|\s*[+,]\s*/u)
        .map(personKey)
        .join("+");
}

/**
 * What to ask back about an answer that was just saved, or nothing. `before` is the record and its question as they
 * were asked, `question` the same question after the answer. The answer stays saved while somebody is asked, so a client
 * that does not know the check loses nothing.
 */
export function answerCheck(options: {
    before: MeetingRecord;
    asked: QuestionItem;
    question: QuestionItem;
    action: AnswerAction;
    /** The entry that saved the answer: each choice replaces it. */
    token: string;
    people?: readonly string[];
    name?: (name: string) => string;
}): AnswerCheck | undefined {
    const { before, asked, question, action, token } = options;
    const nameOf = options.name ?? ((name: string) => name);
    const instead = (answer: string, extra: Partial<AnswerAction> = {}): AnswerAction => ({
        ...action,
        ...extra,
        answer,
        replaces: token,
    });

    if (question.status === "confirmed" && question.answer) {
        const suggested = asked.proposed?.answer ?? engineSuggestion(before, asked);
        // A changed answer is a new decision: only what is said with it counts, not the comment of the first one.
        const said = [action.replaces ? undefined : asked.comment, action.comment].filter(Boolean).join("\n");

        if (
            !suggested ||
            !agreesWithSuggestion(said) ||
            answerKey(nameOf(suggested)) === answerKey(question.answer) ||
            answerKey(suggested) === answerKey(action.answer)
        ) {
            return undefined;
        }

        const { segments: _segments, splitAtWords: _splitAtWords, ...plain } = instead(suggested);
        return {
            kind: "as-suggested",
            message: `The comment says "as suggested". The suggestion was ${nameOf(suggested)}, and the answer is ${question.answer}. Which one do you mean?`,
            choices: [
                { label: `${nameOf(suggested)} (the suggestion)`, action: plain },
                { label: `${question.answer} (the answer)` },
            ],
        };
    }

    if (question.status !== "suggested" || question.about !== "speaker" || action.newPerson) {
        return undefined;
    }

    const people = answerPeople(before, asked, options.people);
    const parts = onePartNames(action.answer, (name) => people.find((one) => personKey(one) === personKey(name)));
    const strangers = [...new Set(parts?.filter((part) => part.unknown).map((part) => part.name))];

    // No choice of a new person works where only one voice is played and the answer names several.
    if (!parts || strangers.length === 0 || (parts.length > 1 && asksOneVoice(asked))) {
        return undefined;
    }

    const [stranger] = strangers;
    // "Petr" can be a known Petr: each of them is offered before a new person.
    const known =
        strangers.length === 1
            ? [...new Set(people.filter((one) => nameTokens(one).includes(personKey(stranger!))).map(nameOf))]
            : [];
    const answerWith = (name: string) => parts.map((part) => (part.unknown ? name : part.name)).join(" + ");
    const added = strangers.join(" and ");
    return {
        kind: "new-person",
        message: known.length
            ? `Who is ${added}? Nobody in this meeting has only that name.`
            : `Add ${added} as ${strangers.length === 1 ? "a new person" : "new people"}? Nobody in this meeting has ${strangers.length === 1 ? "that name" : "those names"}.`,
        choices: [
            ...known.map((name) => ({ label: name, action: instead(answerWith(name)) })),
            {
                label: `Add ${added} as ${strangers.length === 1 ? "a new person" : "new people"}`,
                action: instead(action.answer, { newPerson: true }),
            },
            { label: "Keep it as a comment" },
        ],
    };
}
