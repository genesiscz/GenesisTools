import type { NumberLanguage } from "./number-words";

/** The units of an amount, as symbols and as words in English, Czech and Slovak, each with its size in a base unit. */

export interface Unit {
    /** "mass", "length", "money:usd": two units of one kind can be converted. */
    kind: string;
    /** How many of the base unit it is: kilogram, metre, square metre, cubic metre, second, watt. */
    factor: number;
    /** Added after the factor: a degree Fahrenheit begins elsewhere. */
    shift?: number;
    /** Seconds of "per second", "za hodinu"; absent: it is no speed. */
    per?: number;
    /** A word for more than one unit, as "ton" in English. */
    loose?: true;
    /** As it is written. */
    text: string;
}

const MINUTE = 60;
const HOUR = 3600;
const DAY = 24 * HOUR;
const YEAR = 365.25 * DAY;
const ACRE = 4046.856;
/** The one of the US. The one of the UK has a fifth more, so "gallon" is a loose word. */
const GALLON = 3.785412e-3;
const NAUTICAL_MILE = 1852;
const LIGHT_YEAR = 9.4607e15;
const SUN_AWAY = 1.495979e11;

const PREFIX: Record<string, number> = {
    ...{ Y: 1e24, Z: 1e21, E: 1e18, P: 1e15, T: 1e12, G: 1e9, M: 1e6, k: 1e3, h: 1e2, da: 10 },
    ...{ d: 0.1, c: 0.01, m: 1e-3, µ: 1e-6, μ: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 },
};
/** Symbols keep their case: MW is a million watts and mW a thousandth of one. */
const SYMBOL: Record<string, readonly [string, number]> = {
    ...{
        g: ["mass", 1e-3],
        t: ["mass", 1000],
        m: ["length", 1],
        s: ["time", 1],
        l: ["volume", 1e-3],
        L: ["volume", 1e-3],
    },
    ...{ W: ["power", 1], Wh: ["energy", HOUR], J: ["energy", 1], cal: ["energy", 4.184], eV: ["energy", 1.602e-19] },
    ...{ V: ["voltage", 1], A: ["current", 1], Hz: ["frequency", 1], Pa: ["pressure", 1], bar: ["pressure", 1e5] },
    ...{
        N: ["force", 1],
        B: ["data", 8],
        b: ["data", 1],
        K: ["temperature", 1],
        mol: ["matter", 1],
        Ω: ["resistance", 1],
    },
};
/** Symbols that take no prefix. */
const ALONE: Record<string, Omit<Unit, "text">> = {
    "%": { kind: "share", factor: 0.01 },
    "°C": { kind: "temperature", factor: 1, shift: 273.15 },
    "°F": { kind: "temperature", factor: 5 / 9, shift: 459.67 * (5 / 9) },
    ...{ lb: { kind: "mass", factor: 0.45359237 }, lbs: { kind: "mass", factor: 0.45359237 } },
    ...{ oz: { kind: "mass", factor: 0.0283495 }, ft: { kind: "length", factor: 0.3048 } },
    ...{ min: { kind: "time", factor: MINUTE }, h: { kind: "time", factor: HOUR }, hr: { kind: "time", factor: HOUR } },
    ...{ mph: { kind: "length", factor: 1609.344, per: HOUR }, kph: { kind: "length", factor: 1000, per: HOUR } },
    ...{ "€": { kind: "money:eur", factor: 1 }, Kč: { kind: "money:czk", factor: 1 } },
    ...{
        ha: { kind: "area", factor: 10_000 },
        ac: { kind: "area", factor: ACRE },
        gal: { kind: "volume", factor: GALLON },
    },
    ...{ kn: { kind: "length", factor: NAUTICAL_MILE, per: HOUR }, nmi: { kind: "length", factor: NAUTICAL_MILE } },
    ...{
        ly: { kind: "length", factor: LIGHT_YEAR },
        AU: { kind: "length", factor: SUN_AWAY },
        hp: { kind: "power", factor: 745.7 },
    },
    ...{ atm: { kind: "pressure", factor: 101_325 }, psi: { kind: "pressure", factor: 6894.76 } },
};
/** The longest first, so that "min" is never read as "m". */
const oneOf = (words: Readonly<Record<string, unknown>>) =>
    Object.keys(words)
        .sort((a, b) => b.length - a.length)
        .join("|");
