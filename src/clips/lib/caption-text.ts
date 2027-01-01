import { letterWay } from "./audience/letter-ways";
import { rudeness } from "./audience/said-rudely";
import type { CardWord } from "./caption-cards";
import type { FactsFile } from "./facts";
import { factsOf } from "./facts";
import { clamp, MIN_PERSON_HEAD, middleOf } from "./layout";
import type { LineValue } from "./params";
import { phrasesOf } from "./phrases";
import type { ClipContext } from "./proposals";
import { bare, maskedWord } from "./swears";
import { type TwoFrame, twoPeople } from "./two-people";
import { nameMatcher } from "./viewer-names";

/** What is written of what he says: with the lines of a person, without names of viewers and without bleeped words. */

export interface SpokenWord extends CardWord {
    estimated: boolean;
    /** For a typed line: when the words were said that it stands for. */
    heard?: ReadonlyArray<{ fromSec: number; toSec: number }>;
}

const HIDDEN_NAME = "•••";

export function loudnessOf(facts: FactsFile): (from: number, to: number) => number {
    const loudness = factsOf(facts, "loudness");
    return (from, to) => {
        const heard = loudness.filter((fact) => fact.atSec >= from - 0.1 && fact.atSec <= to + 0.1);
        return heard.length > 0 ? Math.max(...heard.map((fact) => fact.z)) : 0;
    };
}

/** A word may have so many letters before it is cut: the longest Czech one has 30, and it is still read with ease. */
const WORD_LETTERS = 32;
/** Two lines of the usual size. A longer typed line becomes several cards, or its letters would have to be smaller. */
const LINE_LETTERS = 40;

/** A row of letters without a space, such as a laugh over the whole chat, in parts that keep their size. */
export function cutLongWords(text: string): string {
    return text.replace(/\S+/gu, (word) => {
        const letters = Array.from(word);

        if (letters.length <= WORD_LETTERS) {
            return word;
        }

        const count = Math.ceil(letters.length / WORD_LETTERS);
        const each = Math.ceil(letters.length / count);
        return Array.from({ length: count }, (_, part) => letters.slice(part * each, (part + 1) * each).join("")).join(
            " "
        );
    });
}

/** A line that a person wrote as the cards that show it, each for its share of the time. */
export function splitLine({ fromSec, toSec, text }: LineValue): LineValue[] {
    const words = cutLongWords(text).split(/\s+/u).filter(Boolean);
    const all = words.join(" ").length;

    if (all <= LINE_LETTERS) {
        return [{ fromSec, toSec, text }];
    }

    const each = all / Math.ceil(all / LINE_LETTERS);
    const parts: string[] = [];

    for (const word of words) {
        const last = parts.at(-1);
        const isRoom =
            last !== undefined && last.length + word.length / 2 < each && last.length + word.length < LINE_LETTERS;

        if (isRoom) {
            parts[parts.length - 1] = `${last} ${word}`;
        } else {
            parts.push(word);
        }
    }

    const letters = parts.reduce((sum, part) => sum + part.length, 0);
    let at = fromSec;
    return parts.map((part) => {
        const from = at;
        at += ((toSec - fromSec) * part.length) / letters;
        return { fromSec: from, toSec: at, text: part };
    });
}

/** The words with the lines that a person wrote, each in the place of the words that were heard at that time. */
export function withTyped(
    words: readonly SpokenWord[],
    lines: readonly LineValue[] | null,
    zOf: (from: number, to: number) => number
): SpokenWord[] {
    return (lines ?? [])
        .flatMap(splitLine)
        .reduce<SpokenWord[]>(
            (rest, { fromSec, toSec, text }) => {
                const isInside = (word: SpokenWord) => {
                    const middle = (word.fromSec + word.toSec) / 2;
                    return middle >= fromSec && middle < toSec;
                };
                const heard = rest.filter(isInside).map((word) => ({ fromSec: word.fromSec, toSec: word.toSec }));
                const others = rest.filter((word) => !isInside(word));
                return text
                    ? [
                          ...others,
                          { fromSec, toSec, text, estimated: false, z: zOf(fromSec, toSec), typed: true, heard },
                      ]
                    : others;
            },
            [...words]
        )
        .sort((a, b) => a.fromSec - b.fromSec);
}

/** He reads a chat message with the name of its author. The voice stays, and the name does not get into the picture. */
export function withoutViewers<W extends { text: string }>(
    words: readonly W[],
    context: Pick<ClipContext, "viewers">
): W[] {
    const names = nameMatcher(context.viewers);
    const hidden = new Set<number>();

    for (const index of words.keys()) {
        for (const count of [1, 2, 3]) {
            const said = words.slice(index, index + count).map((word) => word.text);

            if (said.length === count && names.isSpokenName(said)) {
                for (const step of said.keys()) {
                    hidden.add(index + step);
                }
            }
        }
    }

    return words.map((word, index) =>
        hidden.has(index) ? { ...word, text: word.text.replace(/[\p{L}\p{N}_]+/gu, HIDDEN_NAME) } : word
    );
}

/** A word and what hides it begin this close together. */
const ONE_WORD_SEC = 0.1;

