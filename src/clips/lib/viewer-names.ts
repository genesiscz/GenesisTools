import { foldChat } from "./words";

/** Marks a login even when nobody told us who wrote: "streamfan_99", "k4rel". */
const LOGIN_LIKE = /_|\p{L}\d+\p{L}|\p{L}\d{2,}/u;
/** Shorter names are common words and letters, and only the exact word counts as the name. */
const MIN_STEM = 4;
const MAX_ENDING = 3;

const lettersOf = (text: string) => foldChat(text).replace(/[^\p{L}\p{N}_]/gu, "");

export interface NameMatcher {
    /** Whether this word is the name of somebody who wrote in the chat, or can be one. */
    isName(word: string): boolean;
    /** The same for words said one after the other: "Coffee Guy" is the viewer coffeeguy. */
    isSpokenName(words: readonly string[]): boolean;
}

/**
 * Names as people write them: without the digits of the login ("karel" for karel_123) and with a Czech ending
 * ("Alici" for alice). A word that only looks like a name is refused too, because the picture never shows a viewer.
 */
export function nameMatcher(viewers: ReadonlySet<string>): NameMatcher {
    const exact = new Set<string>();
    const stems = new Set<string>();

    for (const viewer of viewers) {
        const name = foldChat(viewer);
        // As a spoken word is read: without the signs of the login.
        const said = lettersOf(viewer);
        const plain = said.replace(/[\d_]+$/u, "").replace(/^[\d_]+/u, "");
        exact.add(name);
        exact.add(said);
        exact.add(said.replace(/_/g, ""));

        // Who says the name leaves out the digits, and with them every "_" of the login.
        for (const alias of [plain, plain.replace(/_/g, "")]) {
            if (alias.length >= MIN_STEM) {
                exact.add(alias);
                stems.add(alias.length > MIN_STEM ? alias.replace(/[aeiouy]$/u, "") : alias);
            }
        }
    }

    const known = (word: string) => {
        if (exact.has(word)) {
            return true;
        }

        for (let length = Math.max(MIN_STEM, word.length - MAX_ENDING); length <= word.length; length += 1) {
            if (stems.has(word.slice(0, length))) {
                return true;
            }
        }

        return false;
    };

    return {
        isName(word) {
            const letters = lettersOf(word);
            return letters.length > 0 && (LOGIN_LIKE.test(letters) || known(letters));
        },
        isSpokenName(words) {
            const starts = words.map((word) => word.replace(/^[^\p{L}]+/u, ""));

            // Speech holds thousands of common words, so only one written as a name (a capital letter) is compared.
            if (!starts.every((word) => /^\p{Lu}/u.test(word))) {
                return false;
            }

            const joined = lettersOf(words.join(""));
            return joined.length >= 3 && known(joined);
        },
    };
}
