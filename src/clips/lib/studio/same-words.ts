import { placeAt } from "@genesiscz/utils/text/number-places";
import { compareQuantities, type NumberLanguage, type Quantity, quantitiesIn } from "@genesiscz/utils/text/quantities";
import { UNREAD_FORMULA } from "@genesiscz/utils/text/unread";
import { denialIn, setsUp, takesBack } from "./page-words";
import { type Passage, spelled } from "./spelling";

/**
 * Whether two texts say the same in the same words. Nothing is thrown away because it looks small: "more" and "less", "from"
 * and "to" and "if" turn a sentence around. Only the few words below may stand in one text and not in the other.
 */

type Item = { word: string } | { amount: Quantity };

const LITTLE: Record<NumberLanguage, ReadonlySet<string>> = {
    en: new Set(["a", "an", "the", "one", "also", "too"]),
    cs: new Set("jeden jedna jedno jednoho jedné jednu jedním jednom také taky též".split(" ")),
    sk: new Set("jeden jedna jedno jedného jednej jednu jedným jednom tiež".split(" ")),
};
/** Right before a number they say only that it is a round one. Before "all" or "nothing" they say more. */
const ROUND: Record<NumberLanguage, ReadonlySet<string>> = {
    en: new Set(["about", "approximately", "around", "roughly", "approx", "circa"]),
    cs: new Set(["asi", "zhruba", "přibližně", "okolo", "cca"]),
    sk: new Set(["asi", "zhruba", "približne", "okolo", "cca"]),
};
const OR = new Set(["or", "nebo", "alebo"]);
const WORD = new RegExp(`${UNREAD_FORMULA}|[\\p{L}\\p{N}^_]+(?:['-][\\p{L}\\p{N}]+)*|[?"%=<>+&]`, "gu");

/** The words and the amounts of a text in their order. "500 t" and "five hundred tonnes" are one and the same amount. */
export function itemsOf(text: string, language: NumberLanguage): Item[] {
    const whole = spelled(text);
    const wordsIn = (from: number, to?: number): Item[] =>
        (whole.slice(from, to).toLowerCase().match(WORD) ?? []).map((word) => ({ word }));
    const items: Item[] = [];
    let at = 0;

    for (const amount of quantitiesIn(whole, language)) {
        items.push(...wordsIn(at, amount.from), { amount });
        at = amount.from + amount.text.length;
    }

    return [...items, ...wordsIn(at)];
}

const wordOf = (item: Item | undefined) => (item && "word" in item ? item.word : null);
const amountOf = (item: Item | undefined) => (item && "amount" in item ? item.amount : null);
const isSameAmount = (a: Quantity | null, b: Quantity | null) =>
    a !== null && b !== null && compareQuantities(a, b) === "same";

const isSame = (a: Item | undefined, b: Item | undefined): boolean =>
    isSameAmount(amountOf(a), amountOf(b)) || (wordOf(a) !== null && wordOf(a) === wordOf(b));

/** What is left to compare: without the little words, and without an amount that is only said once more in another unit. */
function heavy(items: readonly Item[], language: NumberLanguage): Item[] {
    const kept: Item[] = [];

    for (const [index, item] of items.entries()) {
        const [word, amount] = [wordOf(item), amountOf(item)];

        if (word !== null) {
            const isRound = ROUND[language].has(word) && amountOf(items[index + 1]) !== null;

            // "too hot" says that a limit was passed; only the "too" that ends a text says no more than "also".
            const isLimit = language === "en" && word === "too" && index < items.length - 1;

            if (!isRound && (!LITTLE[language].has(word) || isLimit)) {
                kept.push(item);
            }

            continue;
        }

        const isJoined = OR.has(wordOf(kept.at(-1)) ?? "");

        if (isSameAmount(amount, amountOf(kept.at(isJoined ? -2 : -1)))) {
            kept.length -= isJoined ? 1 : 0;
        } else {
            kept.push(item);
        }
    }

    return kept;
}

/**
 * Whether a page says this very sentence: every word and every amount of both, in the same order, and nothing around it that
 * takes it back. More words on the page can turn it around ("if it were made of lead"), so they are for a reader.
 */
export function saysSame(clause: string, passage: Passage, language: NumberLanguage): boolean {
    const own = heavy(itemsOf(clause, language), language);

    if (own.length === 0 || !passage.isWhole) {
        return false;
    }

    return passage.sentences.some((sentence, index) => {
        const page = heavy(itemsOf(sentence, language), language);
        const before = passage.sentences[index - 1] ?? passage.before;
        const after = passage.sentences[index + 1] ?? passage.after;
        return (
            page.length === own.length &&
            own.every((item, at) => isSame(item, page[at])) &&
            !setsUp(before, language) &&
            !takesBack(after, language)
        );
    });
}

