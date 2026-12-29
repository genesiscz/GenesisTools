/** Numbers that are written as words, in English, Czech and Slovak: "nine hundred", "devět set", "deväťsto". */

export type NumberLanguage = "en" | "cs" | "sk";

const EN_SMALL: Record<string, number> = {
    ...{ zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 },
    ...{ eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17 },
    ...{ eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70 },
    ...{ eighty: 80, ninety: 90, dozen: 12 },
};
/** The forms of a word that counts, as they stand in a sentence: "pět" and "pěti". */
const CS_FORMS: Array<readonly [number, string]> = [
    [0, "nula nuly nule nulu"],
    [1, "jeden jedna jedno jednoho jedné jednu jedním jednom jednomu"],
    [2, "dva dvě dvou dvěma"],
    [3, "tři tří třem třemi třech"],
    [4, "čtyři čtyř čtyřem čtyřmi čtyřech"],
    [5, "pět pěti"],
    [6, "šest šesti"],
    [7, "sedm sedmi"],
    [8, "osm osmi"],
    [9, "devět devíti"],
    [10, "deset deseti desíti"],
    [11, "jedenáct jedenácti"],
    [12, "dvanáct dvanácti"],
    [13, "třináct třinácti"],
    [14, "čtrnáct čtrnácti"],
    [15, "patnáct patnácti"],
    [16, "šestnáct šestnácti"],
    [17, "sedmnáct sedmnácti"],
    [18, "osmnáct osmnácti"],
    [19, "devatenáct devatenácti"],
    [20, "dvacet dvaceti"],
    [30, "třicet třiceti"],
    [40, "čtyřicet čtyřiceti"],
    [50, "padesát padesáti"],
    [60, "šedesát šedesáti"],
    [70, "sedmdesát sedmdesáti"],
    [80, "osmdesát osmdesáti"],
    [90, "devadesát devadesáti"],
];
const SK_FORMS: Array<readonly [number, string]> = [
    [0, "nula nuly nule nulu"],
    [1, "jeden jedna jedno jedného jednej jednu jedným jednom jednému"],
    [2, "dva dve dvaja dvoch dvom dvoma"],
    [3, "tri traja troch trom troma tromi"],
    [4, "štyri štyria štyroch štyrom štyrmi"],
    [5, "päť piati piatich piatim piatimi"],
    [6, "šesť šiesti šiestich šiestim šiestimi"],
    [7, "sedem siedmi siedmich siedmim siedmimi"],
    [8, "osem ôsmi ôsmich ôsmim ôsmimi"],
    [9, "deväť deviati deviatich deviatim deviatimi"],
    [10, "desať desiati desiatich desiatim desiatimi"],
    [11, "jedenásť jedenástich"],
    [12, "dvanásť dvanástich"],
    [13, "trinásť trinástich"],
    [14, "štrnásť štrnástich"],
    [15, "pätnásť pätnástich"],
    [16, "šestnásť šestnástich"],
    [17, "sedemnásť sedemnástich"],
    [18, "osemnásť osemnástich"],
    [19, "devätnásť devätnástich"],
    [20, "dvadsať dvadsiatich"],
    [30, "tridsať tridsiatich"],
    [40, "štyridsať štyridsiatich"],
    [50, "päťdesiat päťdesiatich"],
    [60, "šesťdesiat šesťdesiatich"],
    [70, "sedemdesiat sedemdesiatich"],
    [80, "osemdesiat osemdesiatich"],
    [90, "deväťdesiat deväťdesiatich"],
];
const tableOf = (forms: ReadonlyArray<readonly [number, string]>): Record<string, number> =>
    Object.fromEntries(forms.flatMap(([value, words]) => words.split(" ").map((word) => [word, value])));

interface Words {
    small: Record<string, number>;
    hundred: RegExp;
    /** The largest first. In Czech and Slovak "bilion" is a million millions. */
    large: Array<readonly [number, RegExp]>;
    half: RegExp;
    /** Between the whole and the parts of it: "one point three", "jedna celá tři". */
    point: RegExp;
    /** Joins the parts of one number: "one hundred and five". */
    and: RegExp;
    /** Multiplies: "twice", "dvakrát". */
    times: Record<string, number>;
}

