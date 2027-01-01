import { FILLER_WORDS, foldWord } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { swearLevel } from "./swears";

/** What a clip can lose without losing a word that says something: long pauses, and fillers such as "ehm" and "jako". */

export interface LooseSpan {
    fromSec: number;
    toSec: number;
    text: string;
}

export interface LooseWords {
    pauses: LooseSpan[];
    /** Sounds that are never words. */
    sounds: LooseSpan[];
    /** Words that are also said in earnest, so a person looks at them first. */
    fillers: LooseSpan[];
    /** Strong ones, also when the words hide them with stars: the sound still says them. */
    swears: LooseSpan[];
}

interface Spoken {
    fromSec: number;
    toSec: number;
    text: string;
}

/** What stays of a pause on each side, so that no word is cut into and speech keeps its rhythm. */
const AIR_SEC = 0.12;
const SHORTEST_PAUSE_SEC = 0.6;

/** "p*čo": a word that a site wrote with stars. */
const HIDDEN = /\p{L}\*+\p{L}?/u;

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** Fillers that follow each other are one span, unless `joins` says that something stands between them. */
function runs(
    words: readonly Spoken[],
    list: ReadonlySet<string>,
    joins: (run: LooseSpan, next: Spoken) => boolean
): LooseSpan[] {
    const spans: LooseSpan[] = [];
    let isRun = false;

    for (const word of words) {
        if (!list.has(foldWord(word.text))) {
            isRun = false;
            continue;
        }

        const last = spans.at(-1);

        if (isRun && last && joins(last, word)) {
            last.toSec = word.toSec;
            last.text = `${last.text} ${word.text}`;
        } else {
            spans.push({ fromSec: word.fromSec, toSec: word.toSec, text: word.text });
        }

        isRun = true;
    }

    return spans;
}

export function looseWords(
    words: readonly Spoken[],
    {
        plays,
        language,
        pauseSec = SHORTEST_PAUSE_SEC,
    }: {
        /** The stretches of the movie that play now. A pause that is out already is none. */
        plays: ReadonlyArray<{ fromSec: number; toSec: number }>;
        language: string | null;
        pauseSec?: number;
    }
): LooseWords {
    const isIn = ({ fromSec, toSec }: { fromSec: number; toSec: number }) =>
        plays.some((part) => part.fromSec - 0.01 <= fromSec && toSec <= part.toSec + 0.01);
    const spoken = words.filter(isIn);
    const pauses = spoken.slice(1).flatMap((word, index): LooseSpan[] => {
        const before = spoken[index];
        const span = { fromSec: round(before.toSec + AIR_SEC), toSec: round(word.fromSec - AIR_SEC) };
        // A short pause can be all air: nothing is left of it to take out.
        const isLeft = word.fromSec - before.toSec >= pauseSec && span.toSec > span.fromSec;
        return isLeft && isIn(span) ? [{ ...span, text: "" }] : [];
    });
    const lists = (language && FILLER_WORDS[language]) || {
        sounds: Object.values(FILLER_WORDS).flatMap(({ sounds }) => sounds),
        words: [],
    };
    // A run is cut out as one stretch, so it takes no long pause with it and reaches over no cut.
    const joins = (run: LooseSpan, next: Spoken) =>
        next.fromSec - run.toSec < pauseSec && isIn({ fromSec: run.fromSec, toSec: next.toSec });
    return {
        pauses,
        sounds: runs(spoken, new Set(lists.sounds.map(foldWord)), joins),
        fillers: runs(spoken, new Set(lists.words.map(foldWord)), joins),
        swears: spoken
            .filter(({ text }) => swearLevel(text) === "strong" || HIDDEN.test(text))
            .map(({ fromSec, toSec, text }) => ({ fromSec, toSec, text })),
    };
}
