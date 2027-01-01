import { UNIT_SYMBOL } from "@genesiscz/utils/text/quantities";
import { UNREAD_SPLIT } from "@genesiscz/utils/text/unread";

/** One spelling for a page, a quote and a sentence, so that they can be compared and still mean what they meant. */

const RAISED: Record<string, string> = {
    ...{ "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9" },
    ...{ "⁺": "+", "⁻": "-", "⁼": "=", "⁽": "(", "⁾": ")", ⁿ: "n", ⁱ: "i" },
};
const LOWERED: Record<string, string> = {
    ...{ "₀": "0", "₁": "1", "₂": "2", "₃": "3", "₄": "4", "₅": "5", "₆": "6", "₇": "7", "₈": "8", "₉": "9" },
    ...{ "₊": "+", "₋": "-", "₌": "=", "₍": "(", "₎": ")" },
};
const HALVES: Record<string, string> = {
    ...{ "½": "1/2", "⅓": "1/3", "⅔": "2/3", "¼": "1/4", "¾": "3/4", "⅕": "1/5", "⅖": "2/5", "⅗": "3/5" },
    ...{ "⅘": "4/5", "⅛": "1/8", "⅜": "3/8", "⅝": "5/8", "⅞": "7/8" },
};
const oneOf = (signs: Readonly<Record<string, string>>) => `[${Object.keys(signs).join("")}]`;
const RAISED_RUN = new RegExp(`${oneOf(RAISED)}+`, "gu");
const LOWERED_RUN = new RegExp(`(\\p{L}?)(${oneOf(LOWERED)}+)`, "gu");
const HALF = new RegExp(`(\\d?)(${oneOf(HALVES)})`, "gu");
const plain = (signs: Readonly<Record<string, string>>, text: string) =>
    [...text].map((sign) => signs[sign] ?? sign).join("");
/** The mark of a footnote, as Wikipedia writes it behind a word: "[2]", "[note 1]". It is no part of the sentence. */
const NOTE = /(?<=\S)\[(?:\d{1,3}|[a-z]|(?:note|pozn\.) \d+|citation needed|zdroj\?)\]/giu;

/**
 * Spaces, quotation marks and dashes differ between a page and a model, so they get one form. What stands above or below the
 * line keeps its meaning: 10⁹ is "10^9" and never 109, m² is "m^2". H₂O is "H2O", as everybody types it.
 */
export const spelled = (text: string): string =>
    text
        .replace(NOTE, "")
        .replace(RAISED_RUN, (run) => `^${plain(RAISED, run)}`)
        .replace(LOWERED_RUN, (_, letter: string, run: string) => `${letter}${letter ? "" : "_"}${plain(LOWERED, run)}`)
        .replace(HALF, (_, digit: string, half: string) => `${digit}${digit ? " " : ""}${HALVES[half]}`)
        .normalize("NFKC")
        // As a formula is typed for TeX: 10^{9}.
        .replace(/\^\{(-?\d+)\}/g, "^$1")
        .replace(/\\(?:times|cdot)(?!\p{L})/gu, "×")
        .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
        .replace(/[\u201c-\u201f\u00ab\u00bb]/g, '"')
        .replace(/[\u2010-\u2015\u2212]/g, "-")
        .replace(/\s+/g, " ")
        .trim();

const SYMBOL_OR_CAPITAL = new RegExp(`(?<=\\d ?)(${UNIT_SYMBOL})(?!\\p{L})|\\p{Lu}`, "gu");

/** Without capital letters, but for the symbol of a unit behind a number: MW is not mW. Every letter keeps its place. */
const lowered = (text: string): string =>
    text.replace(SYMBOL_OR_CAPITAL, (sign, symbol?: string) => {
        const small = sign.toLowerCase();
        return symbol ?? (small.length === sign.length ? small : sign);
    });

interface Spelling {
    /** With its capital letters, which tell where a sentence begins. */
    spelled: string;
    folded: string;
}

const known = new Map<string, Spelling>();
/** The pages of a few videos. Each look at a sentence asks for the same page again; a sentence is folded at once. */
const MOST_KNOWN = 60;
const LEAST_PAGE = 1_000;