const CZECH_LARGE: Words["large"] = [
    [1e18, /^tri[lł]i[oóu]n/u],
    [1e12, /^bili[oó]n/u],
    [1e9, /^mil?iard/u],
    [1e6, /^mili[oó]n/u],
    [1e3, /^tis[ií]c/u],
];
const WORDS: Record<NumberLanguage, Words> = {
    en: {
        small: EN_SMALL,
        hundred: /^hundreds?$/,
        large: [
            [1e12, /^trillions?$/],
            [1e9, /^billions?$/],
            [1e6, /^millions?$/],
            [1e3, /^thousands?$/],
        ],
        half: /^half$/,
        point: /^point$/,
        and: /^and$/,
        times: { twice: 2, double: 2, triple: 3 },
    },
    cs: {
        small: tableOf(CS_FORMS),
        hundred: /^(sto|sta|stě|set|stech|stům)$/u,
        large: CZECH_LARGE,
        half: /^půl$/u,
        point: /^cel(á|é|ou|ých|ým|ými)$/u,
        and: /^a$/,
        times: { dvojnásobek: 2, trojnásobek: 3 },
    },
    sk: {
        small: tableOf(SK_FORMS),
        hundred: /^(sto|stá|stách|stám)$/u,
        large: CZECH_LARGE,
        half: /^pol$/,
        point: /^cel(á|é|ú|ých|ej)$/u,
        and: /^a$/,
        times: { dvojnásobok: 2, trojnásobok: 3 },
    },
};
/** After the parts of a whole: "tři desetiny" is 0.3. */
const SHARES: ReadonlyArray<readonly [number, RegExp]> = [
    [10, /^(desetin|desatin)/u],
    [100, /^(setin|stotin)/u],
    [1000, /^(tisícin)/u],
];

/** "pětadvacet" is 25, "dvakrát" is 2, and Slovak writes "päťsto" and "dvadsaťpäť" as one word. */
function compound(word: string, language: NumberLanguage): number | null {
    if (language === "en") {
        return null;
    }

    const { small, hundred, large } = WORDS[language];
    const times = /^(.+)krát$/u.exec(word)?.[1];

    if (times) {
        return hundred.test(times) ? 100 : (small[times] ?? compound(times, language));
    }

    const inverted = language === "cs" ? /^(jedn|dva|tři|čtyři|pět|šest|sedm|osm|devět)a(.+)$/u.exec(word) : null;
    const [ones, tens] = [
        small[inverted?.[1] === "jedn" ? "jedna" : (inverted?.[1] ?? "")],
        small[inverted?.[2] ?? ""],
    ];

    if (ones !== undefined && tens !== undefined && tens >= 20 && tens % 10 === 0) {
        return tens + ones;
    }

    if (language !== "sk") {
        return null;
    }

    for (let cut = word.length - 2; cut >= 2; cut--) {
        const [head, tail] = [small[word.slice(0, cut)], word.slice(cut)];

        if (head === undefined) {
            continue;
        }

        const rest = small[tail] ?? compound(tail, language);

        if (tail.startsWith("sto") && head < 10) {
            const after = tail.slice(3);
            const more = after === "" ? 0 : (small[after] ?? compound(after, language));
            return more === null ? null : head * 100 + more;
        }

        const [size] = large.find(([, form]) => form.test(tail)) ?? [];

        if (size !== undefined) {
            return head * size;
        }

        if (rest !== null && rest !== undefined && rest < 10 && head >= 20 && head % 10 === 0) {
            return head + rest;
        }
    }

    return null;
}

/** The number that one word names: "five", "pětadvacet". Null: it names none. */
export function smallNumber(word: string, language: NumberLanguage): number | null {
    const { small } = WORDS[language];
    return Object.hasOwn(small, word) ? (small[word] as number) : word ? compound(word, language) : null;
}

export interface NumberRun {
    value: number;
    /** What stands before "million", as it is written: 1.1. The value itself without such a word. */
    mantissa: number;
    /** How many tokens it takes. */
    length: number;
}

/**
 * The number that begins at `at`: words, digits before a word for a large number ("1.1 million"), or both. Null: there is
 * none, or it is a lone "one" or "zero", which counts nothing in most sentences ("one droplet falls", "below zero").
 */
