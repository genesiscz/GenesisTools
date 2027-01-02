import { detector, wordsOf } from "../detector";
import type { Draft } from "../reading";
import { spanOf, wordBasis } from "./shared";

const bare = (text: string): string =>
    text
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, "");

export const repeats = detector({
    id: "repeats",
    title: "Same words again",
    version: 1,
    group: "words",
    about: "speaker",
    science: "repeats",
    needs: { words: { read: "words", heard: false } },
    params: { mostWords: 4, withinSec: 3 },
    say: (own) =>
        `the same 1 to ${own.mostWords} words of one speaker said again at once, each time within ${own.withinSec} s; case and punctuation do not count`,
    read({ words }, own, { of }) {
        const mine = wordsOf(words, of)
            .map((word) => ({ ...word, bare: bare(word.text) }))
            .filter((word) => word.bare !== "")
            .sort((a, b) => a.fromSec - b.fromSec);

        const timesAt = (start: number, size: number): number => {
            let times = 1;

            while (start + (times + 1) * size <= mine.length) {
                const next = start + times * size;
                const isSame = mine.slice(next, next + size).every((word, i) => word.bare === mine[start + i].bare);

                if (!isSame || mine[next].fromSec - mine[next - 1].toSec > own.withinSec) {
                    break;
                }

                times++;
            }

            return times;
        };

        const found: Draft[] = [];

        for (let i = 0; i < mine.length; i++) {
            let size = 1;
            let times = 1;

            // The longest stretch wins; of two as long, the shorter phrase: "no no no no" is four times "no".
            for (let words = 1; words <= own.mostWords; words++) {
                const here = timesAt(i, words);

                if (here > 1 && (times === 1 || here * words > times * size)) {
                    size = words;
                    times = here;
                }
            }

            if (times === 1) {
                continue;
            }

            const said = mine.slice(i, i + size * times);
            const when = { ...spanOf(said[0].fromSec, said[said.length - 1].toSec), peakSec: said[0].fromSec };
            found.push({
                quantity: "repeats",
                of,
                when,
                shape: { kind: "event" },
                outcome: {
                    state: "measured",
                    value: times,
                    error: { unknown: "counted in a transcript, which can miss a repeated word" },
                },
                against: null,
                basis: wordBasis(said.length),
                assumes: [],
                quote: said.map((word) => word.text).join(" "),
                say: "says the same again",
            });
            i += size * times - 1;
        }

        return { found, windows: mine.length };
    },
});