/** A symbol as it stands behind a number. Exported for those who fold a text and must not fold this. */
export const UNIT_SYMBOL = `(?:${oneOf(ALONE)}|(?:${oneOf(PREFIX)})?(?:${oneOf(SYMBOL)}))`;
const SYMBOL_AT = new RegExp(`^(${UNIT_SYMBOL})(?:\\^?([23])(?!\\d))?(?![\\p{L}\\d])`, "u");

const WORD_PREFIX: ReadonlyArray<readonly [RegExp, number]> = [
    [/^kilo/, 1e3],
    [/^mega/, 1e6],
    [/^giga/, 1e9],
    [/^tera/, 1e12],
    [/^mill?i(?=[a-z])/, 1e-3],
    [/^mi[ck]ro/, 1e-6],
    [/^nano/, 1e-9],
    [/^centi/, 0.01],
    [/^deci/, 0.1],
    [/^he[ck]to/, 100],
];
type Row = readonly [RegExp, Omit<Unit, "text">];
/** Words that take a prefix: "kilograms", "milimetrů". */
const BASES: readonly Row[] = [
    [/^gram(me)?s?$|^gram(y|ů|u|ech|em|ov|om|mi)$/u, { kind: "mass", factor: 1e-3 }],
    [/^met(re|er)s?$|^metr(y|ů|u|ech|em|ov|om|a)?$/u, { kind: "length", factor: 1 }],
    [/^lit(re|er)s?$|^litr(y|ů|u|ech|em|ov|om|a)?$/u, { kind: "volume", factor: 1e-3 }],
    [/^watt?(s|y|ů|u|ov)?$/u, { kind: "power", factor: 1 }],
    [/^watt?(-?hours?|hodin\p{L}*)$/u, { kind: "energy", factor: HOUR }],
    [/^joul(e|es|y|ů|ov)$/u, { kind: "energy", factor: 1 }],
    [/^[ck]alori(e|es|í|í)$/u, { kind: "energy", factor: 4.184 }],
    [/^volt(s|y|ů|u|ov)?$/u, { kind: "voltage", factor: 1 }],
    [/^amp(s|eres?|[eé]r(y|ů|u|ov)?)?$/u, { kind: "current", factor: 1 }],
    [/^hertz(ů|e|ov)?$/u, { kind: "frequency", factor: 1 }],
    [/^pas[ck]al(s|y|ů|u|ov)?$/u, { kind: "pressure", factor: 1 }],
    [/^newton(s|y|ů|u|ov)?$/u, { kind: "force", factor: 1 }],
    [/^bytes?$|^baj?t(y|ů|u|ov)?$/u, { kind: "data", factor: 8 }],
    [/^bit(s|y|ů|u|ov)?$/u, { kind: "data", factor: 1 }],
    [/^seconds?$|^sekund(a|y|u|ách|ami|ám)?$|^sekúnd$|^vteřin(a|y|u|ách)?$/u, { kind: "time", factor: 1 }],
];
const WORD_UNITS: Record<NumberLanguage, readonly Row[]> = {
    en: [
        [/^tonnes?$/, { kind: "mass", factor: 1000 }],
        [/^tons?$/, { kind: "mass", factor: 1000, loose: true }],
        [/^pounds?$/, { kind: "mass", factor: 0.45359237 }],
        [/^ounces?$/, { kind: "mass", factor: 0.0283495 }],
        [/^miles?$/, { kind: "length", factor: 1609.344 }],
        [/^(foot|feet)$/, { kind: "length", factor: 0.3048 }],
        [/^inch(es)?$/, { kind: "length", factor: 0.0254 }],
        [/^yards?$/, { kind: "length", factor: 0.9144 }],
        [/^minutes?$/, { kind: "time", factor: MINUTE }],
        [/^hours?$/, { kind: "time", factor: HOUR }],
        [/^days?$/, { kind: "time", factor: DAY }],
        [/^weeks?$/, { kind: "time", factor: 7 * DAY }],
        [/^months?$/, { kind: "time", factor: YEAR / 12 }],
        [/^years?$/, { kind: "time", factor: YEAR }],
        [/^centur(y|ies)$/, { kind: "time", factor: 100 * YEAR }],
        [/^percent$/, { kind: "share", factor: 0.01 }],
        [/^kelvins?$/, { kind: "temperature", factor: 1 }],
        [/^dollars?$|^usd$/, { kind: "money:usd", factor: 1 }],
        [/^euros?$|^eur$/, { kind: "money:eur", factor: 1 }],
        [/^hectares?$/, { kind: "area", factor: 10_000 }],
        [/^acres?$/, { kind: "area", factor: ACRE }],
        [/^gallons?$/, { kind: "volume", factor: GALLON, loose: true }],
        [/^pints?$/, { kind: "volume", factor: GALLON / 8, loose: true }],
        [/^barrels?$/, { kind: "volume", factor: 0.158987 }],
        [/^knots?$/, { kind: "length", factor: NAUTICAL_MILE, per: HOUR }],
        [/^fathoms?$/, { kind: "length", factor: 1.8288 }],
        [/^horsepower$/, { kind: "power", factor: 745.7 }],
        [/^carats?$/, { kind: "mass", factor: 2e-4 }],
    ],
    cs: [
        [/^tun(a|y|u|ám|ách|ami)?$/u, { kind: "mass", factor: 1000 }],
        [/^lib(ra|ry|ru|er|rách)$/u, { kind: "mass", factor: 0.45359237 }],
        [/^mil$|^míl(e|i|í|ích)$/u, { kind: "length", factor: 1609.344 }],
        [/^stop(a|y|u|ách)?$/u, { kind: "length", factor: 0.3048 }],
        [/^pal(ec|ce|ců)$/u, { kind: "length", factor: 0.0254 }],
        [/^minut(a|y|u|ách)?$/u, { kind: "time", factor: MINUTE }],
        [/^hodin(a|y|u|ách|ami|ám)?$/u, { kind: "time", factor: HOUR }],
        [/^(den|dny|dní|dnů|dnech|dne)$/u, { kind: "time", factor: DAY }],
        [/^tý(den|dny|dnů|dnech|dne)$/u, { kind: "time", factor: 7 * DAY }],
        [/^měsíc(e|ů|ích)?$/u, { kind: "time", factor: YEAR / 12 }],
        [/^rok(y|u|ů)?$|^let(ech)?$/u, { kind: "time", factor: YEAR }],
        [/^století(ch)?$/u, { kind: "time", factor: 100 * YEAR }],
        [/^procent(o|a|u|ech)?$/u, { kind: "share", factor: 0.01 }],
        [/^kelvin(y|ů)?$/u, { kind: "temperature", factor: 1 }],
        [/^stup(eň|ně|ňů|ních|něm)$/u, { kind: "temperature", factor: 1, shift: 273.15 }],
        [/^dolar(y|ů|u)?$/u, { kind: "money:usd", factor: 1 }],
        [/^eur(o|a)?$/u, { kind: "money:eur", factor: 1 }],
        [/^korun(a|y|u)?$/u, { kind: "money:czk", factor: 1 }],
        [/^hektar(y|ů|u|ech|em)?$/u, { kind: "area", factor: 10_000 }],
        [/^akr(y|ů|u|ech|em)?$/u, { kind: "area", factor: ACRE }],
        [/^galon(y|ů|u|ech|em)?$/u, { kind: "volume", factor: GALLON, loose: true }],
        [/^barel(y|ů|u|ech|em)?$/u, { kind: "volume", factor: 0.158987 }],
        [/^uz(el|ly|lů|lu|lech|lem)$/u, { kind: "length", factor: NAUTICAL_MILE, per: HOUR }],
        [/^karát(y|ů|u)?$/u, { kind: "mass", factor: 2e-4 }],
    ],
    sk: [
        [/^ton(a|y|u|ám|ách)?$/u, { kind: "mass", factor: 1000 }],
        [/^lib(ra|ry|ru|ier|rách)$/u, { kind: "mass", factor: 0.45359237 }],
        [/^míľ(a|e|u|ach)?$/u, { kind: "length", factor: 1609.344 }],
        [/^st(opa|opy|ôp|opu)$/u, { kind: "length", factor: 0.3048 }],
        [/^minút(a|y|u|ach)?$/u, { kind: "time", factor: MINUTE }],
        [/^hod(ina|iny|inu|ín|inách)$/u, { kind: "time", factor: HOUR }],
        [/^(deň|dni|dní|dňoch|dňa)$/u, { kind: "time", factor: DAY }],
        [/^týž(deň|dne|dňov|dňoch)$/u, { kind: "time", factor: 7 * DAY }],
        [/^mesiac(e|ov|och)?$/u, { kind: "time", factor: YEAR / 12 }],
        [/^rok(y|u|ov|och)?$/u, { kind: "time", factor: YEAR }],
        [/^percent(o|á|a|ách)?$/u, { kind: "share", factor: 0.01 }],
        [/^stup(eň|ne|ňov|ňoch)$/u, { kind: "temperature", factor: 1, shift: 273.15 }],
        [/^dolár(e|ov|och)?$/u, { kind: "money:usd", factor: 1 }],
        [/^eur(o|á|a)?$/u, { kind: "money:eur", factor: 1 }],
        [/^kor(una|uny|unu|ún)$/u, { kind: "money:czk", factor: 1 }],
        [/^hektár(e|ov|och|a|u)?$/u, { kind: "area", factor: 10_000 }],
        [/^ak(er|re|rov|roch|ra)$/u, { kind: "area", factor: ACRE }],
        [/^gal(ón|óny|ónov|ónoch)$/u, { kind: "volume", factor: GALLON, loose: true }],
        [/^bar(el|ely|elov|eloch)$/u, { kind: "volume", factor: 0.158987 }],
        [/^uz(ol|ly|lov|loch)$/u, { kind: "length", factor: NAUTICAL_MILE, per: HOUR }],
    ],
};
/** Units of two words, in every language. */
const PHRASES: readonly Row[] = [
    [/^light[ -]years?(?!\p{L})/iu, { kind: "length", factor: LIGHT_YEAR }],
    [/^světeln(ý|ého|ému|é|ých) (rok(u|y|ů)?|let(ech)?)(?!\p{L})/iu, { kind: "length", factor: LIGHT_YEAR }],
    [/^sveteln(ý|ého|é|ých) rok(u|y|ov|och)?(?!\p{L})/iu, { kind: "length", factor: LIGHT_YEAR }],
    [/^nautical miles?(?!\p{L})/iu, { kind: "length", factor: NAUTICAL_MILE }],
    [/^námo[řr]n\p{L}* m(íle|il|íli|ílích|íľa|íľ|íľach)(?!\p{L})/iu, { kind: "length", factor: NAUTICAL_MILE }],
    [/^astronomical units?(?!\p{L})/iu, { kind: "length", factor: SUN_AWAY }],
    [/^astronomick\p{L}+ jednot\p{L}+/iu, { kind: "length", factor: SUN_AWAY }],
];
const SQUARE = /^(square|čtvereční\p{L}*|čtverečn\p{L}*|štvorcov\p{L}*)$/u;
const CUBIC = /^(cubic|krychlov\p{L}*|kubick\p{L}*)$/u;
export const MONEY: Record<string, string> = { $: "money:usd", "€": "money:eur", "£": "money:gbp" };
const PER: ReadonlyArray<readonly [RegExp, number]> = [
    [/^(s|sec|seconds?|sekund[ua]|vteřinu)$/u, 1],
    [/^(min|minutes?|minutu|minútu)$/u, MINUTE],
    [/^(h|hr|hours?|hodinu)$/u, HOUR],
    [/^(d|days?|den|deň)$/u, DAY],
    [/^(y|yr|years?|rok)$/u, YEAR],
];
const PER_AT = /^(?:\/| per | an? | in (?:an?|one) | each | every | za (?:jednu )?)(\p{L}+)(?!\p{L})/u;

