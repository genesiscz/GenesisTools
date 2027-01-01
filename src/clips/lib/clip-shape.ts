import { any, itHappened, type Moment, type Scene, signal, withWitnesses } from "./conditions";
import { factsOf } from "./facts";
import { STRONG } from "./modes";

/**
 * How a clip is built: a start that makes people stay, a build-up, the moment that everybody waits for, and an end. The
 * director reads it, so that effects serve the moment and do not give it away.
 */
export interface ClipShape {
    fromSec: number;
    toSec: number;
    /** The strongest reaction. Null: nothing stands out, and no second is better than another. */
    best: Pick<Moment, "fromSec" | "toSec" | "peakSec" | "score"> | null;
    /** The words right before it. An effect over them takes the eye away, or says that a joke is coming. */
    setup: { fromSec: number; toSec: number } | null;
}

const anyReaction = withWitnesses(
    any(signal("laugh"), signal("shout"), signal("scream"), signal("loud"), signal("meeting"), itHappened)
);
/** Words that end longer than this before the reaction did not cause it. */
const TO_REACTION_SEC = 3;
/** A pause this long, or the end of a sentence, is where the setup starts. */
const PAUSE_SEC = 0.7;
const LONGEST_SETUP_SEC = 6;
const ENDS_SENTENCE = /[.!?…]["“”'»)]*$/u;

export function shapeOf(scene: Scene): ClipShape {
    const { facts, context } = scene;
    const fromSec = Math.min(facts.durationSec, ...context.kept.map((part) => part.fromSec));
    const toSec = Math.min(facts.durationSec, Math.max(0, ...context.kept.map((part) => part.toSec)));
    const isKept = (sec: number) => context.kept.some((part) => sec >= part.fromSec && sec <= part.toSec);
    // The same moment in every mode: a careful director looks for fewer of them, and not for other ones.
    const [top] = anyReaction
        .find(scene, () => STRONG.wild)
        .moments.filter((moment) => moment.peakSec <= facts.durationSec && isKept(moment.peakSec))
        .sort((a, b) => b.score - a.score || a.peakSec - b.peakSec);
    const best = top ? { fromSec: top.fromSec, toSec: top.toSec, peakSec: top.peakSec, score: top.score } : null;
    return { fromSec, toSec, best, setup: best && setupBefore(scene, best.fromSec, isKept) };
}

/** The last sentence before a reaction, or null when nobody spoke right before it. */
function setupBefore({ facts }: Scene, atSec: number, isKept: (sec: number) => boolean): ClipShape["setup"] {
    const said = factsOf(facts, "word")
        .filter((word) => word.fromSec < atSec && isKept(word.fromSec))
        .sort((a, b) => a.fromSec - b.fromSec);
    const last = said.at(-1);

    if (!last || atSec - last.toSec > TO_REACTION_SEC) {
        return null;
    }

    let first = said.length - 1;

    while (
        first > 0 &&
        said[first].fromSec - said[first - 1].toSec < PAUSE_SEC &&
        !ENDS_SENTENCE.test(said[first - 1].text) &&
        atSec - said[first - 1].fromSec < LONGEST_SETUP_SEC
    ) {
        first -= 1;
    }

    return { fromSec: said[first].fromSec, toSec: Math.min(last.toSec, atSec) };
}
