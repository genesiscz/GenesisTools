import { FILLER_WORDS } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { gluedNumbers } from "./caption-numbers";
import { READ_CHARS_PER_SEC } from "./modes";
import { foldChat } from "./words";

/** What he says as cards that a person reads at a glance. */

export interface CardWord {
    fromSec: number;
    toSec: number;
    text: string;
    /** Robust units above his usual voice. */
    z: number;
    /** A person wrote this line. It stays whole and as it was typed. */
    typed?: true;
    speaker?: number;
}

export interface CaptionCard<W extends CardWord = CardWord> {
    fromSec: number;
    toSec: number;
    words: W[];
}

export interface CardSize {
    /** 0 is no limit. */
    words: number;
    letters: number;
}

const USUAL: CardSize = { words: 4, letters: 20 };
/** More words at a time need more letters. */
export const usualSize = (words: number): CardSize => ({
    words,
    letters: Math.round(USUAL.letters * Math.max(1, words / USUAL.words)),
});
const LOUD_MAX_WORDS = 2;
export const LOUD_Z = 1.5;
const PAUSE_SEC = 0.35;
/** A card may come this much before its first word when nothing else stands there. */
const EARLY_SEC = 0.15;
/** It stays this long after its last word, and until the next card when the pause is short. */
const AFTER_SEC = 0.3;
const SHORT_PAUSE_SEC = 0.5;
const LEAST_SEC = 0.12;