function spellingOf(text: string): Spelling {
    const saved = known.get(text);

    if (saved) {
        return saved;
    }

    const own = spelled(text);
    const made = { spelled: own, folded: lowered(own) };

    if (known.size >= MOST_KNOWN) {
        known.clear();
    }

    if (text.length >= LEAST_PAGE) {
        known.set(text, made);
    }

    return made;
}

/** One form for a comparison: see `spelled` and `lowered`. */
export const folded = (text: string): string => spellingOf(text).folded;

export interface Passage {
    /** The quote as the page has it, also where the page has a sign that nobody can type. */
    quote: string;
    /** The sentences of the page that the quote stands in, from their first to their last word. */
    sentences: string[];
    before: string;
    after: string;
    /** All three. A page can take back in one of them what the other one says. */
    around: string;
    /** False: nobody found where the sentence begins or ends, so there may be more of it. */
    isWhole: boolean;
}

const MOST_SENTENCE = 400;
const END = /[.!?…]+["')\]]*(?= |$)/g;
/** A full stop behind one of these, or behind one letter, ends no sentence: "approx. 500", "e.g. a cloud", "např. mrak". */
const SHORTENED =
    /(?:^|[^\p{L}\d])(?:\p{L}|approx|dr|mr|mrs|ms|prof|st|vs|no|nos|fig|etc|inc|ltd|jr|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|cca|např|napr|tzv|tzn|mj|resp|popř|atd|apod|str|obr|sv|min|max|zn|pol|st)\.$/iu;

/** Where the sentences end in a stretch of a page. */
function endsIn(text: string, from: number, to: number): number[] {
    const stretch = text.slice(from, to);
    return [...stretch.matchAll(END)].flatMap((match) => {
        const end = match.index + match[0].length;
        const next = stretch.slice(end + 1, end + 2) || text.slice(from + end + 1, from + end + 2);
        // A sentence begins with a capital letter, a number or a quotation mark.
        const isInside = /\p{Ll}/u.test(next) || (match[0] === "." && SHORTENED.test(stretch.slice(0, end)));
        return isInside ? [] : [from + end];
    });
}

/** The sentences of a short text. "21. století" and "approx. 500" stay whole. */
export function sentencesOf(text: string): string[] {
    const own = spelled(text);
    const ends = endsIn(own, 0, own.length);
    return [0, ...ends].map((from, index) => own.slice(from, ends[index] ?? own.length).trim()).filter(Boolean);
}

/** The place of a quote in a page. The page may have signs between its digits that say "not read", and a quote has none. */
function placeOf(text: string, words: string): readonly [number, number] | null {
    const at = text.indexOf(words);

    if (at >= 0 || !text.includes(UNREAD_SPLIT)) {
        return at < 0 ? null : [at, at + words.length];
    }

    const places: number[] = [];

    for (let index = 0; index < text.length; index++) {
        if (text[index] !== UNREAD_SPLIT) {
            places.push(index);
        }
    }

    const start = text.replaceAll(UNREAD_SPLIT, "").indexOf(words.replaceAll(UNREAD_SPLIT, ""));
    const [first, last] = [places[start], places[start + words.replaceAll(UNREAD_SPLIT, "").length - 1]];
    return start < 0 || first === undefined || last === undefined ? null : [first, last + 1];
}

/** Where a quote stands on a page, or null when the page does not say it (any more). */
export function passageOf(page: string, quote: string): Passage | null {
    const { spelled: text, folded: low } = spellingOf(page);
    const words = folded(quote);
    const place = words ? placeOf(low, words) : null;

    if (!place) {
        return null;
    }

    const [at, end] = place;
    const [least, most] = [Math.max(0, at - 2 * MOST_SENTENCE), Math.min(text.length, end + 2 * MOST_SENTENCE)];
    const ends = endsIn(text, least, most);
    const [before, after] = [ends.filter((item) => item <= at), ends.filter((item) => item >= end)];
    const inside = ends.filter((item) => item > at && item < end);
    const [from, to] = [before.at(-1) ?? least, after[0] ?? most];
    const [first, last] = [before.at(-2) ?? least, after[1] ?? most];
    return {
        quote: text.slice(at, end),
        sentences: [from, ...inside].map((start, index) => text.slice(start, inside[index] ?? to).trim()),
        before: text.slice(first, from).trim(),
        after: text.slice(to, last).trim(),
        around: text.slice(first, last).trim(),
        isWhole: (before.length > 0 || least === 0) && (after.length > 0 || most === text.length),
    };
}
