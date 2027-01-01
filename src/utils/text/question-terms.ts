/**
 * What a question asks for, as words that a search can find: the function words are left out, and each other word is cut
 * to the part that its forms share ("smlouvu" finds "smlouva"). Czech, Slovak and English.
 */
import { foldAccents, STOP_WORDS, stemOf } from "./czech-words";

export const ENGLISH_WORDS: ReadonlySet<string> = new Set(
    "a about after all also an and any are as at be been before but by can could did do does for from get got had has have he her him his how i if in into is it its last let me more my no not of on or our out over said say she should so some than that the their them then there these they this to up us was we were what when where which who whom whose why will with would you your".split(
        " "
    )
);
/** Question words that a clips search has no use for, folded. */
const CZECH = new Set(
    "kdy kdo koho komu cim kam odkud jaka jake jakou jakeho cemu nejak jeste mame jde slo rekl rekla rekli rekly rikal rikala rikali psal psala psali o s z v u k i a".split(
        " "
    )
);
const WORD = /[\p{L}\p{N}]+/gu;

export interface QuestionTerm {
    /** As the question writes it. */
    word: string;
    /** Its folded beginning that every form shares. */
    stem: string;
    /** What a source searches for: the stem, or the shorter one of the singular ("jobs" finds "job"). */
    find: string;
    /** A name or a number says more than another word. */
    weight: number;
}

function stemmed(folded: string): string {
    if (folded.length < 4 || /\d/.test(folded)) {
        return folded;
    }

    const stem = stemOf(folded);
    return stem === folded && folded.length > 4 && /[^s]s$/.test(folded) ? folded.slice(0, -1) : stem;
}

/**
 * The stem of the word without an English plural "s". It is a second form beside the Czech stem, never instead of it:
 * "calls" and "call" meet in it, although the Czech ending "l" cuts only "call".
 */
function singularStem(folded: string): string {
    return folded.length > 3 && /[^s]s$/.test(folded) ? stemmed(folded.slice(0, -1)) : stemmed(folded);
}

/** The words that carry the question, the first `max` of them. Empty when it has function words only. */
export function questionTerms(question: string, max = 8): QuestionTerm[] {
    const terms = new Map<string, QuestionTerm>();

    for (const [index, [word]] of [...question.normalize("NFC").matchAll(WORD)].entries()) {
        const folded = foldAccents(word);

        if (STOP_WORDS.has(folded) || ENGLISH_WORDS.has(folded) || CZECH.has(folded)) {
            continue;
        }

        const stem = stemmed(folded);
        const name = /\d/.test(word) || (index > 0 && /^\p{Lu}/u.test(word));
        const singular = singularStem(folded);

        if (!terms.has(stem)) {
            const find = singular.length < stem.length ? singular : stem;
            terms.set(stem, { word, stem, find, weight: name ? 1.5 : 1 });
        }
    }

    return [...terms.values()].slice(0, max);
}

function isForm(folded: string, { stem, find }: QuestionTerm): boolean {
    // Every form begins with `find`, so most words of a long text end here.
    if (!folded.startsWith(find)) {
        return false;
    }

    if (folded === stem || (stem.length >= 4 && folded.startsWith(stem))) {
        return true;
    }

    const own = stemmed(folded);
    const single = singularStem(folded);
    return own === stem || own === find || single === stem || single === find;
}

/** The words of the question that the text holds. */
export function heldTerms(text: string, terms: readonly QuestionTerm[]): QuestionTerm[] {
    const words = [...new Set([...foldAccents(text).matchAll(WORD)].map(([word]) => word))];
    return terms.filter((term) => words.some((word) => isForm(word, term)));
}

/** The same words, where one that few of the texts hold says more: "hosting" finds the place, "found" does not. */
export function weighTerms(terms: readonly QuestionTerm[], held: readonly (readonly QuestionTerm[])[]): QuestionTerm[] {
    return terms.map((term) => {
        const count = held.filter((list) => list.includes(term)).length;
        return { ...term, weight: term.weight * (1 + Math.log((held.length + 1) / (count + 1))) };
    });
}

/** The part of a long text where most of the words stand together, on one line. */
export function passageOf(text: string, terms: readonly QuestionTerm[], size = 280): string {
    const line = text.normalize("NFC").replace(/\s+/g, " ").trim();

    if (line.length <= size) {
        return line;
    }

    // A long text says the same words again and again, so each one is folded and compared once.
    const known = new Map<string, QuestionTerm | undefined>();
    const found = [...line.matchAll(WORD)].flatMap(({ 0: word, index }) => {
        if (!known.has(word)) {
            const folded = foldAccents(word);
            known.set(
                word,
                terms.find((item) => isForm(folded, item))
            );
        }

        const term = known.get(word);
        return term === undefined ? [] : [{ index, term }];
    });
    let start = 0;
    let best = 0;
    /** How often each word stands in the window that moves over the places: a long text holds thousands. */
    const near = new Map<QuestionTerm, number>();
    let end = 0;

    for (const { index, term } of found) {
        while (end < found.length && found[end].index < index + size * 0.7) {
            near.set(found[end].term, (near.get(found[end].term) ?? 0) + 1);
            end++;
        }

        const weight = [...near.keys()].reduce((sum, item) => sum + item.weight, 0);

        if (weight > best) {
            best = weight;
            start = index;
        }

        const left = (near.get(term) ?? 1) - 1;

        if (left === 0) {
            near.delete(term);
        } else {
            near.set(term, left);
        }
    }

    // Back to the beginning of a word, but not past half of the passage: a long word with no space has none near.
    const space = start < size * 0.2 ? -1 : line.lastIndexOf(" ", start - Math.round(size * 0.15));
    const from = start < size * 0.2 ? 0 : space >= 0 && start - space <= size / 2 ? space + 1 : start;
    const cut = line.slice(from, from + size);
    const last = cut.lastIndexOf(" ");
    // A cut at a space before the found word would lose that word.
    const shown = from + size >= line.length || last <= start - from ? cut : cut.slice(0, last);
    return `${from > 0 ? "… " : ""}${shown}${from + shown.length < line.length ? " …" : ""}`;
}

const ACCENTS: Record<string, string> = {
    a: "aáä",
    c: "cč",
    d: "dď",
    e: "eéě",
    i: "ií",
    l: "lĺľ",
    n: "nň",
    o: "oóôö",
    r: "rřŕ",
    s: "sš",
    t: "tť",
    u: "uúůü",
    y: "yý",
    z: "zž",
};

/** A pattern that finds any of the words in a text with accents, for a search that does not fold its text. */
export function termsPattern(terms: readonly QuestionTerm[]): string {
    return terms
        .map(({ find }) => [...find].map((letter) => (ACCENTS[letter] ? `[${ACCENTS[letter]}]` : letter)).join(""))
        .join("|");
}