const endsPart = (text: string) => /[.,!?…:;]["“”'»]*$/u.test(text);
const endsSentence = (text: string) => /[.!?…]["“”'»]*$/u.test(text);
const joined = (words: readonly CardWord[]) => words.map((word) => word.text).join(" ");

/** Groups that end at a pause, at a comma, where the voice changes its strength and where somebody else speaks. */
export function groupWords<W extends CardWord>(words: readonly W[], size: CardSize = USUAL): W[][] {
    const most = size.words || Number.POSITIVE_INFINITY;
    const letters = size.letters || Number.POSITIVE_INFINITY;
    const groups: W[][] = [];

    for (const word of gluedNumbers(words)) {
        const group = groups.at(-1);
        const last = group?.at(-1);
        const loud = word.z >= LOUD_Z;
        const full =
            !group ||
            !last ||
            word.typed ||
            last.typed ||
            word.speaker !== last.speaker ||
            word.fromSec - last.toSec >= PAUSE_SEC ||
            group.length >= most ||
            loud !== last.z >= LOUD_Z ||
            (loud && group.length >= LOUD_MAX_WORDS) ||
            [...joined(group), " ", ...word.text].length > letters ||
            endsPart(last.text);

        if (!full) {
            group.push(word);
        } else if (group && last && isHanging(last, word)) {
            // It goes to the word that it belongs to, also when it stood alone.
            groups.push(takenOff(group, [word]));
        } else {
            groups.push([word]);
        }
    }

    return joinLonely(
        groups.filter((group) => group.length > 0),
        most,
        letters
    );
}

/** One letter alone never ends a card: "v" belongs to the word after it. A name and its number stay together: "GTA 6". */
const isHanging = (last: CardWord, next: CardWord) =>
    (/^\p{L}$/u.test(last.text) || (/^\p{Lu}[\p{L}\p{N}]*$/u.test(last.text) && /^\p{N}+\P{L}*$/u.test(next.text))) &&
    !last.typed &&
    !next.typed &&
    next.speaker === last.speaker &&
    next.fromSec - last.toSec < PAUSE_SEC;

/** The words with whatever hangs on them at the end of the group before: "v", "z GTA". */
function takenOff<W extends CardWord>(group: W[], words: readonly W[]): W[] {
    const moved = [...words];

    for (let end = group.at(-1); end && isHanging(end, moved[0]); end = group.at(-1)) {
        moved.unshift(end);
        group.pop();
    }

    return moved;
}

/** With fewer words left than this a card gives none to the next one. */
const GIVES_FROM = 3;

/**
 * One quiet word alone blinks. It joins the group before or after it when no pause stands between them, or it gets the
 * last word of a full one.
 */
function joinLonely<W extends CardWord>(groups: W[][], most: number, letters: number): W[][] {
    const joinedGroups: W[][] = [];
    const fits = (words: readonly W[]) => [...joined(words)].length <= letters;

    for (const group of groups) {
        const before = joinedGroups.at(-1);
        const last = before?.at(-1);
        const near =
            before &&
            last &&
            !last.typed &&
            !group[0].typed &&
            last.speaker === group[0].speaker &&
            group[0].fromSec - last.toSec < PAUSE_SEC;
        const lonely = (group.length === 1 && group[0].z < LOUD_Z) || (before?.length === 1 && before[0].z < LOUD_Z);
        const sameVoice = last && last.z >= LOUD_Z === group[0].z >= LOUD_Z;

        if (
            near &&
            lonely &&
            sameVoice &&
            before.length + group.length <= most &&
            fits([...before, ...group]) &&
            !endsSentence(last.text)
        ) {
            before.push(...group);
            continue;
        }

        const gives =
            near &&
            sameVoice &&
            group.length === 1 &&
            group[0].z < LOUD_Z &&
            before.length >= GIVES_FROM &&
            !endsSentence(last.text);

        if (gives) {
            const rest = before.slice(0, -1);
            const moved = takenOff(rest, [last, ...group]);

            if (fits(moved)) {
                before.length = rest.length;
                joinedGroups.push(moved);
                continue;
            }
        }

        joinedGroups.push([...group]);
    }

    return joinedGroups;
}

const SOUNDS: ReadonlySet<string> = new Set(Object.values(FILLER_WORDS).flatMap(({ sounds }) => sounds.map(foldChat)));
/** A sound that is no word, or one letter of a word that nobody finished. A card with nothing else says nothing. */
const saysNothing = (group: readonly CardWord[]) =>
    group.every(
        ({ typed, text }) => !typed && (SOUNDS.has(plain(text)) || (group.length === 1 && /^\p{L}$/u.test(plain(text))))
    );
const FILLERS: ReadonlySet<string> = new Set(
    Object.values(FILLER_WORDS).flatMap(({ sounds, words }) => [...sounds, ...words].map(foldChat))
);
/** Words that carry nothing where they stand between others; they go only when a card is too fast to read. */
const PADDING: ReadonlySet<string> = new Set(
    ["proste", "vlastne", "jakoby", "akoby", "normalne", "teda", "jako", "takze"].map(foldChat)
);

const plain = (text: string) => foldChat(text).replace(/[^\p{L}\p{N}]+/gu, "");
export const lettersOf = (words: readonly CardWord[]) => joined(words).length;
export const rateOf = (card: CaptionCard) => lettersOf(card.words) / Math.max(0.01, card.toSec - card.fromSec);

/** A word that was said twice in a row, and words that only fill. */
function shorter<W extends CardWord>(words: readonly W[]): W[] {
    const kept = words.filter((word, index) => {
        const text = plain(word.text);
        return !FILLERS.has(text) && !PADDING.has(text) && text !== plain(words[index + 1]?.text ?? "");
    });
    return kept.length > 0 ? kept : [...words];
}

export interface Cards<W extends CardWord = CardWord> {
    cards: CaptionCard<W>[];
    /** Words that were left out because nobody could have read them. */
    dropped: number;
    /** Cards that are still faster than a person reads with ease, because he speaks so fast. */
    fast: number;
}

/**
 * The cards with their times. A card holds until the next one when the pause between them is short, so the picture does
 * not blink. One that is too fast to read takes the free time around it first, and then it loses its filler words.
 */
export function cardsOf<W extends CardWord>(
    words: readonly W[],
    size: CardSize,
    durationSec: number,
    /** Nothing stands before this second. */
    fromSec = 0
): Cards<W> {
    const all = groupWords(words, size);
    const groups = all.filter((group) => !saysNothing(group));
    // A number with its unit is one word from here on, so the count of left out words is of those.
    let dropped = all.flat().length - groups.flat().length;
    let free = fromSec;
    const cards = groups.map((group, index): CaptionCard<W> => {
        const next = groups[index + 1]?.[0].fromSec ?? durationSec;
        const start = group[0].fromSec;
        const end = Math.max(group.at(-1)?.toSec ?? start, start + LEAST_SEC);
        const usual = Math.min(next, next - end < SHORT_PAUSE_SEC ? next : end + AFTER_SEC, durationSec);
        // The shortest card never stands into the next one or past the clip. Words said at the same second keep it.
        const bound = Math.min(next, durationSec);
        const least = bound > start ? Math.min(start + LEAST_SEC, bound) : start + LEAST_SEC;
        const card = { fromSec: start, toSec: Math.max(usual, least), words: group };
        const need = (now: readonly CardWord[]) => lettersOf(now) / READ_CHARS_PER_SEC;

        if (card.toSec - card.fromSec < need(group)) {
            card.toSec = Math.max(card.toSec, Math.min(next, durationSec, card.fromSec + need(group)));
            const missing = need(group) - (card.toSec - card.fromSec);
            card.fromSec -= Math.max(0, Math.min(missing, EARLY_SEC, card.fromSec - free));
        }

        if (card.toSec - card.fromSec < need(group) && group.length > 1 && !group[0].typed) {
            card.words = shorter(group);
            dropped += group.length - card.words.length;
        }

        free = card.toSec;
        return card;
    });
    return { cards, dropped, fast: cards.filter((card) => rateOf(card) > READ_CHARS_PER_SEC + 0.5).length };
}

/**
 * The same for a clip that is cut inside. No card stands on both sides of the edge of a cut, so a word that was cut out is
 * never read beside one that is heard. The words of a cut keep cards of their own: they never play, and they are there
 * when the cut is taken back.
 */
export function cardsAround<W extends CardWord>(
    words: readonly W[],
    size: CardSize,
    durationSec: number,
    cuts: ReadonlyArray<{ from: number; to: number }>
): Cards<W> {
    const edges = [0, ...cuts.flatMap(({ from, to }) => [from, to]), durationSec];
    const parts = edges.slice(1).map((toSec, index) => {
        const fromSec = edges[index];
        const isLast = index === edges.length - 2;
        const own = words.filter((word) => {
            const middle = (word.fromSec + word.toSec) / 2;
            return (index === 0 || middle >= fromSec) && (isLast || middle < toSec);
        });
        const made = cardsOf(own, size, toSec, fromSec);
        // A cut begins a little after its word, for the air. A card that began with the word was seen in that air.
        const inside = (second: number) => Math.min(Math.max(second, fromSec), toSec);
        const cards = made.cards.map((card) => ({
            ...card,
            fromSec: inside(card.fromSec),
            toSec: inside(card.toSec),
            words: card.words.map((word) => ({
                ...word,
                fromSec: inside(word.fromSec),
                toSec: inside(word.toSec),
            })),
        }));
        return { ...made, cards: cards.filter((card) => card.toSec > card.fromSec) };
    });
    return {
        cards: parts.flatMap(({ cards }) => cards),
        dropped: parts.reduce((sum, { dropped }) => sum + dropped, 0),
        fast: parts.reduce((sum, { fast }) => sum + fast, 0),
    };
}
