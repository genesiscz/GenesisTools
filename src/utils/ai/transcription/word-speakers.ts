import type { SaidWord, Turn } from "@genesiscz/utils/video/measure/detector";

/** How much of the word a turn covers; a word without a length is covered by the turn that holds its moment. */
function covered(word: SaidWord, turn: Turn): number {
    if (word.toSec <= word.fromSec) {
        return word.fromSec >= turn.fromSec && word.fromSec < turn.toSec ? 1 : 0;
    }

    return Math.max(0, Math.min(word.toSec, turn.toSec) - Math.max(word.fromSec, turn.fromSec));
}

/** Never fills from the nearest turn: a word without a turn has no speaker, and one that two share equally has none. */
export function speakersOfWords(words: readonly SaidWord[], turns: readonly Turn[]): SaidWord[] {
    return words.map((word) => {
        const shares = new Map<string, number>();

        for (const turn of turns) {
            const share = covered(word, turn);

            if (share > 0) {
                shares.set(turn.speaker, (shares.get(turn.speaker) ?? 0) + share);
            }
        }

        const [best, second] = [...shares].sort((a, b) => b[1] - a[1]);
        const isClear = best && (!second || best[1] - second[1] > 1e-6);
        return { ...word, speaker: isClear ? best[0] : null };
    });
}
