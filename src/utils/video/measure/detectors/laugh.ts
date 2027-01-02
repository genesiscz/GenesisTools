import { basisOf } from "../basis";
import { indexesOf, timeAt } from "../channel";
import { detector } from "../detector";
import { LAUGH_SCORE, spansOver } from "../heard";
import type { Draft } from "../reading";

export const laugh = detector({
    id: "laugh",
    title: "Laughter",
    version: 1,
    group: "heard",
    about: "sound",
    science: "laugh",
    needs: { scores: { read: "channel", name: "sound.laugh" } },
    params: { leastScore: LAUGH_SCORE },
    say: (own) =>
        `where Apple's sound classifier gives laughter a score of ${own.leastScore} or more, in windows of 1.5 s; windows that overlap are one laugh`,
    read({ scores }, own, { of }) {
        const found = spansOver(scores, own.leastScore).map((span): Draft => {
            const { from, to } = indexesOf(scores.clock, span);
            const score = Math.max(...scores.values.slice(from, to));
            const when = { ...span, peakSec: timeAt(scores.clock, scores.values.indexOf(score, from)) };
            return {
                quantity: "likeness",
                of,
                when,
                shape: { kind: "event" },
                outcome: {
                    state: "measured",
                    value: score,
                    error: { unknown: "the classifier gives a score and no error" },
                },
                against: null,
                basis: basisOf([scores], when),
                assumes: [],
                say: "laughter is heard, and the sound does not say whose it is",
            };
        });
        return { found, windows: scores.values.length };
    },
});
