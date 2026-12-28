import { foldWord } from "@genesiscz/utils/recording-editor/transcript-cuts";

/** What a correction changed, word by word, and how to write it into a text that already holds the old words. */

export interface TimedText {
    fromSec: number;
    toSec: number;
    text: string;
}

export interface WordPair {
    fromSec: number;
    toSec: number;
    was: string;
    now: string;
}

/** The punctuation around a word is not part of it. */
export const bare = (word: string) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/** Words that stand at the same second and are written differently now. */
export function changedPairs(before: readonly TimedText[], after: readonly TimedText[]): WordPair[] {
    const at = new Map(after.map((word) => [word.fromSec, word]));
    return before.flatMap((word) => {
        const now = at.get(word.fromSec);
        return now && foldWord(now.text) !== foldWord(word.text) && foldWord(now.text) && foldWord(word.text)
            ? [{ fromSec: word.fromSec, toSec: word.toSec, was: bare(word.text), now: bare(now.text) }]
            : [];
    });
}

/** The wrong forms that stand nowhere in the clip any more. Each of them can be replaced wherever it is written. */
export function vanished(pairs: readonly WordPair[], after: readonly TimedText[]): Map<string, string> {
    const still = new Set(after.map((word) => foldWord(word.text)));
    return new Map(pairs.flatMap((pair) => (still.has(foldWord(pair.was)) ? [] : [[foldWord(pair.was), pair.now]])));
}

const isCapital = (word: string) => word.charAt(0) !== word.charAt(0).toLowerCase();

/** The new word with the capital of the one that it replaces. */
export const asWritten = (now: string, was: string) =>
    isCapital(was) ? now.charAt(0).toUpperCase() + now.slice(1) : now;

/** A text with the words replaced. Spaces, line breaks and punctuation stay. */
export function replaceWords(text: string, changes: ReadonlyMap<string, string>): string {
    return text.replace(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu, (word) => {
        const now = changes.get(foldWord(word));
        return now === undefined ? word : asWritten(now, word);
    });
}

/** A word or a phrase replaced in every line that says it, whole words only; `count` is how often it was said. */
export function replaceInLines<L extends { text: string; fromSec: number }>(
    lines: readonly L[],
    find: string,
    replace: string
): { lines: L[]; count: number } {
    const wanted = find.trim();

    if (!wanted) {
        throw new RangeError("find is empty; give the words to replace");
    }

    const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "giu");
    let count = 0;
    const changed = lines.flatMap((line) => {
        const text = line.text.replace(pattern, (was) => {
            count++;
            return asWritten(replace.trim(), was);
        });
        return text === line.text ? [] : [{ ...line, text }];
    });
    return { lines: changed, count };
}
