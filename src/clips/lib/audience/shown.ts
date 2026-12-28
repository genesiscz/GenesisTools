import type { ClipState } from "../clip-state";
import { type Audience, LEVELS } from "./levels";
import { hasWordsIn, type RudeWord, rudeWordsOf } from "./rude-words";

/** The dial of a clip and what each of its steps would do, worked out at once, so that a hand that moves it sees it. */
export interface ShownLevel {
    id: Audience;
    title: string;
    about: string;
    /** The words (their ids) that this step hides now, and the ones that are heard again. */
    hides: string[];
    shows: string[];
    /** What would happen, in one or two sentences. */
    say: string;
}

export interface ShownAudience {
    level: Audience;
    levels: ShownLevel[];
    words: RudeWord[];
    /** What holds now, in one sentence. */
    say: string;
    /** So many words are as he said, and not as the level wants them. */
    byHand: number;
    /** The words (their ids) that are not as the level wants them, and nobody said so: the clip is older than its level. */
    open: string[];
}

const count = (number: number, one: string) => `${number} ${one}${number === 1 ? "" : "s"}`;
const join = (parts: readonly string[]) => parts.join(" and ");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What the step does to a word: what he said himself goes first. */
const dueAt = (word: RudeWord) => (word.by === "hand" ? word.hidden : word.wanted);

function stepOf(state: ClipState, { id, title, about }: (typeof LEVELS)[number]): ShownLevel {
    const words = rudeWordsOf(state, id);
    const hides = words.filter((word) => dueAt(word) && !word.hidden);
    const shows = words.filter((word) => !dueAt(word) && word.hidden);
    const stays = words.filter((word) => word.by === "hand");
    const does = [
        ...(hides.length > 0 ? [`hides ${count(hides.length, "word")}`] : []),
        ...(shows.length > 0 ? [`lets ${count(shows.length, "word")} be heard`] : []),
    ];
    const why =
        stays.length === 0 ? "" : ` ${stays.length} ${stays.length === 1 ? "stays" : "stay"}, because you said so.`;
    return {
        ...{ id, title, about },
        hides: hides.map((word) => word.id),
        shows: shows.map((word) => word.id),
        say: does.length > 0 ? `${capital(join(does))}.${why}` : `Changes nothing in this clip.${why}`,
    };
}

function nowOf(state: ClipState, words: readonly RudeWord[]): string {
    const rude = words.filter((word) => word.level !== null);
    const hidden = words.filter((word) => word.hidden).length;

    if (!hasWordsIn(state)) {
        return "Nobody wrote down what he says, so no rude word is known.";
    }

    if (words.length === 0) {
        return "He says no rude word here.";
    }

    if (rude.length === 0) {
        return `No rude word, and ${count(hidden, "word")} hidden by you.`;
    }

    if (words.length === 1) {
        return hidden === 1 ? "One rude word, and it is hidden." : "One rude word, and it is heard.";
    }

    return hidden === 0
        ? `${count(words.length, "rude word")}, all heard.`
        : hidden === words.length
          ? `${count(words.length, "word")}, all hidden.`
          : `${hidden} of ${count(words.length, "word")} hidden.`;
}

export function shownAudience(state: ClipState): ShownAudience {
    const words = rudeWordsOf(state);
    return {
        level: state.look.audience,
        levels: LEVELS.map((level) => stepOf(state, level)),
        words,
        say: nowOf(state, words),
        byHand: words.filter((word) => word.by === "hand").length,
        open: words.filter((word) => word.by === "level" && word.wanted !== word.hidden).map((word) => word.id),
    };
}
