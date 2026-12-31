/**
 * What a question asks for, as words that a search can find: the function words are left out, and each other word is cut
 * to the part that its forms share ("smlouvu" finds "smlouva"). Czech, Slovak and English.
 */
import { foldAccents, STOP_WORDS, stemOf } from "./czech-words";

const ENGLISH = new Set(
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

/** The words that carry the question, the first `max` of them. Empty when it has function words only. */
export function questionTerms(question: string, max = 8): QuestionTerm[] {
    const terms = new Map<string, QuestionTerm>();

    for (const [index, [word]] of [...question.normalize("NFC").matchAll(WORD)].entries()) {
        const folded = foldAccents(word);

        if (STOP_WORDS.has(folded) || ENGLISH.has(folded) || CZECH.has(folded)) {
            continue;
        }

        const stem = stemmed(folded);
        const name = /\d/.test(word) || (index > 0 && /^\p{Lu}/u.test(word));

        if (!terms.has(stem)) {
            terms.set(stem, { word, stem, weight: name ? 1.5 : 1 });
        }
    }

    return [...terms.values()].slice(0, max);
}

const isForm = (folded: string, { stem }: QuestionTerm) =>
    folded === stem || (stem.length >= 4 && folded.startsWith(stem)) || stemmed(folded) === stem;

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

    const found = [...line.matchAll(WORD)].flatMap(({ 0: word, index }) => {
        const term = terms.find((item) => isForm(foldAccents(word), item));
        return term === undefined ? [] : [{ index, term }];
    });
    let start = 0;
    let best = 0;

    for (const { index } of found) {
        const near = new Set(
            found.filter((other) => other.index >= index && other.index < index + size * 0.7).map(({ term }) => term)
        );
        const weight = [...near].reduce((sum, term) => sum + term.weight, 0);

        if (weight > best) {
            best = weight;
            start = index;
        }
    }

    const from = start < size * 0.2 ? 0 : line.lastIndexOf(" ", start - Math.round(size * 0.15)) + 1;
    const cut = line.slice(from, from + size);
    const end = from + size >= line.length ? cut : cut.slice(0, Math.max(cut.lastIndexOf(" "), 1));
    return `${from > 0 ? "… " : ""}${end}${from + end.length < line.length ? " …" : ""}`;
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
        .map(({ stem }) => [...stem].map((letter) => (ACCENTS[letter] ? `[${ACCENTS[letter]}]` : letter)).join(""))
        .join("|");
}
