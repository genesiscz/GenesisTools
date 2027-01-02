import { standsOut } from "../chance";
import { detector, type SaidWord, wordsOf } from "../detector";
import type { Draft } from "../reading";
import { againstOthers, spanOf, wordBasis } from "./shared";

const UNKNOWN = { unknown: "counted in a transcript, whose word times have no known error" };

export const pace = detector({
    id: "pace",
    title: "Speech rate",
    version: 1,
    group: "words",
    about: "speaker",
    science: "pace",
    needs: { words: { read: "words", heard: true } },
    // A rate settles after about 41 syllables (arantes-2017-2), which are some 30 words.
    params: { leastWords: 30, pauseSec: 0.25, leastSpread: 10 },
    say: (own) =>
        `words a minute of one speaker without the pauses (articulation rate): every time of ${own.pauseSec} s or more without a word of this speaker is taken out; a run of ${own.leastWords} words is named when it stands further from the other runs of this speaker than chance puts one of so many`,
    read({ words }, own, { of }) {
        const mine = wordsOf(words, of).sort((a, b) => a.fromSec - b.fromSec);

        if (mine.length < own.leastWords) {
            return { missing: `${mine.length} heard words of this speaker, ${own.leastWords} are needed` };
        }

        const spokenSec = (said: readonly SaidWord[]): number => {
            let sum = 0;
            let end = Number.NEGATIVE_INFINITY;

            for (const word of said) {
                sum += word.fromSec - end >= own.pauseSec ? word.toSec - word.fromSec : Math.max(0, word.toSec - end);
                end = Math.max(end, word.toSec);
            }

            return sum;
        };
        const rateOf = (said: readonly SaidWord[]) => {
            const seconds = spokenSec(said);
            return {
                value: seconds > 0 ? (60 * said.length) / seconds : 0,
                when: spanOf(said[0].fromSec, said[said.length - 1].toSec),
                count: said.length,
            };
        };
        const count = Math.floor(mine.length / own.leastWords);
        // The words that are left over join the last run.
        const runs = Array.from({ length: count }, (_, i) =>
            rateOf(mine.slice(i * own.leastWords, i === count - 1 ? undefined : (i + 1) * own.leastWords))
        ).filter(({ value }) => value > 0);
        const whole = rateOf(mine);

        if (whole.value === 0) {
            return { missing: "the words have no length in time" };
        }

        const { against, baselines } = againstOthers(runs, {
            name: "pace",
            of,
            quantity: "pace",
            noise: own.leastSpread,
        });
        const draft = (rate: typeof whole, say: string, compared: Draft["against"]): Draft => ({
            quantity: "pace",
            of,
            when: rate.when,
            shape: { kind: "event" },
            outcome: { state: "measured", value: rate.value, error: UNKNOWN },
            against: compared,
            basis: wordBasis(rate.count),
            assumes: [],
            say,
        });
        const unusual = runs.flatMap((run, i) => {
            const compared = against[i];

            if (!compared || !standsOut({ ...compared, runs: runs.length - 1 })) {
                return [];
            }

            return [draft(run, compared.difference < 0 ? "speaks slower here" : "speaks faster here", compared)];
        });

        return {
            windows: runs.length,
            baselines,
            found: [draft(whole, "the speech rate over all of it", null), ...unusual],
        };
    },
});
