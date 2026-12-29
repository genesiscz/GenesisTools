/** Longer than this between two words is a pause. */
const PAUSE_SEC = 0.35;
const ENDS = /[.!?…]$/u;

/** The words as they are said together: up to a pause or the end of a sentence. */
export function phrasesOf<W extends { fromSec: number; toSec: number; text: string }>(words: readonly W[]): W[][] {
    const phrases: W[][] = [];

    for (const word of words) {
        const last = phrases.at(-1);
        const before = last?.at(-1);

        if (last && before && word.fromSec - before.toSec < PAUSE_SEC && !ENDS.test(before.text)) {
            last.push(word);
        } else {
            phrases.push([word]);
        }
    }

    return phrases;
}