/** Two words of a voice stand in one text only because nobody says a hyphen or a sign: "3-5" is "three to five". */
const SPOKEN_SIGNS = new Set([
    "and",
    "to",
    "times",
    "equals",
    "plus",
    "a",
    "až",
    "krát",
    "rovná",
    "se",
    "lomeno",
    "je",
    "%",
]);
/** The operators that have a name of their own. A hyphen has none: it is read as "to" and in other ways. */
const OPERATORS: ReadonlyArray<ReadonlySet<string>> = [
    new Set(["plus", "+"]),
    new Set(["times", "krát"]),
    new Set(["equals", "=", "rovná"]),
    new Set(["lomeno"]),
];
const operatorsIn = (words: readonly string[]) =>
    OPERATORS.flatMap((names, at) => (words.some((word) => names.has(word)) ? [at] : [])).join();
/** One of them for the other one turns a sentence around, however alike they look. */
const TURNING: Record<NumberLanguage, readonly string[]> = {
    en: "up down over under above below before after more less most least first last only all some many few with without into from to in out on off possible impossible".split(
        " "
    ),
    cs: "nad pod před po více méně víc míň nejvíce nejméně první poslední jen všechny některé mnoho málo s bez do z na od k nahoru dolů".split(
        " "
    ),
    sk: "nad pod pred po viac menej najviac najmenej prvý posledný len všetky niektoré veľa málo s bez do z na od k hore dole".split(
        " "
    ),
};

export interface Difference {
    /** The voice says something else than the words that are read. */
    faults: string[];
    /** They differ in more than the way of writing, so a person has to see both. */
    differs: boolean;
}

const isWithin = (short: string, long: string): boolean => {
    let at = 0;

    for (const letter of long) {
        at += letter === short[at] ? 1 : 0;
    }

    return at === short.length;
};

/** How many letters of two words are the same ones in the same order, as a share of the longer one. */
function likeness(a: string, b: string): number {
    let row = new Array<number>(b.length + 1).fill(0);

    for (const letter of a) {
        const next = [0];

        for (const [index, other] of [...b].entries()) {
            next.push(letter === other ? (row[index] ?? 0) + 1 : Math.max(row[index + 1] ?? 0, next[index] ?? 0));
        }

        row = next;
    }

    return (row.at(-1) ?? 0) / Math.max(a.length, b.length, 1);
}

const plainLetters = (words: readonly string[]) =>
    words
        .join("")
        .normalize("NFD")
        .replace(/[^\p{L}\p{N}]/gu, "");
const LIKE = 0.45;

/** "NASA" is spoken letter by letter, "např." as "například" and "Hubble" is written "Habl" for a Czech voice. */
function isSpelledOut(written: readonly string[], spoken: readonly string[], raw: string): boolean {
    const [a, b] = [plainLetters(written), plainLetters(spoken)];
    const isShort = written.length <= 2 && spoken.length <= 8;
    const capitals = new Set((raw.match(/\p{Lu}[\p{Lu}\p{N}]+/gu) ?? []).map((word) => word.toLowerCase()));
    const isLetters = written.some((word) => /\d/.test(word) || capitals.has(word)) && a.length <= 6;
    return (
        isShort && (isLetters || (a.length <= b.length && a[0] === b[0] && isWithin(a, b)) || likeness(a, b) >= LIKE)
    );
}

/** "1969" is spoken as "nineteen sixty-nine". */
function withYears(spoken: readonly Item[], written: readonly Item[]): Item[] {
    const years = written.flatMap((item) => amountOf(item) ?? []);
    const joined: Item[] = [];

    for (const item of spoken) {
        const [last, now] = [amountOf(joined.at(-1)), amountOf(item)];
        const year =
            last && now && last.unit === null
                ? years.find(({ value }) => value >= 1000 && value === last.value * 100 + now.value)
                : undefined;

        if (year) {
            joined[joined.length - 1] = { amount: year };
        } else {
            joined.push(item);
        }
    }

    return joined;
}

