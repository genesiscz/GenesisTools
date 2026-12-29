import { type FactsFile, factsOf } from "../facts";
import { gameSignalsIn, gameWordReader } from "../games/said";
import { gameStops } from "../motion";
import { FactCondition } from "./leaves";
import { type SignalId, type SignalSpan, signalSource } from "./signal-adapters";

/**
 * It happened HERE: what he plays stops from one second to the next, the sound jumps or the game writes that somebody
 * died, and he shows it. Each of them alone is a menu, a loud car or a hand that scratches a nose.
 */
export interface Happening {
    /** The second in which the picture of the game stopped. What happened is right before it. */
    atSec: number;
    /** How he shows it, the strongest sign. */
    shows: SignalSpan;
}

const SOUNDS = ["loud", "scream", "shout"] as const satisfies readonly SignalId[];
const SHOWN = ["hand-face", "arms-up", "fall-back", "scream", "shout", "laugh", "shoulder-shake", "smile"] as const;
const SOUND_OVER = 0.5;
const SHOWN_OVER = 0.4;
/** The sound comes with it; the hands go up when he has understood it. */
const SOUND_SEC = { before: 3, after: 1 };
const SHOWN_SEC = { before: 1, after: 5 };
/** A game can take its time to write what happened. */
const WRITES_SEC = 20;
const WORD_SCORE = 0.7;
/** What led to it, for whoever wants to see it again. */
const LED_SEC = 2;

const strongest = (spans: readonly SignalSpan[]) => [...spans].sort((a, b) => b.score - a.score)[0];

/** Each signal is read once, so that the sound and what shows it can be told apart as the same span or two. */
function spansIn(facts: FactsFile): (id: SignalId) => readonly SignalSpan[] {
    const read = new Map<SignalId, readonly SignalSpan[]>();
    return (id) => {
        const spans = read.get(id) ?? signalSource(id).spans(facts);
        read.set(id, spans);
        return spans;
    };
}

function near(
    spans: (id: SignalId) => readonly SignalSpan[],
    ids: readonly SignalId[],
    fromSec: number,
    toSec: number,
    over: number
): SignalSpan[] {
    return ids.flatMap(spans).filter((span) => span.score >= over && span.fromSec <= toSec && span.toSec >= fromSec);
}

export const itHappened = new FactCondition<Happening>({
    id: "it-happened",
    phrase: "what he plays stops at once, with a loud sound or a word of the game, and he shows it",
    none: "the game never stops at a moment that he reacts to",
    find({ facts }) {
        const isOver = gameWordReader();
        const spans = spansIn(facts);
        const lines = [
            // A signal of the game says it better than a line that was only read.
            ...gameSignalsIn(facts).map((fact) => ({ atSec: fact.fromSec, say: fact.say })),
            ...factsOf(facts, "screen-text")
                .filter((line) => isOver(line.text))
                .map((line) => ({ atSec: line.atSec, say: `the game writes "${line.text.trim()}"` })),
        ];
        return gameStops(facts).flatMap((atSec) => {
            const sound = strongest(near(spans, SOUNDS, atSec - SOUND_SEC.before, atSec + SOUND_SEC.after, SOUND_OVER));
            const written = lines.find((line) => line.atSec >= atSec - 3 && line.atSec <= atSec + WRITES_SEC);
            const shows = strongest(
                near(spans, SHOWN, atSec - SHOWN_SEC.before, atSec + SHOWN_SEC.after, SHOWN_OVER).filter(
                    (span) => span !== sound && span.fromSec >= atSec - SOUND_SEC.before
                )
            );

            if (!shows || !(sound || written)) {
                return [];
            }

            const cause = Math.max(sound?.score ?? 0, written ? WORD_SCORE : 0);
            const said = [
                "the game stops at once",
                ...(sound ? [sound.say] : []),
                ...(written ? [written.say] : []),
                shows.say,
            ];
            return [
                {
                    fromSec: Math.max(0, atSec - LED_SEC),
                    toSec: Math.max(atSec, shows.toSec),
                    peakSec: atSec,
                    score: Math.min(1, (cause + shows.score) / 2 + (sound && written ? 0.1 : 0)),
                    sure: 0.8,
                    say: said.join(", "),
                    data: { atSec, shows },
                },
            ];
        });
    },
});