function baseOf(word: string): Omit<Unit, "text"> | null {
    const plain = BASES.find(([form]) => form.test(word))?.[1];

    if (plain) {
        return plain;
    }

    for (const [form, factor] of WORD_PREFIX) {
        const rest = word.replace(form, "");
        const base = rest === word ? undefined : BASES.find(([known]) => known.test(rest))?.[1];

        if (base) {
            return { ...base, factor: base.factor * factor };
        }
    }

    return null;
}

const powered = ({ kind, factor }: Omit<Unit, "text">, power: number): Omit<Unit, "text"> | null =>
    kind !== "length" ? null : { kind: power === 2 ? "area" : "volume", factor: factor ** power };

/** The unit at the start of a text, with how many characters it takes. A blank or a hyphen may stand before it. */
export function unitAt(text: string, language: NumberLanguage): { unit: Unit; length: number } | null {
    const lead = /^[ -]?/.exec(text)?.[0].length ?? 0;
    const rest = text.slice(lead);
    const found = phraseAt(rest) ?? symbolAt(rest) ?? wordUnitAt(rest, language);

    if (!found) {
        return null;
    }

    const per = found.unit.per === undefined ? PER_AT.exec(rest.slice(found.length)) : null;
    const seconds = per ? PER.find(([form]) => form.test((per[1] ?? "").toLowerCase()))?.[1] : undefined;
    const length = found.length + (seconds === undefined ? 0 : (per?.[0].length ?? 0));
    return {
        unit: { ...found.unit, ...(seconds === undefined ? {} : { per: seconds }), text: rest.slice(0, length) },
        length: lead + length,
    };
}

