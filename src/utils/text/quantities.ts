import { placeAt, shareAt } from "./number-places";
import { type NumberLanguage, readNumber } from "./number-words";
import { MONEY, type Unit, unitAt } from "./units";
import { UNREAD_SPLIT } from "./unread";

/**
 * The amounts of a text as values with their units: "500,000 kilograms", "500 tun", "nine hundred tonnes", "10^9 droplets".
 * Two of them can be compared, so that somebody else's words can be held against a source. English, Czech and Slovak.
 */

export type { NumberLanguage } from "./number-words";
export type { Unit } from "./units";
export { UNIT_SYMBOL } from "./units";

export interface Quantity {
    value: number;
    /** Other numbers that the same signs can mean: "500.000" is 500 in English and 500 thousand on many pages. */
    others: number[];
    /** What is written before a word for a large number: 1.1 of "1.1 million". */
    mantissa: number;
    /** The digits as they are written; null: it is written in words. */
    digits: string | null;
    /** Null: no unit that is known here stands beside it. */
    unit: Unit | null;
    /** 1: "more than", -1: "less than", 0: neither. */
    bound: -1 | 0 | 1;
    isNegative: boolean;
    /** It names a place or a decade and counts nothing: "21st", "28. prosince", "1990s". */
    isPlace: boolean;
    /** The number as it is written, with its unit. */
    text: string;
    /** Where that begins in the text. */
    from: number;
}

