import type { Span } from "./channel";
import type { SaidWord, Turn } from "./detector";

/** A question and what the other person said after it, each with the words as they were said. */
export interface Exchange {
    id: string;
    question: Said;
    answer: Said;
}

export interface Said extends Span {
    speaker: string;
    text: string;
}

/** Words that open a question in Czech, Slovak and English, for a transcript without question marks. */
const ASKS = new Set(
    `kdo co kdy kde kam kudy odkud proč jak jaký jaká jaké který která které kolik čí zda
    kto čo kedy kde kam odkiaľ prečo ako aký aká aké ktorý ktorá ktoré koľko či
    who what when where why how which whose did do does is are was were have has can could would will should`
        .split(/\s+/u)
        .filter(Boolean)
);
/** An "aha" between two sentences of the other one is no answer and no question. */
const LEAST_WORDS = 3;

const plain = (text: string): string => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The stretches in which one speaker talks, over his own short breaks and the short words of the others. */
function saidInTurns(words: readonly SaidWord[], turns: readonly Turn[]): Said[] {
    const all: Said[] = [];

    for (const turn of [...turns].sort((a, b) => a.fromSec - b.fromSec)) {
        const own = words.filter(
            ({ speaker, fromSec, toSec }) => speaker === turn.speaker && fromSec < turn.toSec && toSec > turn.fromSec
        );

        if (own.length < LEAST_WORDS) {
            continue;
        }

        const text = own.map((word) => word.text).join(" ");
        const last = all.at(-1);

        if (last?.speaker === turn.speaker) {
            last.text = `${last.text} ${text}`;
            last.toSec = own[own.length - 1].toSec;
        } else {
            all.push({ speaker: turn.speaker, text, fromSec: own[0].fromSec, toSec: own[own.length - 1].toSec });
        }
    }

    return all;
}

/** Whether its last sentence asks: by its mark, or by its first word where the transcript has no marks. */
function asks(text: string): boolean {
    const sentences = text.split(/(?<=[.!?…])\s+/u).filter(Boolean);
    const last = sentences.at(-1) ?? "";
    return /\?["“”']?$/u.test(last) || (!/[.!?…]/u.test(text) && ASKS.has(plain(text.split(/\s+/u)[0] ?? "")));
}

/** Each question beside its answer. What cannot be paired for sure is left out: a wrong pair makes an honest answer look like a dodge. */
export function exchangesOf(words: readonly SaidWord[], turns: readonly Turn[]): Exchange[] {
    const said = saidInTurns(words, turns);
    return said.flatMap((question, i) => {
        const answer = said[i + 1];
        return answer && asks(question.text)
            ? [{ id: `exchange/${question.fromSec.toFixed(2)}`, question, answer }]
            : [];
    });
}

/**
 * Where a quote stands in the words, without regard to case and marks; null when nobody said it. With `within`, only the
 * words of that span count, so a phrase that is said twice is found in the right exchange.
 */
export function placeOf(
    quote: string,
    words: readonly SaidWord[],
    within?: Span
): (Span & { speaker: string | null }) | null {
    const wanted = quote.split(/\s+/u).map(plain).filter(Boolean);
    const said = words.filter(
        ({ text, fromSec, toSec }) =>
            plain(text) !== "" && (!within || (fromSec >= within.fromSec && toSec <= within.toSec))
    );

    for (let start = 0; wanted.length > 0 && start + wanted.length <= said.length; start++) {
        if (wanted.every((word, i) => word === plain(said[start + i].text))) {
            const found = said.slice(start, start + wanted.length);
            const speakers = new Set(found.map(({ speaker }) => speaker));
            return {
                fromSec: found[0].fromSec,
                toSec: found[found.length - 1].toSec,
                speaker: speakers.size === 1 ? found[0].speaker : null,
            };
        }
    }

    return null;
}
