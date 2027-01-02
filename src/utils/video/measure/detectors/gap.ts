import { basisOf } from "../basis";
import { detector, isMissing } from "../detector";
import type { Draft, Outcome } from "../reading";
import { lengthOutcome, QUIET, sayQuiet, silencesOf } from "../silence";
import { againstOthers, assumesNoCut, edgeSec, edgesError, spanOf, timeOutcome } from "./shared";

const OVERLAP_ERROR = "two voices at once: the level cannot part them, and the speaker finder gave the edges";

export const gap = detector({
    id: "gap",
    title: "Time before an answer",
    version: 4,
    group: "voice",
    about: "speaker",
    science: "gap",
    needs: { level: { read: "channel", name: "sound.level" }, turns: { read: "turns", leastSpeakers: 2 } },
    params: { ...QUIET, leastTurnSec: 1, mostSec: 8, reachSec: 0.3, touchSec: 0.25 },
    say: (own) =>
        `from the last sound of the other speaker to the first sound of this one, between turns of ${own.leastTurnSec} s or more and up to ${own.mostSec} s; below 0 when both talk; silence is where ${sayQuiet(own)}`,
    read({ level, turns }, own, { of, cuts }) {
        const silences = silencesOf(level, { turns }, own);

        if (isMissing(silences)) {
            return silences;
        }

        const long = turns
            .filter(({ fromSec, toSec }) => toSec - fromSec >= own.leastTurnSec)
            .sort((a, b) => a.fromSec - b.fromSec);
        const found = long.flatMap((mine, index) => {
            const before = long[index - 1];

            // A turn that ends inside the other one is a sound of a listener and no answer.
            if (
                !before ||
                of !== `speaker:${mine.speaker}` ||
                before.speaker === mine.speaker ||
                mine.toSec <= before.toSec
            ) {
                return [];
            }

            const from = before.toSec - own.reachSec;
            const to = mine.fromSec + own.reachSec;
            const [silence] = silences
                .filter((entry) => from < to && entry.toSec > from && entry.fromSec < to)
                .sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec));
            let when = spanOf(Math.min(before.toSec, mine.fromSec), Math.max(before.toSec, mine.fromSec));
            let outcome: Outcome;

            if (silence) {
                when = spanOf(silence.fromSec, silence.toSec);
                outcome = lengthOutcome(silence, own);
            } else if (mine.fromSec < before.toSec) {
                outcome = { state: "measured", value: mine.fromSec - before.toSec, error: { unknown: OVERLAP_ERROR } };
            } else if (mine.fromSec - before.toSec <= own.touchSec) {
                outcome = { state: "measured", value: 0, error: edgesError(level) };
            } else {
                outcome = { state: "inconclusive", because: "the sound between the two turns never fell to silence" };
            }

            const length = outcome.state === "measured" ? Math.abs(outcome.value) : when.toSec - when.fromSec;
            return length > own.mostSec ? [] : [{ when, outcome: timeOutcome(outcome, when, cuts) }];
        });
        const measured = found.flatMap(({ when, outcome }) =>
            outcome.state === "measured" ? [{ value: outcome.value, when }] : []
        );
        const { against, baselines } = againstOthers(measured, {
            name: "gap",
            of,
            quantity: "gap",
            noise: Math.SQRT2 * edgeSec(level),
        });
        let next = 0;

        return {
            windows: measured.length,
            baselines,
            found: found.map(({ when, outcome }): Draft => {
                const overlaps = outcome.state === "measured" && outcome.value < 0;
                return {
                    quantity: "gap",
                    of,
                    when,
                    shape: { kind: "event" },
                    outcome,
                    against: outcome.state === "measured" ? against[next++] : null,
                    basis: basisOf([level], when),
                    assumes: assumesNoCut(cuts),
                    say: overlaps ? "starts while the other still speaks" : "answers the other speaker",
                };
            }),
        };
    },
});
