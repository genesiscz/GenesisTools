import type { SpokenWord } from "@genesiscz/utils/ai/types";

/**
 * A voice says "v moři" in one breath, and some engines give the whole time to "v" and none to "moři". Such words share
 * the time by their letters, so that each one can be shown while it is heard. The count and the order stay.
 */
export function withOwnTimes(words: readonly SpokenWord[]): SpokenWord[] {
    const breaths: SpokenWord[][] = [];

    for (const word of words) {
        const last = breaths.at(-1);

        if (last && (word.end <= word.start || endOf(last) <= last[0].start)) {
            last.push(word);
        } else {
            breaths.push([word]);
        }
    }

    return breaths.flatMap((breath) => {
        if (breath.length === 1) {
            return breath;
        }

        const from = breath[0].start;
        const perLetter = (endOf(breath) - from) / breath.reduce((sum, { word }) => sum + word.length, 0);
        let at = from;
        return breath.map((word) => {
            const start = at;
            at += word.word.length * perLetter;
            return { ...word, start, end: at };
        });
    });
}

const endOf = (breath: readonly SpokenWord[]) => Math.max(...breath.map(({ end }) => end));
