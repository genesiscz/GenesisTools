import type { Span, Subject } from "../channel";
import type { SaidWord, Turn } from "../detector";
import { ownTurns } from "../evidence";
import type { Exchange } from "../exchange";
import { isInside, lengthOf } from "../spans";

/** A stretch of one speaker that is judged as one thing: an answer, or a piece of his speech. */
export interface Moment extends Span {
    /** "speaker:A/28.6": stable over runs. */
    id: string;
    of: Subject;
    question: string | null;
    said: string | null;
}

/** Shorter speech holds too little of a voice and of words to stand for anything. */
export const LEAST_MOMENT_SEC = 3;
/** Speech without a question is cut here, so that a monologue is not one moment. */
const MOST_SEC = 30;

export const momentAt = (
    speaker: string,
    { fromSec, toSec }: Span,
    question: string | null = null,
    said: string | null = null
): Moment => ({
    id: `speaker:${speaker}/${fromSec.toFixed(1)}`,
    of: `speaker:${speaker}`,
    fromSec,
    toSec,
    question,
    said,
});

function pieces(span: Span): Span[] {
    const count = Math.max(1, Math.round(lengthOf(span) / MOST_SEC));
    const step = lengthOf(span) / count;
    return Array.from({ length: count }, (_, i) => ({
        fromSec: span.fromSec + i * step,
        toSec: span.fromSec + (i + 1) * step,
    }));
}

const saidIn = (words: readonly SaidWord[] | null, speaker: string, { fromSec, toSec }: Span): string | null =>
    words
        ?.filter((word) => word.speaker === speaker && word.fromSec >= fromSec && word.fromSec < toSec)
        .map(({ text }) => text)
        .join(" ") || null;

/** The answers of each speaker, and the speech of a speaker whose answers nobody could pair with a question. A question itself is no moment: it states nothing. */
export function momentsOf({
    turns,
    words,
    exchanges,
}: {
    turns: readonly Turn[] | null;
    words: readonly SaidWord[] | null;
    exchanges: readonly Exchange[];
}): Moment[] {
    const speakers = [...new Set((turns ?? []).map(({ speaker }) => speaker))];
    const isQuestion = (turn: Turn) =>
        exchanges.some(
            ({ question }) =>
                question.speaker === turn.speaker &&
                isInside(turn, question.fromSec) &&
                lengthOf(question) > lengthOf(turn) / 2
        );
    return speakers
        .flatMap((speaker) => {
            const answers = exchanges.filter(({ answer }) => answer.speaker === speaker);
            return answers.length > 0
                ? answers.map(({ question, answer }) => momentAt(speaker, answer, question.text, answer.text))
                : ownTurns(turns ?? [], speaker)
                      .filter((span) => !isQuestion({ ...span, speaker }))
                      .flatMap(pieces)
                      .map((span) => momentAt(speaker, span, null, saidIn(words, speaker, span)));
        })
        .filter((moment) => lengthOf(moment) >= LEAST_MOMENT_SEC)
        .sort((a, b) => a.fromSec - b.fromSec);
}
