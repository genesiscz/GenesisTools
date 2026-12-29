import blocklist from "./chat-blocklist.json";
import { foldChat } from "./words";

/**
 * Which chat messages may never stand in a picture. The list is data (chat-blocklist.json). When in doubt a message is
 * left out: a missed joke costs nothing, a slur on a paid channel can cost the video.
 */

/** Digits and signs that stand for letters. "1" can be an i or an l, so both readings are tried. */
const LEET: ReadonlyArray<Record<string, string>> = ["i", "l"].map((one) => ({
    "0": "o",
    "1": one,
    "3": "e",
    "4": "a",
    "5": "s",
    "7": "t",
    "8": "b",
    "9": "g",
    "@": "a",
    $: "s",
    "!": "i",
    "|": "l",
}));
/** A token of this many letters can be a piece of a word that was broken with spaces or dots. */
const PIECE = 3;
const MAX_PIECES = 20;
const HOMOGLYPH = /(?=\S*[\p{Script=Cyrillic}\p{Script=Greek}])(?=\S*\p{Script=Latin})\S+/u;

function patternOf(entry: string): string {
    const stem = entry.endsWith("*");
    const word = foldChat(stem ? entry.slice(0, -1) : entry);
    const letters = word.replace(/(.)\1*/gu, (run: string, letter: string) =>
        run.length > 1 ? `${letter}{${run.length},}` : `${letter}+`
    );
    return stem ? `${letters}.*` : letters;
}

function matcherOf(lists: Record<string, readonly string[]>): RegExp {
    const patterns = [...new Set(Object.values(lists).flat())].map(patternOf);
    return new RegExp(`^(?:${patterns.join("|")})$`, "u");
}

const HATE = matcherOf(blocklist.hate);
const SWEARING = matcherOf(blocklist.swearing);
const PHRASES = blocklist.phrases.map(foldChat);

/** A word with letters in it, its look-alike digits and signs read as letters. */
const inLetters = (word: string, leet: Record<string, string>) =>
    /\p{L}/u.test(word) ? word.replace(/[01345789@$!|]/gu, (sign) => leet[sign] ?? sign) : word;

/** The words of a message as they are read, with look-alike digits turned into letters. */
function readings(message: string): Array<{ leet: Record<string, string>; tokens: string[] }> {
    const folded = foldChat(message);
    const tokens = folded.split(/[^\p{L}\p{N}@$!|]+/u).filter(Boolean);
    return LEET.map((leet) => ({
        leet,
        tokens: tokens.map((token) => inLetters(token.replace(/^[!|]+|[!|]+$/gu, ""), leet)),
    }));
}

/** Every word, and every run of neighbours that can be one word broken apart ("n i g", "ci gan"). */
function candidates(tokens: readonly string[]): string[] {
    const joined: string[] = [...tokens];

    for (let from = 0; from < tokens.length; from++) {
        let word = tokens[from];
        let short = word.length <= PIECE;

        for (let to = from + 1; to < Math.min(tokens.length, from + MAX_PIECES); to++) {
            short ||= tokens[to].length <= PIECE;

            if (!short || (to - from > 1 && tokens[to].length > PIECE)) {
                break;
            }

            word += tokens[to];
            joined.push(word);
        }
    }

    return joined;
}

export function mayShow(message: string, { clean = false }: { clean?: boolean } = {}): boolean {
    if (blocklist.symbols.some((symbol) => message.includes(symbol)) || HOMOGLYPH.test(message)) {
        return false;
    }

    return readings(message).every(({ leet, tokens }) => {
        const sentence = ` ${tokens.join(" ")} `;
        const raw = ` ${foldChat(message).replace(/[^\p{L}\p{N}]+/gu, " ")} `;

        if (PHRASES.some((phrase) => sentence.includes(` ${phrase} `) || raw.includes(` ${phrase} `))) {
            return false;
        }

        const isListed = (word: string) => HATE.test(word) || (clean && SWEARING.test(word));
        // A digit that stood alone becomes a letter only once it is joined to its word. The number itself stays too.
        return !candidates(tokens).some((word) => isListed(word) || isListed(inLetters(word, leet)));
    });
}
