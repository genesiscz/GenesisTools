import { type NumberLanguage, smallNumber } from "./number-words";

/** Words that name a place in a row ("twenty-first", "dvacátém prvním") or a share ("a hundredth", "setina"). */

interface Word {
    word: string;
    digits: number | null;
}
export interface WordNumber {
    value: number;
    /** How many tokens it takes. */
    length: number;
}

const EN_PLACES: Record<string, number> = {
    ...{ first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 },
    ...{ eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17 },
    ...{ eighteenth: 18, nineteenth: 19, twentieth: 20, thirtieth: 30, fortieth: 40, fiftieth: 50, sixtieth: 60 },
    ...{ seventieth: 70, eightieth: 80, ninetieth: 90 },
    // "the nineties"
    ...{ twenties: 20, thirties: 30, forties: 40, fifties: 50, sixties: 60, seventies: 70, eighties: 80, nineties: 90 },
};
type Stems = ReadonlyArray<readonly [number, string]>;
const CS_STEMS: Stems = [
    ...([
        [1, "prvn"],
        [2, "druh"],
        [3, "třet"],
        [4, "čtvrt"],
        [5, "pát"],
        [6, "šest"],
        [7, "sedm"],
        [8, "osm"],
    ] as const),
    ...([
        [9, "devát"],
        [10, "desát"],
        [11, "jedenáct"],
        [12, "dvanáct"],
        [13, "třináct"],
        [14, "čtrnáct"],
    ] as const),
    ...([
        [15, "patnáct"],
        [16, "šestnáct"],
        [17, "sedmnáct"],
        [18, "osmnáct"],
        [19, "devatenáct"],
    ] as const),
    ...([
        [20, "dvacát"],
        [30, "třicát"],
        [40, "čtyřicát"],
        [50, "padesát"],
        [60, "šedesát"],
    ] as const),
    ...([
        [70, "sedmdesát"],
        [80, "osmdesát"],
        [90, "devadesát"],
        [100, "st"],
    ] as const),
];
const SK_STEMS: Stems = [
    ...([
        [1, "prv"],
        [2, "druh"],
        [3, "tret"],
        [4, "štvrt"],
        [5, "piat"],
        [6, "šiest"],
        [7, "siedm"],
        [8, "ôsm"],
    ] as const),
    ...([
        [9, "deviat"],
        [10, "desiat"],
        [11, "jedenást"],
        [12, "dvanást"],
        [13, "trinást"],
        [14, "štrnást"],
    ] as const),
    ...([
        [15, "pätnást"],
        [16, "šestnást"],
        [17, "sedemnást"],
        [18, "osemnást"],
        [19, "devätnást"],
    ] as const),
    ...([
        [20, "dvadsiat"],
        [30, "tridsiat"],
        [40, "štyridsiat"],
        [50, "päťdesiat"],
        [60, "šesťdesiat"],
    ] as const),
    ...([
        [70, "sedemdesiat"],
        [80, "osemdesiat"],
        [90, "deväťdesiat"],
        [100, "st"],
    ] as const),
];
/** Only the endings of an adjective: "pěti" and "piatich" count things, and "páté" names a place. */
const CS_ENDING = "(?:ý|á|é|ého|ému|ém|ým|ou|ých|ými|í|ího|ímu|ím)";
const SK_ENDING = "(?:ý|y|á|a|é|e|ého|eho|ému|emu|om|ej|ou|ých|ych|ym|ým|ými|ymi)";
const formsOf = (stems: Stems, ending: string) =>
    stems.map(([value, stem]) => [value, new RegExp(`^${stem}${ending}$`, "u")] as const);
const PLACES = { cs: formsOf(CS_STEMS, CS_ENDING), sk: formsOf(SK_STEMS, SK_ENDING) };

function placeOf(word: string, language: NumberLanguage): number | null {
    if (language === "en") {
        return Object.hasOwn(EN_PLACES, word) ? (EN_PLACES[word] as number) : null;
    }

    return PLACES[language].find(([, form]) => form.test(word))?.[0] ?? null;
}

const wordAt = (tokens: readonly Word[], at: number) => (tokens[at]?.digits === null ? (tokens[at]?.word ?? "") : "");

/** The place in a row that begins at `at`: "twenty-first", "dvacátého osmého", "fifth". */
export function placeAt(tokens: readonly Word[], at: number, language: NumberLanguage): WordNumber | null {
    const [first, second] = [wordAt(tokens, at), wordAt(tokens, at + 1)];
    const [own, next] = [placeOf(first, language), placeOf(second, language)];
    const tens = language === "en" ? smallNumber(first, language) : own;

    if (tens !== null && tens >= 20 && tens < 100 && tens % 10 === 0 && next !== null && next < 10) {
        return { value: tens + next, length: 2 };
    }

    return own === null ? null : { value: own, length: 1 };
}

const EN_SHARES: ReadonlyArray<readonly [number, RegExp]> = [
    [1 / 3, /^thirds?$/],
    [1 / 4, /^quarters?$/],
    [1 / 5, /^fifths?$/],
    [0.1, /^tenths?$/],
    [0.01, /^hundredths?$/],
    [1e-3, /^thousandths?$/],
    [1e-6, /^millionths?$/],
    [1e-9, /^billionths?$/],
];
const SLAVIC_ENDING = "(?:a|y|u|ou|e|ě|i|í|ách|ach|iach)?";
const SLAVIC_SHARES = (
    [
        [1 / 2, "polovi[cn]"],
        [1 / 3, "t[řr]etin"],
        [1 / 4, "[čš]tvrtin"],
        [1 / 5, "p[ěä]tin"],
        [0.1, "des[ea]tin"],
        [0.01, "(?:se|sto)tin"],
        [1e-3, "tisícin"],
        [1e-6, "mili[oó]ntin"],
        [1e-9, "miliar?dtin"],
    ] as const
).map(([value, stem]) => [value, new RegExp(`^${stem}${SLAVIC_ENDING}$`, "u")] as const);

/** A share in words: "a hundredth of", "two thirds", "setina", "tři čtvrtiny". */
export function shareAt(tokens: readonly Word[], at: number, language: NumberLanguage): WordNumber | null {
    const shares = language === "en" ? EN_SHARES : SLAVIC_SHARES;
    const shareOf = (index: number) => shares.find(([, form]) => form.test(wordAt(tokens, index)))?.[0];
    const [own, next] = [shareOf(at), shareOf(at + 1)];

    if (language !== "en" && own !== undefined) {
        return { value: own, length: 1 };
    }

    if (next === undefined) {
        return null;
    }

    const first = wordAt(tokens, at);
    const count = tokens[at]?.digits ?? smallNumber(first, language);
    // "a third try" is a place in a row, and "a third of them" is a share.
    const isOne = /^(an?|one)$/.test(first) && wordAt(tokens, at + 2) === "of";
    const isMany = count !== null && count > 1 && (language !== "en" || wordAt(tokens, at + 1).endsWith("s"));
    return isOne ? { value: next, length: 2 } : isMany ? { value: count * next, length: 2 } : null;
}
