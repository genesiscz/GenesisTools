import lists from "./caption-words.json";
import { foldChat } from "./words";

/**
 * The one word of a card that matters most, which its look gives another colour. The scores follow captionEmphasis.ts
 * of Cutawan (MIT, https://github.com/JeremySNR/cutawan); how loud a word is was added, because a voice says it better
 * than a list.
 */

export interface AccentWord {
    text: string;
    /** Robust units above his usual voice. */
    z: number;
}

const SMALL: ReadonlySet<string> = new Set(foldChat(lists.small).split(" "));
const STRONG: ReadonlySet<string> = new Set(foldChat(lists.strong).split(" "));
const SCORE = { number: 4, strong: 3, name: 2.5, long: 0.5, perZ: 0.9, mostZ: 3 };
/** Below this no word stands out, and a card without a colour is calmer. */
const LEAST = 2.5;
const LONG = 8;

/** "Chceš", "Pojďme": a caption track writes the start of a sentence large, also where it sets no point before it. */
const VERB = /(?:[eěíá]š|me|te)$/u;

const bare = (text: string) => text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

function scoreOf(word: AccentWord, startsSentence: boolean): number {
    const text = bare(word.text);
    const plain = foldChat(text);

    if (!plain || SMALL.has(plain)) {
        return 0;
    }

    // Everything in capitals says nothing about a single word.
    const isName = !startsSentence && /^\p{Lu}\p{Ll}/u.test(text) && !VERB.test(text);
    return (
        (/\d/.test(plain) ? SCORE.number : 0) +
        (STRONG.has(plain) ? SCORE.strong : 0) +
        (isName ? SCORE.name : 0) +
        (plain.length >= LONG ? SCORE.long : 0) +
        SCORE.perZ * Math.min(SCORE.mostZ, Math.max(0, word.z))
    );
}

/** The place of that word in the card, or null. `before` is the last word of the card before it. */
export function accentOf(words: readonly AccentWord[], before?: string): number | null {
    const scores = words.map((word, index) => {
        const previous = index > 0 ? words[index - 1].text : before;
        return scoreOf(word, previous === undefined || /[.!?…]["“”'»]*$/u.test(previous));
    });
    const best = Math.max(0, ...scores);
    return best >= LEAST ? scores.indexOf(best) : null;
}