function phraseAt(rest: string): { unit: Omit<Unit, "text">; length: number } | null {
    for (const [form, unit] of PHRASES) {
        const found = form.exec(rest);

        if (found) {
            return { unit, length: found[0].length };
        }
    }

    return null;
}

function symbolAt(rest: string): { unit: Omit<Unit, "text">; length: number } | null {
    const symbol = SYMBOL_AT.exec(rest);
    const name = symbol?.[1];

    if (!symbol || !name) {
        return null;
    }

    const length = symbol[0].length;

    if (Object.hasOwn(ALONE, name)) {
        return { unit: ALONE[name] as Omit<Unit, "text">, length };
    }

    const own = Object.keys(SYMBOL)
        .filter((item) => name === item || (name.endsWith(item) && Object.hasOwn(PREFIX, name.slice(0, -item.length))))
        .sort((a, b) => b.length - a.length)
        // "m" is a metre and no thousandth of nothing; "min" and "mol" are found before.
        .find((item) => item.length <= name.length);
    const [kind, base] = SYMBOL[own ?? ""] ?? [];

    if (!own || !kind || base === undefined) {
        return null;
    }

    const plain = { kind, factor: base * (own === name ? 1 : (PREFIX[name.slice(0, -own.length)] ?? 1)) };
    const unit = symbol[2] ? powered(plain, Number(symbol[2])) : plain;
    return unit && { unit, length };
}

