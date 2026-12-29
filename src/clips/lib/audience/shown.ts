import { type ClipState, openClip } from "../clip-state";
import { bleep } from "../effects/bleep";
import { isHeard } from "../heard-words";
import { type ParamValues, resolveValues } from "../params";
import { offerFor, type WordOffer } from "./learned-words";
import { type Audience, LEVELS, levelNamed } from "./levels";
import { mixOf } from "./plan";
import { hasWordsIn, type RudeWord, rudeWordsOf } from "./rude-words";
import { listSets, valuesOfSet } from "./sets";
import { FIRST_SOUND } from "./sound-ways";

/** The dial of a clip and what each of its steps would do, worked out at once, so that a hand that moves it sees it. */
export interface ShownLevel {
    id: Audience;
    title: string;
    about: string;
    /** The words and screams (their ids) that this step hides now, and the ones that are heard again. */
    hides: string[];
    shows: string[];
    /** What would happen, in one or two sentences. */
    say: string;
}

/** How a word is hidden: the ways by their ids, and every other value that somebody chose. */
export type ShownMix = { sound: string; letters: string; picture: string } & ParamValues;

export interface ShownWord extends RudeWord {
    /** Null: it is heard. */
    mix: ShownMix | null;
    /** Somebody chose this mix for this one word. */
    ownMix: boolean;
}

export interface ShownAudience {
    level: Audience;
    levels: ShownLevel[];
    words: ShownWord[];
    /** What holds now, in one sentence. */
    say: string;
    /** So many words are as he said, and not as the level wants them. */
    byHand: number;
    /** The words (their ids) that are not as the level wants them, and nobody said so: the clip is older than its level. */
    open: string[];
    /** Why that is so and what a click would do; null when nothing is open. */
    openSay: string | null;
    /** How a word is hidden in this clip when nobody chose something for it, and the ready mix that this is. */
    mix: ShownMix;
    set: string | null;
    /** What he turned over in clip after clip, asked once. */
    offer: WordOffer | null;
}

const count = (number: number, one: string) => `${number} ${one}${number === 1 ? "" : "s"}`;
const join = (parts: readonly string[]) => parts.join(" and ");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const both = (words: readonly RudeWord[], one: string, other: string): string[] => {
    const screams = words.filter(({ kind }) => kind === "scream").length;
    const said = words.length - screams;
    return [
        ...(said > 0 ? [one.replace("#", count(said, "word"))] : []),
        ...(screams > 0 ? [other.replace("#", count(screams, "scream"))] : []),
    ];
};

/** What the step does to a word: what he said himself goes first. */
const dueAt = (word: RudeWord) => (word.by === "hand" ? word.hidden : word.wanted);

function stepOf(state: ClipState, { id, title, about }: (typeof LEVELS)[number]): ShownLevel {
    const words = rudeWordsOf(state, id);
    const hides = words.filter((word) => dueAt(word) && !word.hidden);
    const shows = words.filter((word) => !dueAt(word) && word.hidden);
    const stays = words.filter((word) => word.by === "hand");
    const does = [...both(hides, "hides #", "softens #"), ...both(shows, "lets # be heard", "makes # loud again")];
    const why =
        stays.length === 0 ? "" : ` ${stays.length} ${stays.length === 1 ? "stays" : "stay"}, because you said so.`;
    return {
        ...{ id, title, about },
        hides: hides.map((word) => word.id),
        shows: shows.map((word) => word.id),
        say: does.length > 0 ? `${capital(join(does))}.${why}` : `Changes nothing in this clip.${why}`,
    };
}

/** What a level would do to a clip, in one sentence. */
export async function sayOfLevel(movie: string, id: Audience): Promise<string> {
    return stepOf(await openClip(movie), levelNamed(id)).say;
}

function nowOf(state: ClipState, all: readonly RudeWord[]): string {
    const words = all.filter(({ kind }) => kind === "word");
    const rude = words.filter((word) => word.level !== null);
    const hidden = words.filter((word) => word.hidden).length;
    const softer = all.filter((word) => word.kind === "scream" && word.hidden).length;
    const quiet = softer > 0 ? ` ${count(softer, "scream")} ${softer === 1 ? "is" : "are"} softer.` : "";

    if (!hasWordsIn(state)) {
        return `Nobody wrote down what he says, so no rude word is known.${quiet}`;
    }

    if (words.length === 0) {
        return `He says no rude word here.${quiet}`;
    }

    if (rude.length === 0) {
        return `No rude word, and ${count(hidden, "word")} hidden by you.${quiet}`;
    }

    if (words.length === 1) {
        return `One rude word, and it is ${hidden === 1 ? "hidden" : "heard"}.${quiet}`;
    }

    const how = hidden === 0 ? "all heard" : hidden === words.length ? "all hidden" : `${hidden} of them hidden`;
    return `${count(words.length, rude.length === words.length ? "rude word" : "word")}, ${how}.${quiet}`;
}

function mixFrom(values: ParamValues, state: ClipState): ShownMix {
    const text = (value: unknown, usual: string) => (typeof value === "string" ? value : usual);
    return {
        ...mixOf(values),
        sound: text(values.sound, FIRST_SOUND[state.look.mode]),
        letters: text(values.letters, "dots"),
        picture: text(values.picture, "none"),
    };
}

/** The ready mix that these values are, or null for one of his own that he did not save. */
function setOf(mix: ShownMix): string | null {
    const usual = resolveValues(bleep.params);
    const same = (values: ParamValues) =>
        Object.entries(valuesOfSet({ values })).every(
            ([key, value]) => (mix[key] ?? null) === (value ?? usual[key] ?? null)
        );
    return listSets().find(({ values }) => same(values))?.id ?? null;
}

export function shownAudience(state: ClipState): ShownAudience {
    const words = rudeWordsOf(state);
    const open = words.filter((word) => word.by === "level" && word.wanted !== word.hidden).map((word) => word.id);
    const mix = mixFrom(resolveValues(bleep.params, ...(state.input.chosen?.(bleep.id) ?? [])), state);
    const wouldChange = `${count(open.length, "word")} would change.`;
    return {
        level: state.look.audience,
        levels: LEVELS.map((level) => stepOf(state, level)),
        words: words.map((word): ShownWord => {
            const item = word.kind === "word" ? state.file.proposals.find(({ id }) => id === word.proposal) : undefined;
            const own = Object.keys(mixOf(item?.tuned ?? {})).length > 0;
            return { ...word, mix: item ? mixFrom(item.values ?? {}, state) : null, ownMix: own };
        }),
        say: nowOf(state, words),
        byHand: words.filter((word) => word.by === "hand").length,
        open,
        openSay:
            open.length === 0
                ? null
                : isHeard(state.movie)
                  ? `This Mac wrote the words down, so nothing was hidden by itself. ${wouldChange}`
                  : `Made before this level. ${wouldChange}`,
        mix,
        set: setOf(mix),
        offer: offerFor(state, words),
    };
}
