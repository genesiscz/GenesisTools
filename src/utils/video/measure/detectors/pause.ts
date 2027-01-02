import { basisOf } from "../basis";
import { detector, isMissing, wordsOf } from "../detector";
import type { Draft } from "../reading";
import { lengthOutcome, QUIET, sayQuiet, silencesOf } from "../silence";
import { againstOthers, assumesNoCut, edgeSec, spanOf, timeOutcome } from "./shared";

export const pause = detector({
    id: "pause",
    title: "Pauses",
    version: 4,
    group: "voice",
    about: "speaker",
    science: "pause",
    needs: {
        level: { read: "channel", name: "sound.level" },
        words: { read: "words", heard: true },
        turns: { read: "turns", leastSpeakers: 1 },
    },
    params: { ...QUIET, leastSec: 0.25, mostSec: 8 },
    say: (own) =>
        `a silence of ${own.leastSec} to ${own.mostSec} s between two words of one speaker, in which nobody else speaks: ${sayQuiet(own)}`,
    read({ level, words, turns }, own, { of, cuts }) {
        const silences = silencesOf(level, { turns, words }, own);

        if (isMissing(silences)) {
            return silences;
        }

        const middle = ({ fromSec, toSec }: { fromSec: number; toSec: number }) => (fromSec + toSec) / 2;
        const spoken = [...words].sort((a, b) => middle(a) - middle(b));
        const mine = new Set(wordsOf(words, of));
        const others = turns.filter(({ speaker }) => of !== `speaker:${speaker}`);
        const found = silences.flatMap((silence) => {
            // The steps of the clock do not add up to exactly 0.25.
            const sec = silence.toSec - silence.fromSec;

            if (sec < own.leastSec - 1e-6 || sec > own.mostSec) {
                return [];
            }

            const next = spoken.findIndex((word) => middle(word) > middle(silence));
            const before = spoken[next - 1];
            const after = spoken[next];
            const isHis = before && after && mine.has(before) && mine.has(after);

            if (!isHis || others.some((turn) => turn.fromSec < silence.toSec && turn.toSec > silence.fromSec)) {
                return [];
            }

            return [
                {
                    quote: `${before.text} ... ${after.text}`,
                    when: spanOf(silence.fromSec, silence.toSec),
                    outcome: timeOutcome(lengthOutcome(silence, own), silence, cuts),
                },
            ];
        });
        const measured = found.flatMap(({ when, outcome }) =>
            outcome.state === "measured" ? [{ value: outcome.value, when }] : []
        );
        const { against, baselines } = againstOthers(measured, {
            name: "pause",
            of,
            quantity: "pause",
            noise: Math.SQRT2 * edgeSec(level),
        });
        let next = 0;

        return {
            windows: measured.length,
            baselines,
            found: found.map(
                ({ when, outcome, quote }): Draft => ({
                    quantity: "pause",
                    of,
                    when,
                    shape: { kind: "event" },
                    outcome,
                    against: outcome.state === "measured" ? against[next++] : null,
                    basis: basisOf([level], when),
                    assumes: assumesNoCut(cuts),
                    quote,
                    say: "a pause inside the speaker's own speech",
                })
            ),
        };
    },
});