function wordUnitAt(rest: string, language: NumberLanguage): { unit: Omit<Unit, "text">; length: number } | null {
    const words = [...rest.matchAll(/[\p{L}]+/gu)].slice(0, 3);
    const [first, second] = words.map(([word]) => word.toLowerCase());
    const isNext = words[1] !== undefined && /^ $/.test(rest.slice(words[0]?.[0].length ?? 0, words[1].index));
    const endOf = (index: number) => (words[index]?.index ?? 0) + (words[index]?.[0].length ?? 0);

    if (!first || words[0]?.index !== 0) {
        return null;
    }

    if (first === "metric" && isNext && /^tons?$/.test(second ?? "")) {
        return { unit: { kind: "mass", factor: 1000 }, length: endOf(1) };
    }

    if (first === "per" && isNext && second === "cent") {
        return { unit: { kind: "share", factor: 0.01 }, length: endOf(1) };
    }

    const power = SQUARE.test(first) ? 2 : CUBIC.test(first) ? 3 : null;

    if (power !== null) {
        const base = isNext ? lengthOf(second ?? "", language) : null;
        const unit = base && powered(base, power);
        return unit && { unit, length: endOf(1) };
    }

    const own = WORD_UNITS[language].find(([form]) => form.test(first))?.[1] ?? baseOf(first);
    const isDegree = /^(degrees?|stup)/u.test(first);

    if (isDegree && isNext && /^(celsi|c$)/.test(second ?? "")) {
        return { unit: ALONE["°C"] as Omit<Unit, "text">, length: endOf(1) };
    }

    if (isDegree && isNext && /^(fahrenheit|f$)/.test(second ?? "")) {
        return { unit: ALONE["°F"] as Omit<Unit, "text">, length: endOf(1) };
    }

    if (!own) {
        return null;
    }

    const after = isNext ? (SQUARE.test(second ?? "") ? 2 : CUBIC.test(second ?? "") ? 3 : null) : null;
    const unit = after === null ? own : powered(own, after);
    return unit && { unit, length: endOf(after === null ? 0 : 1) };
}

const lengthOf = (word: string, language: NumberLanguage) =>
    WORD_UNITS[language].find(([form]) => form.test(word))?.[1] ?? baseOf(word);