/** What nobody hears is not written out either. In a line that a person typed only the hidden words themselves go. */
export function withoutBleeped<W extends Pick<CardWord, "fromSec" | "toSec" | "text">>(
    words: readonly W[],
    context: Pick<ClipContext, "muted" | "hidden" | "language" | "streamer" | "swears">
): W[] {
    const { muted = [], hidden = [], language } = context;
    return words.map((word) => {
        const middle = (word.fromSec + word.toSec) / 2;
        const isRude = rudeness(word.text, context) !== undefined;
        const meets = (part: { fromSec: number; toSec: number }) =>
            part.fromSec < word.toSec && part.toSec > word.fromSec;
        // Its own sound can lie a little beside a word whose time was corrected, and it is about this word all the same.
        const way = hidden.find(
            (part) =>
                (isRude && meets(part)) ||
                (part.fromSec <= middle &&
                    middle < part.toSec &&
                    (part.isWhole || Math.abs(part.wordSec - word.fromSec) < ONE_WORD_SEC))
        );

        if (way) {
            return { ...word, text: letterWay(way.letters).write(word.text, { instead: way.instead, language }) };
        }

        return isRude && muted.some(meets) ? { ...word, text: maskedWord(word.text) } : word;
    });
}

/**
 * A line that a person typed holds a word that nobody hears any more: the word goes from it too, where it stands as it
 * was said. A line in which he wrote something else is his.
 */
export function hideTyped<W extends SpokenWord>(
    words: readonly W[],
    said: readonly SpokenWord[],
    context: ClipContext
): W[] {
    const gone = said.flatMap((word) => {
        const [now] = withoutBleeped([word], context);
        return now.text === word.text ? [] : [{ word, now: now.text }];
    });
    const isDuring = (word: Pick<SpokenWord, "fromSec" | "toSec">, line: Pick<SpokenWord, "fromSec" | "toSec">) =>
        word.fromSec < line.toSec && word.toSec > line.fromSec;
    return words.map((line) => {
        const during = line.typed ? gone.filter(({ word }) => isDuring(word, line)) : [];

        if (during.length === 0) {
            return line;
        }

        const tokens = line.text.split(/(\s+)/u);

        for (const key of new Set(during.map(({ word }) => bare(word.text)))) {
            const inLine = [...tokens.keys()].filter((index) => bare(tokens[index]) === key);
            const heard = said.filter((word) => isDuring(word, line) && bare(word.text) === key);

            // Said as often as it is written: each goes where it stands. Otherwise nobody knows which one was
            // hidden, and then every one goes.
            for (const [nth, index] of inLine.entries()) {
                const hidden =
                    heard.length === inLine.length
                        ? during.find(({ word }) => word === heard[nth])
                        : during.find(({ word }) => bare(word.text) === key);
                tokens[index] = hidden?.now ?? tokens[index];
            }
        }

        return { ...line, text: tokens.join("") };
    });
}

/** One mouth has to move so much more than the other before the words are his. */
const CLEARLY = 1.4;

/** The moments with two people. In a small camera window every head is small, so there its size says nothing. */
export function twoInPicture(facts: FactsFile, { source, canvas }: Pick<ClipContext, "source" | "canvas">): TwoFrame[] {
    const windows = factsOf(facts, "webcam-box");
    const shown = clamp((canvas.width / canvas.height) * (source.height / source.width), 0, 1);
    return twoPeople(facts, shown, ({ box, atSec }) => {
        const { x, y } = middleOf(box);
        return (
            box.height >= MIN_PERSON_HEAD ||
            windows.some(
                ({ box: window, fromSec, toSec }) =>
                    atSec >= fromSec &&
                    atSec <= toSec &&
                    x > window.x &&
                    x < window.x + window.width &&
                    y > window.y &&
                    y < window.y + window.height
            )
        );
    });
}

/**
 * Who says each word where two people are in the picture: the one whose mouth moves, for a whole phrase, so that the
 * colour does not change inside of it. Without two people nobody is named.
 */
export function withSpeakers(words: readonly SpokenWord[], frames: readonly TwoFrame[]): SpokenWord[] {
    if (frames.length === 0) {
        return [...words];
    }

    const phrases = phrasesOf(words);
    const speakers = phrases.map((phrase): number | undefined => {
        const [from, to] = [phrase[0].fromSec, phrase.at(-1)?.toSec ?? phrase[0].toSec];
        const during = frames.filter((frame) => frame.atSec >= from - 0.1 && frame.atSec <= to + 0.1);
        const talk = (side: "left" | "right") => during.reduce((sum, frame) => sum + frame.talk[side], 0);
        const [left, right] = [talk("left"), talk("right")];

        if (Math.max(left, right) === 0 || Math.max(left, right) < CLEARLY * Math.min(left, right)) {
            return undefined;
        }

        return right > left ? 1 : 0;
    });
    // Where the mouths do not tell it, but the same one speaks before and after, it is he. Else nobody is named.
    const named = speakers.map((speaker, index) => {
        const before = speakers.slice(0, index).findLast((other) => other !== undefined);
        const after = speakers.slice(index + 1).find((other) => other !== undefined);
        return speaker ?? (before === after ? before : undefined);
    });
    return phrases.flatMap((phrase, index) => {
        const speaker = named[index];
        return speaker === undefined ? phrase : phrase.map((word) => ({ ...word, speaker }));
    });
}