/** The stretches in which two lists differ, from their longest common part. */
function differences(a: readonly Item[], b: readonly Item[], same: (one: Item, two: Item) => boolean): Stretch[] {
    const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    const at = (i: number, j: number) => best[i]?.[j] ?? 0;
    const isPair = (i: number, j: number) => {
        const [one, two] = [a[i], b[j]];
        return one !== undefined && two !== undefined && same(one, two);
    };

    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            (best[i] as number[])[j] = isPair(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
        }
    }

    const found: Stretch[] = [];
    let [i, j] = [0, 0];
    let open: Stretch | null = null;

    while (i < a.length || j < b.length) {
        if (isPair(i, j) && at(i, j) === at(i + 1, j + 1) + 1) {
            [i, j, open] = [i + 1, j + 1, null];
            continue;
        }

        if (!open) {
            open = { written: [], spoken: [] };
            found.push(open);
        }

        const [one, two] = [a[i], b[j]];

        if (one && (j >= b.length || at(i + 1, j) >= at(i, j + 1))) {
            open.written.push(one);
            i += 1;
        } else if (two) {
            open.spoken.push(two);
            j += 1;
        }
    }

    return found;
}

const shown = (items: readonly Item[]) =>
    items.map((item) => ("word" in item ? item.word : item.amount.text)).join(" ");

/** A question mark is none: "It weighs 500 tonnes?" says nothing any more. */
const isSign = (words: readonly string[]) =>
    words.every((word) => word !== "?" && (SPOKEN_SIGNS.has(word) || !/[\p{L}\p{N}]/u.test(word)));
const wordsOf = (items: readonly Item[]) => items.flatMap((item) => wordOf(item) ?? []);
const amountsOf = (items: readonly Item[]) => items.filter((item) => "amount" in item);

interface Stretch {
    written: Item[];
    spoken: Item[];
}

/** Another number is heard than the one that is read. Null: both have none here. */
function numberFault({ written, spoken }: Stretch, all: readonly Item[]): string | null {
    const [read, heard] = [amountsOf(written), amountsOf(spoken)];

    if (read.length === 0) {
        return heard.length === 0
            ? null
            : `The voice says another number: it says ${shown(heard)}, and that is not written`;
    }

    const instead = heard.length > 0 ? heard : amountsOf(all);
    return instead.length > 0
        ? `The voice says another number: ${shown(read)} is written, and it says ${shown(instead)}`
        : `The voice does not say the number ${shown(read)}`;
}

/** What is wrong with a stretch of words that differ. Null: only a sign, or a word that is written as it sounds. */
function wordFault({ written, spoken }: Stretch, say: string, language: NumberLanguage): string | null {
    const [read, heard] = [wordsOf(written), wordsOf(spoken)];

    if (isSign(read)) {
        if (!isSign(heard)) {
            return `The voice says more than is written: "${shown(spoken)}"`;
        }

        const [shownAs, saidAs] = [operatorsIn(read), operatorsIn(heard)];
        return shownAs && saidAs && shownAs !== saidAs
            ? `The voice says other words: "${read.join(" ")}" is written, and it says "${heard.join(" ")}"`
            : null;
    }

    if (isSign(heard)) {
        return `The voice leaves out what is written: "${shown(written)}"`;
    }

    const [a, b] = [read.join(" "), heard.join(" ")];
    const isTurned =
        (denialIn(a, language, b) === null) !== (denialIn(b, language, a) === null) ||
        [...read, ...heard].some((word) => TURNING[language].includes(word));
    return isTurned || !isSpelledOut(read, heard, say)
        ? `The voice says other words: "${a}" is written, and it says "${b}"`
        : null;
}

/** The words that are read against the words that are heard. */
export function heardAgainst(say: string, sayAs: string, language: NumberLanguage): Difference {
    const written = itemsOf(say, language);
    const spoken = withYears(itemsOf(sayAs, language), written);
    // "July 20" is spoken as "July twentieth", and "3rd" as "third", which is a word like others elsewhere.
    const isPlace = (a: Quantity | null, b: Item) => {
        const two = amountOf(b);
        const word = placeAt([{ word: wordOf(b) ?? "", digits: null }], 0, language);
        return (
            a !== null &&
            !a.unit &&
            (two ? !two.unit && two.isPlace && a.value === two.value : a.isPlace && a.value === word?.value)
        );
    };
    const parts = differences(written, spoken, (a, b) => isSame(a, b) || isPlace(amountOf(a), b));
    const faults = parts.flatMap((part) => numberFault(part, spoken) ?? wordFault(part, say, language) ?? []);
    const isWordy = (part: Stretch) => !isSign(wordsOf(part.written)) || !isSign(wordsOf(part.spoken));
    return { faults, differs: faults.length > 0 || parts.some(isWordy) };
}
