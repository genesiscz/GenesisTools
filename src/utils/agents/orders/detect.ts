import { ownPromptText } from "@genesiscz/utils/ai/transcripts/prompt-parts";

/**
 * Finds the sentences of a prompt that may be an order for longer than the task, or for more agents than the one that
 * reads it. A finder only: the agent judges the sentence, and most of what it finds is about the task at hand.
 */
export interface OrderHint {
    sentence: string;
    /** It names other agents or sessions, so the user may want them told. */
    others: boolean;
}

const AGENTS = "(?:sub-?agents?|agents?|sessions?|workers?|fixers?|threads?|claudes?)";
/** The plural alone: "tell the other session" passes one message on, and that is no order. */
const MANY = "(?:sub-?agents|agents|sessions|workers|fixers|threads|claudes)";
/** "all agents", "every other session", "the other agents", "tell the others". */
const OTHERS = new RegExp(
    `\\b(?:all|every|each|any)\\s+(?:of\\s+)?(?:(?:the|your|my|our|other|running|new|future|claude|codex|grok|[a-z]+tools)\\s+){0,3}${AGENTS}\\b` +
        `|\\bother\\s+${MANY}\\b|\\b(?:tell|notify|message|inform)\\s+(?:all|everyone|the\\s+others|them\\s+all)\\b`,
    "i"
);
/** Words that say by themselves that it lasts. */
const LASTS =
    /\bfrom now on\b|\bfrom here on\b|\bstanding (?:order|rule)\b|\bfor the rest of (?:the|this|today)\b|\b(?:until|unless) i (?:say|tell|ask|explicitly)\b|\bwithout (?:my (?:yes|ok|approval|permission|word)|asking me)\b|\bnext time\b|\bevery time\b/i;
/** "always" and "never" only where they open an instruction: "it never works" is a report, not an order. */
const ALWAYS =
    /(?:^|[,;:(]\s*|\b(?:pls|please|plz|and|but|so|you(?:\s+(?:should|must|can))?|agents?|also)\s+)(?:always|never|(?:do not|don'?t) ever)\s+(?!mind\b|been\b|was\b|had\b|has\b|works?\b|worked\b)[a-z]+/i;
/** A sentence that asks or tells about others is an order only with a word of duty in it. */
const DUTY =
    /\b(?:must|should|shall|need to|have to|has to|make sure|ensure|use|stop|don'?t|do not|never|always|only|no|tell|notify|message|inform)\b/i;
const QUESTION = /\?\s*$/;
const MAX_HINTS = 3;
const MAX_SENTENCE = 240;

/** The user's sentences: no quoted block, no code, no pasted text, no list of a tool. */
function sentencesOf(prompt: string): string[] {
    const own = (ownPromptText(prompt) ?? "")
        .replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, " ")
        .replace(/```[\s\S]*?```/g, " ")
        .split("\n")
        .filter((line) => !/^\s*(?:>|\/[a-z])/i.test(line));

    return own
        .flatMap((line) => line.split(/(?<=[.!?])\s+/))
        .map((sentence) => sentence.trim())
        .filter(Boolean);
}

export function orderHints(prompt: string): OrderHint[] {
    return sentencesOf(prompt)
        .flatMap((sentence) => {
            const others = OTHERS.test(sentence) && DUTY.test(sentence);

            if (QUESTION.test(sentence) || !(others || LASTS.test(sentence) || ALWAYS.test(sentence))) {
                return [];
            }

            return [
                {
                    sentence: sentence.length > MAX_SENTENCE ? `${sentence.slice(0, MAX_SENTENCE - 1)}…` : sentence,
                    others,
                },
            ];
        })
        .slice(0, MAX_HINTS);
}

/** Whether words of the user reach past the session that reads them. */
export function namesOthers(words: string): boolean {
    return OTHERS.test(words);
}