export function readNumber(
    tokens: ReadonlyArray<{ word: string; digits: number | null }>,
    at: number,
    language: NumberLanguage
): NumberRun | null {
    const { hundred, large, half, point, and, times } = WORDS[language];
    const wordAt = (index: number) => (tokens[index]?.digits === null ? (tokens[index]?.word ?? "") : "");
    const smallAt = (index: number) => smallNumber(wordAt(index), language);
    const largeAt = (index: number) => large.find(([, form]) => form.test(wordAt(index)))?.[0];
    const [first, digits] = [wordAt(at), tokens[at]?.digits ?? null];

    if (Object.hasOwn(times, first)) {
        return { value: times[first] as number, mantissa: times[first] as number, length: 1 };
    }

    let [next, total, group, isSome, isLoneOne] = [at, 0, 0, false, false];
    let mantissa: number | null = null;
    let smallest = Number.POSITIVE_INFINITY;

    if (digits !== null) {
        [group, next, isSome] = [digits, at + 1, true];
    } else if (/^an?$/.test(first) && language === "en") {
        if (!hundred.test(wordAt(at + 1)) && largeAt(at + 1) === undefined && wordAt(at + 1) !== "dozen") {
            return null;
        }

        next = at + 1;
    } else if (half.test(first)) {
        const size = largeAt(at + 1) ?? (/^an?$/.test(wordAt(at + 1)) ? largeAt(at + 2) : undefined);
        const length = size === undefined ? 1 : largeAt(at + 1) === undefined ? 3 : 2;
        return { value: 0.5 * (size ?? 1), mantissa: 0.5, length };
    }

    while (next < tokens.length) {
        const [count, size, word] = [smallAt(next), largeAt(next), wordAt(next)];

        if (count !== null && size === undefined && !hundred.test(word)) {
            const fits =
                group === 0 ||
                (Number.isInteger(group) && group % 100 === 0 && count < 100) ||
                (group % 10 === 0 && group % 100 >= 20 && count > 0 && count < 10);

            if (!fits || (digits !== null && total === 0)) {
                break;
            }

            isLoneOne = !isSome && count <= 1;
            [group, isSome, next] = [group + count, true, next + 1];
        } else if (hundred.test(word) && digits === null && (group === 0 || (group < 100 && group % 100 !== 0))) {
            [group, isSome, isLoneOne, next] = [(group || 1) * 100, true, false, next + 1];
        } else if (size !== undefined && size < smallest) {
            mantissa ??= group || 1;
            [total, group, smallest, isSome, isLoneOne, next] = [
                total + (group || 1) * size,
                0,
                size,
                true,
                false,
                next + 1,
            ];
        } else if (isSome && point.test(word)) {
            const share = decimals(tokens, next + 1, { smallAt, wordAt });

            if (share === null) {
                break;
            }

            const [value, sizeAfter] = [total + group + share.value, largeAt(share.next)];
            const isLarge = sizeAfter !== undefined;
            return {
                value: isLarge ? value * sizeAfter : value,
                mantissa: value,
                length: share.next - at + (isLarge ? 1 : 0),
            };
        } else if (isSome && and.test(word)) {
            const after = /^an?$/.test(wordAt(next + 1)) ? next + 2 : next + 1;

            if (half.test(wordAt(after))) {
                const value = total + group + 0.5;
                const sizeAfter = largeAt(after + 1);
                const isLarge = sizeAfter !== undefined;

                // "two thousand five hundred and half a million" are two numbers.
                if (isLarge && total > 0) {
                    break;
                }

                return {
                    value: isLarge ? value * sizeAfter : value,
                    mantissa: value,
                    length: after - at + (isLarge ? 2 : 1),
                };
            }

            const joins = language === "en" && digits === null && smallAt(next + 1) !== null;

            if (!joins || !((group >= 100 && group % 100 === 0) || (group === 0 && total > 0))) {
                break;
            }

            next += 1;
        } else {
            break;
        }
    }

    if (!isSome || isLoneOne) {
        return null;
    }

    const value = total + group;
    return { value, mantissa: mantissa ?? value, length: next - at };
}

/** "three", "three five" or "tři desetiny" behind the point. */
function decimals(
    tokens: ReadonlyArray<{ word: string; digits: number | null }>,
    at: number,
    { smallAt, wordAt }: { smallAt(index: number): number | null; wordAt(index: number): string }
): { value: number; next: number } | null {
    const first = tokens[at]?.digits ?? smallAt(at);

    if (first === null || first === undefined) {
        return null;
    }

    let [text, next, count] = [String(first), at + 1, first];
    const second = smallAt(next);

    // "dvacet pět setin", and in English one digit after the other: "one point three five".
    if (second !== null && second < 10) {
        text = first >= 20 && first % 10 === 0 ? String(first + second) : `${text}${second}`;
        [count, next] = [Number(text), next + 1];
    }

    const [size] = SHARES.find(([, form]) => form.test(wordAt(next))) ?? [];
    return size === undefined ? { value: Number(`0.${text}`), next } : { value: count / size, next: next + 1 };
}