const GROUPED = String.raw`\d{1,3}(?: \d{3})+`;
const DIGITS: Record<"point" | "comma", string> = {
    point: String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|${GROUPED}(?:\.\d+)?(?!\d)|\d{1,3}(?:'\d{3})+(?!\d)|\d{1,3}(?:\.\d{3}){2,}(?!\d)|\d+(?:\.\d+)?`,
    comma: String.raw`${GROUPED}(?:,\d+)?(?!\d)|\d{1,3}(?:'\d{3})+(?!\d)|\d{1,3}(?:\.\d{3})+(?:,\d+)?(?!\d)|\d{1,3}(?:,\d{3}){2,}(?!\d)|\d+(?:,\d+)?`,
};
const styleOf = (language: NumberLanguage) => (language === "en" ? "point" : "comma");

function numberFrom(digits: string, language: NumberLanguage): number {
    const plain = digits.replace(/[ ']/g, "");
    const [point, group] = language === "en" ? [".", ","] : [",", "."];
    const isAllGroups = plain.split(point).length > 2;
    return Number(isAllGroups ? plain.replace(/[.,]/g, "") : plain.replaceAll(group, "").replace(point, "."));
}

/** "500.000" in English and "5,000" in Czech: three digits behind the sign, as in a group of the other way of writing. */
const EITHER = { point: /^[1-9]\d{0,2}\.\d{3}$/, comma: /^[1-9]\d{0,2},\d{3}$/ };
const SPLIT = String.raw`\d+(?:[.,]\d+)?(?:${UNREAD_SPLIT}\d+)+`;

/** "10^9", "1.5 × 10^9", "2 1/2" and a plain number. Digits inside a word (H2O, km3) are part of its name. */
const written = (style: "point" | "comma") =>
    new RegExp(
        String.raw`(?<![\p{L}\d^_.,${UNREAD_SPLIT}])(?:(${SPLIT})|(${DIGITS[style]}) ?[×x·*] ?10\^(-?\d+)|(${DIGITS[style]})\^(-?\d+)|(?:(\d+) )?([1-7])\/([2-8])(?![\d/])|(${DIGITS[style]}))|\p{L}+|[^\s\p{L}\d]`,
        "gu"
    );
const WRITTEN = { point: written("point"), comma: written("comma") };

interface Token {
    word: string;
    digits: number | null;
    others: number[];
    from: number;
    to: number;
}

/** What the digits of one number say, and what they can say too. */
function readingsOf(match: RegExpMatchArray, language: NumberLanguage): number[] {
    const [, split, scaled, tens, base, power, whole, over, under, plain] = match;
    const number = (digits: string) => numberFrom(digits, language);

    if (split !== undefined) {
        // The small digits behind can be a power, a note, or only the next group of the same number.
        const parts = split.split(UNREAD_SPLIT);
        const [first, last] = [number(parts[0] ?? ""), Number(parts.at(-1))];
        return [number(parts.join("")), first, ...(parts.length === 2 && last < 40 ? [first ** last] : [])];
    }

    if (scaled !== undefined) {
        return [number(scaled) * 10 ** Number(tens)];
    }

    if (base !== undefined) {
        // Nobody writes tonnes as 500²: the small number is a note, unless it stands at a ten.
        return number(base) === 10 ? [10 ** Number(power)] : [number(base), number(base) ** Number(power)];
    }

    if (over !== undefined) {
        return [Number(whole ?? 0) + Number(over) / Number(under)];
    }

    const value = number(plain ?? "");
    return EITHER[styleOf(language)].test(plain ?? "") ? [value, Math.round(value * 1000)] : [value];
}

function tokensOf(text: string, language: NumberLanguage): Token[] {
    return [...text.matchAll(WRITTEN[styleOf(language)])].map((match) => {
        const [word] = match;
        const [value = null, ...others] = /^\d/.test(word) ? readingsOf(match, language) : [];
        return { word: word.toLowerCase(), digits: value, others, from: match.index, to: match.index + word.length };
    });
}

const MORE: Record<NumberLanguage, RegExp> = {
    en: /(?<!\p{L})(more than|over|at least|above|no less than|greater than|exceeding|upwards of)\s$/u,
    cs: /(?<!\p{L})(víc(e)? (než|jak)|přes|nad|aspoň|alespoň|nejméně|nejmíň|minimálně)\s$/u,
    sk: /(?<!\p{L})(viac (ako|než)|vyše|cez|nad|aspoň|najmenej|minimálne)\s$/u,
};
const LESS: Record<NumberLanguage, RegExp> = {
    en: /(?<!\p{L})(less than|fewer than|under|at most|up to|below|no more than)\s$/u,
    cs: /(?<!\p{L})((méně|míň) než|pod|nejvýše?|nejvíce?|maximálně|až|do)\s$/u,
    sk: /(?<!\p{L})(menej (ako|než)|pod|najviac|maximálne|až|do)\s$/u,
};
const BELOW_ZERO = /^ ?(degrees? |stupňů |stupňov )?(celsius |celsia |celzia )?(below zero|pod nulou)/;

const PLACE_BEHIND: Record<NumberLanguage, RegExp> = {
    en: /^(?:st|nd|rd|th|'?s)(?!\p{L})/u,
    cs: /^\. (?=\p{Ll})/u,
    sk: /^\. (?=\p{Ll})/u,
};
const A_HALF_MORE = /^ (?:and a half|a půl|a pol)(?!\p{L})/u;

interface Found {
    value: number;
    others: number[];
    mantissa: number;
    isPlace: boolean;
    isShare: boolean;
    /** How many tokens of the phrase it takes. */
    length: number;
}

function numberAt(words: readonly Token[], at: number, after: string, language: NumberLanguage): Found | null {
    const first = words[at];
    const share = shareAt(words, at, language);

    if (share) {
        return { ...share, others: [], mantissa: share.value, isPlace: false, isShare: true };
    }

    const place = first?.digits === null ? placeAt(words, at, language) : null;

    // "first", "second" and "third" are words like others in most sentences.
    if (place && (place.value > 3 || place.length > 1)) {
        return { ...place, others: [], mantissa: place.value, isPlace: true, isShare: false };
    }

    const run = readNumber(words, at, language);

    if (!run) {
        return null;
    }

    const digits = first?.digits;
    const others = digits ? first.others.map((other) => (run.value / digits) * other) : [];
    const isPlace = run.length === 1 && digits !== null && PLACE_BEHIND[language].test(after);
    return { ...run, others, isPlace, isShare: false };
}

/** "metr a půl", "an hour and a half": a unit alone, and a half more of it. */
function halfMoreAt(text: string, language: NumberLanguage): { unit: Unit; length: number } | null {
    const found = unitAt(text, language);
    const more = found && A_HALF_MORE.exec(text.slice(found.length));
    return found && more ? { unit: found.unit, length: found.length + more[0].length } : null;
}

/** More than any word of a bound, a sign or "below zero" takes, so no text is copied from its start for each number. */
const BESIDE = 48;

const JOINS = /^ ?(-|to|až|or|nebo|alebo|and|a) ?$/u;

/** Every amount of a text, in its order. */
export function quantitiesIn(text: string, language: NumberLanguage): Quantity[] {
    // A hyphen joins two words of a number, "twenty-five", so it is not one of them. Every other sign stays a token that
    // no reader of numbers takes, so it ends a number by itself: "five, six".
    const words = tokensOf(text, language).filter(({ word }) => word !== "-");
    /** The first token from `at` on that begins at or behind a place in the text. */
    const firstFrom = (at: number, place: number) => {
        let next = at;

        while (next < words.length && words[next].from < place) {
            next++;
        }

        return next;
    };
    const found: Array<Quantity & { joinsNext: boolean }> = [];

    for (let at = 0; at < words.length; ) {
        const first = words[at];
        const run = numberAt(words, at, text.slice(first.to), language);
        const last = words[at + (run?.length ?? 1) - 1];

        if (!last) {
            break;
        }

        const lead = text.slice(Math.max(0, first.from - BESIDE), first.from).toLowerCase();
        const bound = LESS[language].test(lead) ? -1 : MORE[language].test(lead) ? 1 : 0;

        if (!run) {
            const half =
                first.digits === null && /^\p{L}/u.test(first.word) && halfMoreAt(text.slice(first.from), language);

            if (half) {
                const end = first.from + half.length;
                const amount = { value: 1.5, mantissa: 1.5, others: [], digits: null, unit: half.unit };
                const isNegative = false;
                const place = { isPlace: false, text: text.slice(first.from, end), from: first.from };
                found.push({ ...amount, bound, isNegative, ...place, joinsNext: false });
                at = firstFrom(at, end);
            } else {
                at++;
            }

            continue;
        }

        const after = text.slice(last.to);
        // Nothing stands before the first letter, and `at(-1)` would read the last one.
        const sign = first.from > 0 ? MONEY[text[first.from - 1]] : undefined;
        // "a hundredth of a millimetre"
        const of = run.isShare ? (/^ of (?:an? |the )?/u.exec(after)?.[0].length ?? 0) : 0;
        const behind = run.isPlace ? null : unitAt(of > 0 ? ` ${after.slice(of)}` : after, language);
        const unit = sign
            ? { unit: { kind: sign, factor: 1, text: text.slice(first.from - 1, first.from) }, length: 0 }
            : behind && { unit: behind.unit, length: behind.length + (of > 0 ? of - 1 : 0) };
        const rest = after.slice(unit?.length ?? 0);
        const more = unit ? (A_HALF_MORE.exec(rest)?.[0].length ?? 0) : 0;
        const ending =
            run.isPlace && first.digits !== null ? (PLACE_BEHIND[language].exec(after)?.[0].trim().length ?? 0) : 0;
        const end = last.to + (unit?.length ?? 0) + more + ending;
        let ahead = firstFrom(at, last.to);

        while (ahead < words.length && words[ahead].digits === null) {
            ahead++;
        }

        const next = words[ahead]?.from ?? last.to;
        // "-" or "or" between two numbers is short.
        const between = next - last.to > BESIDE ? null : text.slice(last.to, next).toLowerCase();
        found.push({
            value: run.value + (more > 0 ? 0.5 : 0),
            others: run.others,
            mantissa: run.mantissa + (more > 0 ? 0.5 : 0),
            digits: first.digits === null ? null : text.slice(first.from, first.to),
            unit: unit?.unit ?? null,
            bound,
            isNegative:
                /(^|[^\p{L}\d])-$|(minus|mínus) $/u.test(lead) ||
                BELOW_ZERO.test(after.slice(0, BESIDE).toLowerCase()) ||
                BELOW_ZERO.test(rest.slice(0, BESIDE).toLowerCase()),
            isPlace: run.isPlace,
            text: text.slice(first.from, end),
            from: first.from,
            joinsNext: !unit && between !== null && JOINS.test(between),
        });
        at = firstFrom(at, more > 0 ? end : last.to);
    }

    // "240 to 300 cm": the unit behind the second one is the one of both.
    for (let index = found.length - 2; index >= 0; index--) {
        const [one, next] = [found[index], found[index + 1]];

        if (one?.joinsNext && next?.unit && !next.unit.kind.startsWith("money")) {
            one.unit = next.unit;
        }
    }

    return found.map(({ joinsNext: _joins, ...quantity }) => quantity);
}

/** What a rounded conversion may be off at most: "11,000 pounds" is "5 tonnes". */
const ROUNDED = 0.05;
/** A ton of the US has 907 kg and one of the UK 1016. */
const LOOSE = 0.12;
const EXACT = 1e-9;
const near = (a: number, b: number, share: number) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * share;
/** How exactly a number is said: 150 million has two digits, 4.99 has three. */
const digitsOf = (value: number) =>
    (Number(value.toPrecision(9)).toExponential().split("e")[0] ?? "").replace(/\D/g, "").length;
/** One of them is the other one, rounded as far as it is written. */
const isRounded = (exact: number, said: number) =>
    near(Number(exact.toPrecision(digitsOf(said))), said, EXACT) && near(exact, said, ROUNDED);
/** Metres and kilometres: nobody has to round between them. */
const isTenfold = (ratio: number) => near(ratio, 10 ** Math.round(Math.log10(ratio)), EXACT);

/** "tons" and "gallons" are other ones in America and in Britain. The same word on both sides is no question. */
const isLoose = ([one, two]: readonly [Unit, Unit]) => (one.loose || two.loose) === true && one.factor !== two.factor;
const isTon = ([one, two]: readonly [Unit, Unit]) => one.kind === "mass" && one.loose !== two.loose;

function isSameAmount(a: number, b: number, [one, two]: readonly [Unit, Unit]): boolean {
    // One of them says "per second" somewhere else in the sentence, or not at all.
    const isSpeed = one.per !== undefined && two.per !== undefined;
    const size = ({ factor, per = 1 }: Unit) => factor / (isSpeed ? per : 1);
    const ratio = size(one) / size(two);
    // As a number of the other unit: 900 °F is 482.2 °C.
    const inTwo = a * ratio + ((one.shift ?? 0) - (two.shift ?? 0)) / size(two);
    const inOne = b / ratio + ((two.shift ?? 0) - (one.shift ?? 0)) / size(one);

    if (near(inTwo, b, EXACT)) {
        return true;
    }

    if (isTenfold(ratio) && one.shift === two.shift) {
        return false;
    }

    return isLoose([one, two]) ? near(inTwo, b, LOOSE) : isRounded(inTwo, b) || isRounded(inOne, a);
}

function compareValues(a: Quantity, b: Quantity, [one, two]: readonly [number, number]): "same" | "other" | "unsure" {
    // "10 hours" for "more than 10 hours", 180 for 180 below zero, or "the 5th planet" for "5 planets".
    const isSaidOtherwise = a.bound !== b.bound || a.isNegative !== b.isNegative || a.isPlace !== b.isPlace;

    if (!a.unit || !b.unit) {
        return !near(one, two, EXACT) ? "other" : a.unit || b.unit || isSaidOtherwise ? "unsure" : "same";
    }

    if (a.unit.kind !== b.unit.kind || !isSameAmount(one, two, [a.unit, b.unit])) {
        return "other";
    }

    const units = [a.unit, b.unit] as const;
    const isHalfSpeed = (a.unit.per === undefined) !== (b.unit.per === undefined);
    return isSaidOtherwise || isHalfSpeed || isLoose(units) || isTon(units) ? "unsure" : "same";
}

/**
 * Whether two amounts are the same one. "unsure": they can be the same, and only somebody who reads can say it: a unit is not
 * known here, one of them says "more than", or its digits can be read in two ways.
 */
export function compareQuantities(a: Quantity, b: Quantity): "same" | "other" | "unsure" {
    // Two scales of temperature have different zeros, so the sign has to be in the number before it is converted.
    if (a.unit && b.unit && (a.unit.shift ?? 0) !== (b.unit.shift ?? 0)) {
        const signed = (quantity: Quantity): Quantity => {
            const sign = quantity.isNegative ? -1 : 1;
            const others = quantity.others.map((other) => sign * other);
            return { ...quantity, value: sign * quantity.value, others, isNegative: false };
        };

        if (a.isNegative || b.isNegative) {
            return compareQuantities(signed(a), signed(b));
        }
    }

    const first = compareValues(a, b, [a.value, b.value]);
    const isOneWriting = a.digits !== null && a.digits === b.digits && a.value === b.value;
    const isClear = isOneWriting || (a.others.length === 0 && b.others.length === 0);

    if (isClear) {
        return first;
    }

    const all = [a.value, ...a.others].flatMap((one) =>
        [b.value, ...b.others].map((two) => compareValues(a, b, [one, two]))
    );
    return all.some((is) => is !== "other") ? "unsure" : "other";
}
