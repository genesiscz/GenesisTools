// Czech: what the transcript checks need to know about the language. One file per language code.

import type { Download } from "./downloads";
import type { LanguageRules } from "./types";

/** Czech endings stripped before a fuzzy comparison, longest first: "jenezetkou" and "jenezetka" share "jenezet". */
export const CZECH_ENDINGS = [
    "kama",
    "kami",
    "kách",
    "ečko",
    "čkem",
    "čko",
    "čka",
    "kou",
    "ama",
    "ami",
    "ách",
    "ům",
    "em",
    "ou",
    "ka",
    "ky",
    "ku",
    "ce",
    "u",
    "y",
    "a",
    "e",
    "i",
    "o",
];
/** A stem shorter than this compares too loosely to mean anything. */
export const MIN_STEM = 4;

/** The endings without diacritics, made once: `stemOf` runs for every word of a transcript. */
const PLAIN_ENDINGS = CZECH_ENDINGS.map((end) => end.normalize("NFD").replace(/\p{M}/gu, ""));

/** Lower case, no diacritics, no Czech ending. */
export function stemOf(word: string): string {
    const plain = word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const ending = PLAIN_ENDINGS.find((end) => plain.endsWith(end) && plain.length - end.length >= MIN_STEM - 1);
    return ending ? plain.slice(0, -ending.length) : plain;
}

/**
 * Spoken Czech endings and the written endings they stand for ("jakej" for "jaký", "navrhnem" for "navrhneme", "neřešej"
 * for "neřeší", "složitějc" for "složitěji", "sekcema" for "sekcemi", "klientoj" for "klientovi").
 */
const SPOKEN_ENDINGS: Array<[RegExp, string[]]> = [
    [/ejch$/u, ["ých"]],
    [/ejma$/u, ["ými"]],
    [/ejm$/u, ["ým"]],
    [/ýho$/u, ["ého"]],
    [/ýmu$/u, ["ému"]],
    [/ej$/u, ["ý", "é", "í"]],
    [/ějc$/u, ["ěji"]],
    [/ejc$/u, ["eji"]],
    [/oj$/u, ["ovi"]],
    [/ý$/u, ["é"]],
    [/ěj$/u, ["í"]],
    [/aj$/u, ["ají"]],
    [/em$/u, ["eme"]],
    [/ama$/u, ["ami", "y"]],
    [/ema$/u, ["emi", "i"]],
];

const SPOKEN_WORDS = new Map([
    ["bysme", "bychom"],
    ["abysme", "abychom"],
    ["kdybysme", "kdybychom"],
    ["sme", "jsme"],
    ["dyť", "vždyť"],
    ["dycky", "vždycky"],
    ["dyž", "když"],
    ["jesi", "jestli"],
]);

function writtenForms(word: string): string[] {
    const lower = word.toLowerCase();
    const forms = new Set<string>();
    const known = SPOKEN_WORDS.get(lower);

    if (known) {
        forms.add(known);
    }

    for (const [ending, written] of SPOKEN_ENDINGS) {
        if (ending.test(lower)) {
            for (const form of written) {
                forms.add(word.slice(0, lower.search(ending)) + form);
                forms.add(lower.replace(ending, form));
            }
        }
    }

    // A spoken "v" before an initial "o" ("vočůrat", "von"), also after the negation ("nevohejbal").
    const plain = lower.replace(/^(ne)?v(?=o\p{L}{3,})/u, "$1");
    forms.add(plain);

    // A spoken "ej" for "ý" inside the word ("zamejšlel", "bejt"), one place at a time.
    for (const match of plain.matchAll(/ej(?=\p{L})/gu)) {
        forms.add(`${plain.slice(0, match.index)}ý${plain.slice(match.index + 2)}`);
    }

    forms.delete(lower);

    return [...forms];
}

/**
 * Czech prefixes on a borrowed verb ("namockovat", "zamergovat", "vysdílet", "předkliknutý"): the Czech verbal
 * prefixes, the international ones Czech puts on any word ("subagent", "superrychlý"), and the international combining
 * forms Czech writes joined ("videonávody", "fotoaparát", "ekoznačka"). Left out, because a misheard word too often
 * keeps a real one once they are gone: "ne" ("nepeníze"), "vz" ("vznešlo" on "nešlo"), "ob" ("zaobívat" on "ívat"),
 * and the single letters "o" and "v".
 */
const LOAN_PREFIXES = [
    "před",
    "pře",
    "při",
    "pre",
    "roz",
    "pod",
    "nad",
    "vy",
    "na",
    "za",
    "pro",
    "od",
    "po",
    "do",
    "re",
    "u",
    "z",
    "s",
    "pseudo",
    "kontra",
    "super",
    "hyper",
    "ultra",
    "multi",
    "mikro",
    "makro",
    "inter",
    "anti",
    "mega",
    "meta",
    "post",
    "sub",
    "elektro",
    "psycho",
    "fyzio",
    "video",
    "audio",
    "radio",
    "termo",
    "hydro",
    "neuro",
    "foto",
    "auto",
    "mezi",
    "tele",
    "info",
    "bio",
    "eko",
    "geo",
];
/**
 * The Czech prefix "o" on a borrowed verb ("otestovat", "obrandovaný"): only where a loan ending leaves an English stem,
 * never for the dictionary roots (see LOAN_PREFIXES).
 */
const LOAN_ONLY_PREFIXES = ["o"];
/** Czech endings on a borrowed word ("backendový", "endpointu", "mockovanej", "stagovat", "hejtili"), longest first. */
const LOAN_ENDINGS = [
    "ovanejch",
    "ování",
    "nutýho",
    "nutej",
    "nutý",
    "nutá",
    "nuté",
    "kového",
    "kovému",
    "kových",
    "kovými",
    "kovým",
    "kovou",
    "ková",
    "kové",
    "kový",
    "ovaných",
    "ovanou",
    "ovanej",
    "ovaný",
    "ovaná",
    "ované",
    "ovací",
    "ovala",
    "ovali",
    "ovat",
    "oval",
    "ového",
    "ovému",
    "ových",
    "ovými",
    "ovským",
    "ovský",
    "ovská",
    "ovské",
    "ovým",
    "ovou",
    "ovej",
    "ová",
    "ové",
    "ový",
    "ově",
    "ujeme",
    "ujete",
    "ujou",
    "uješ",
    "uje",
    "uju",
    "uji",
    "neme",
    "nete",
    "nout",
    "neš",
    "nem",
    "nul",
    "nu",
    "ne",
    "ni",
    "ťáci",
    "ťák",
    "áci",
    "ák",
    "čkách",
    "čkama",
    "čkem",
    "ečko",
    "ečka",
    "čka",
    "čko",
    "čku",
    "ček",
    "kách",
    "kama",
    "kem",
    "ách",
    "ech",
    "ama",
    "ami",
    "ích",
    "ům",
    "em",
    "ou",
    "ím",
    "íš",
    "ko",
    "ka",
    "ku",
    "ky",
    "ů",
    "í",
    "ě",
    "u",
    "y",
    "a",
    "e",
    "i",
    "o",
];
const LOAN_MIN_STEM = 3;
/** The case endings of a borrowed name in "-a" ("Figmu" and "Figmě" are "Figma"). */
const FEMININE_ENDINGS = ["u", "y", "ě", "ou", "ách", "ama", "ami"];
/**
 * The endings of a borrowed verb made with "-it" ("buildit", "hejtili", "zaflexit"). Czech has many "-it" verbs of its
 * own, so the English stem must be longer and never an acronym ("menil" is a misspelled "měnil", not "men").
 */
const LOAN_VERB_ENDINGS = ["ili", "ila", "ilo", "il", "it"];
const LOAN_VERB_MIN_STEM = 4;
/**
 * The other forms of a borrowed verb in "-ovat" and "-nout" ("revertovalo", "assignujte", "merge" in "zamergeováno",
 * "freeznulo", "pushnuto"). Only a verb takes the Czech negation before an English stem ("nepushujte"), so these are the
 * only endings that {@link loanStems} reads after "ne": a negated adjective is as often a misheard word.
 */
const LOAN_VERB_FORMS = [
    ...[
        "t",
        "l",
        "la",
        "lo",
        "li",
        "ly",
        "ní",
        "ním",
        "no",
        "na",
        "ny",
        "ný",
        "ná",
        "né",
        "nej",
        "nýho",
        "ných",
    ].flatMap((end) => (end.startsWith("n") ? [`ová${end}`, `ova${end}`] : [`ova${end}`])),
    ...["", "te", "me", "u", "i", "eš", "e", "eme", "em", "ete", "ou", "í"].map((end) => `uj${end}`),
    ...["lo", "li", "la"],
    ...["out", "ul", "ula", "ulo", "uli", "uly", "uto", "utý", "utá", "uté", "utej", "utou", "utých", "utelný"].map(
        (end) => `n${end}`
    ),
    ...["u", "eš", "e", "eme", "em", "ete", "ou", "i", "ěte"].map((end) => `n${end}`),
].sort((a, b) => b.length - a.length);
/** The Czech negation, alone and with the verb prefix that follows it ("nepushujte", "nezamergoval"). */
const NEGATED_PREFIXES = ["", "na", "za", "pře", "od", "vy", "do", "po", "pro", "u", "z", "s"].map((one) => `ne${one}`);

/**
 * The endings that make a new noun or a spoken adjective on an English stem ("endpointík", "webař", "widgetovejma"). Only
 * an English stem vouches for them: on a Czech one the word is as often a misheard one ("zubář", "čusík").
 */
const LOAN_DERIVATIONS = [
    "ovejch",
    "ovejm",
    "ovejma",
    "ovýho",
    "ovi",
    "íčko",
    "íčka",
    "íčku",
    "íkem",
    "íky",
    "íku",
    "ík",
    "áře",
    "ářem",
    "ářů",
    "ář",
    "aře",
    "ařem",
    "aři",
    "ař",
];

/** "UI" in "UIčko", "ID" in "IDčkem": a stem in capitals stays short. */
function isAcronym(stem: string): boolean {
    return /^\p{Lu}{2,}$/u.test(stem);
}

const ALL_PREFIXES = ["", ...LOAN_ONLY_PREFIXES, ...LOAN_PREFIXES];

/** The stems left once one of `endings`, and maybe a Czech prefix, is gone. */
function stemsWithout(word: string, endings: readonly string[]): string[] {
    const lower = word.toLowerCase();

    return ALL_PREFIXES.filter((prefix) => lower.startsWith(prefix)).flatMap((prefix) => {
        const rest = word.slice(prefix.length);

        return endings.flatMap((ending) => {
            const stem = rest.slice(0, rest.length - ending.length);

            if (!rest.toLowerCase().endsWith(ending) || stem.length < (isAcronym(stem) ? 2 : LOAN_MIN_STEM)) {
                return [];
            }

            // The English word often ends in a silent "e" the Czech form drops: "mergovat", "featuru".
            return isAcronym(stem) ? [stem] : [stem, `${stem}e`];
        });
    });
}

/** The stems a word may be a plain inflected form of, with its Czech case ending and prefix gone. */
export function caseStems(word: string): string[] {
    const lower = word.toLowerCase();
    // An English plural said as it is ("booleans").
    const plural = /[^s]s$/u.test(lower) && word.length > 4 ? [word.slice(0, -1)] : [];
    const verbs = ALL_PREFIXES.filter((prefix) => lower.startsWith(prefix)).flatMap((prefix) =>
        LOAN_VERB_ENDINGS.flatMap((ending) => {
            const stem = word.slice(prefix.length, word.length - ending.length);
            return lower.endsWith(ending) && stem.length >= LOAN_VERB_MIN_STEM && !isAcronym(stem)
                ? [stem, `${stem}e`]
                : [];
        })
    );

    return [...new Set([...plural, ...stemsWithout(word, LOAN_ENDINGS), ...verbs])];
}

function loanStems(word: string): string[] {
    const lower = word.toLowerCase();
    const feminine = FEMININE_ENDINGS.flatMap((ending) => {
        const stem = word.slice(0, word.length - ending.length);
        return lower.endsWith(ending) && stem.length >= MIN_STEM && !isAcronym(stem) ? [`${stem}a`] : [];
    });
    const verbs = [...ALL_PREFIXES, ...(lower.startsWith("ne") ? NEGATED_PREFIXES : [])].flatMap((prefix) =>
        lower.startsWith(prefix) ? verbStems(word.slice(prefix.length)) : []
    );

    return [...new Set([...caseStems(word), ...stemsWithout(word, LOAN_DERIVATIONS), ...feminine, ...verbs])];
}

/** The English stems a borrowed verb form may stand on; none when the word has no such ending. */
function verbStems(word: string): string[] {
    const lower = word.toLowerCase();

    return LOAN_VERB_FORMS.flatMap((ending) => {
        const stem = word.slice(0, word.length - ending.length);
        return lower.endsWith(ending) && stem.length >= LOAN_VERB_MIN_STEM - 1 && !isAcronym(stem)
            ? [stem, `${stem}e`, stem.replace(/e$/u, "")]
            : [];
    });
}

/**
 * The Czech letters that write an English sound, each turned back on its own: "f" for "ph" ("fyzio" is "physio")
 * and "z" between vowels for "s" ("analýza", "prezentace"). A closed set of spelling correspondences, not a word list.
 */
const ENGLISH_LETTERS: Array<(word: string) => string> = [
    (word) => word.replace(/f/gu, "ph"),
    (word) => word.replace(/(?<=[aeiouy])z(?=[aeiouy])/gu, "s"),
];
/**
 * The Czech spellings of an English diphthong: "ej" for "a…e" ("hejt" is "hate", "fejk" is "fake") or "ai" ("mejl"
 * is "mail"), and "aj" for "i…e" ("lajk" is "like"). `silentE`: the English word ends in an "e" the Czech one drops.
 */
const ENGLISH_DIPHTHONGS: Array<{ czech: string; english: string; silentE: boolean }> = [
    { czech: "ej", english: "ai", silentE: false },
    { czech: "ej", english: "a", silentE: true },
    { czech: "aj", english: "i", silentE: true },
];

/** An English spelling shorter than this matches too many short words ("ejce" would be "ace"). */
const ENGLISH_SPELLING_MIN = 4;

/**
 * The English spellings a Czech-spelled loan stem may stand for, the stem itself not included. None for an acronym,
 * and none for a word with the superlative "nej" ("nejpe" is a cut "nejpe…", not "nape").
 */
function englishSpellings(stem: string): string[] {
    if (isAcronym(stem) || /^nej/iu.test(stem)) {
        return [];
    }

    const lower = stem.toLowerCase();
    let forms = [lower];

    for (const letters of ENGLISH_LETTERS) {
        forms = [...new Set([...forms, ...forms.map(letters)])];
    }

    const spelled = forms.flatMap((form) =>
        ENGLISH_DIPHTHONGS.filter((one) => form.includes(one.czech)).map((one) => {
            const english = form.replaceAll(one.czech, one.english);
            return one.silentE && !/[aeiouy]$/u.test(english) ? `${english}e` : english;
        })
    );

    return [...new Set([...forms, ...spelled])].filter((form) => form !== lower && form.length >= ENGLISH_SPELLING_MIN);
}

/** The case endings of a hard adjective, written and spoken ("kliknutý", "kliknutýho", "kliknutej"). */
const ADJECTIVE_ENDINGS = "(?:ý|á|é|ou|ého|ému|ých|ým|ými|ýho|ýmu|ej|ejch|ejm|ejma)";
/**
 * The endings that derive a Czech word from a base the dictionary may hold when it lacks the derived form, with the
 * base endings they stand for: the diminutives ("otazníčkem" on "otazník", "nástěnečku" on "nástěnka", "lavičce" on
 * "lavice", "videjka" on "video"), the passive participles ("kliknutý" on "kliknout", "projité" on "projít", "krytý" on
 * "krýt"), a noun of action or of a doer ("personalizace" on "personalizovat", "migrátor" on "migrovat"), the adjectives
 * on a verb ("klikatelný" on "klikat", "mapovací" on "mapovat"), a repeated action ("mapovávat" on "mapovat"), a short
 * noun on its adjective ("víkendovka" on "víkendový"), and a neuter noun in "-ma" that people decline as a feminine one
 * ("schému" on "schéma"). A closed set of word-formation rules.
 */
const DERIVED_ENDINGS: Array<[RegExp, string[]]> = [
    [/íč(?:ek|k\p{L}{0,3}|c[eií])$/u, ["ík"]],
    [/eč(?:ek|k\p{L}{0,3}|c[eií])$/u, ["ka", "ek", "ko"]],
    [/ič(?:ek|k\p{L}{0,3}|c[eií])$/u, ["ice"]],
    [/(?<=[eiu])jk(?:o|a|u|em|y|ách|ama|ám)$/u, ["o"]],
    [new RegExp(`nut${ADJECTIVE_ENDINGS}$`, "u"), ["nout"]],
    [new RegExp(`it${ADJECTIVE_ENDINGS}$`, "u"), ["ít"]],
    [new RegExp(`yt${ADJECTIVE_ENDINGS}$`, "u"), ["ýt"]],
    [/ac(?:e|i|í|emi|ích|ím)$/u, ["ovat"]],
    [/ac(?:í|ích|ího|ímu|ím|ími)$/u, ["at"]],
    [/(?<=[áéíóú]m)(?:u|y|ou|ě|ám|ách|ama|ami)$/u, ["a"]],
    [/átor(?:a|u|y|em|ovi|ů|ům|ech|ama)?$/u, ["ovat"]],
    [new RegExp(`(?<=[aei])teln${ADJECTIVE_ENDINGS}$`, "u"), ["t"]],
    [/ováv(?:at|á|ám|áš|áme|áte|ají|al|ala|alo|ali|aly)$/u, ["ovat"]],
    [/ovk(?:a|y|u|ou|ám|ách|ama|ami)$/u, ["ový", "ové"]],
];
/** A base shorter than this is too loose to vouch for a word. */
const DERIVED_MIN_STEM = 3;

function suffixRoots(word: string): string[] {
    const lower = word.toLowerCase();

    return [
        ...new Set(
            DERIVED_ENDINGS.flatMap(([ending, bases]) => {
                const at = lower.search(ending);
                return at >= DERIVED_MIN_STEM ? bases.map((base) => lower.slice(0, at) + base) : [];
            })
        ),
    ];
}

/**
 * The spoken compound demonstratives ("tenhleten", "tydlencto", "těhlectěch"): a form of "ten", a "hle" or "dle"
 * with an optional "n", then optionally "c" and a form of "ten" again. The pronoun is a closed class, and the
 * subtitles hold only a few of its many spellings.
 */
const DEMONSTRATIVE = "t(?:en|o|a|y|i|u|ě|ěch|ěm|ěmi|oho|omu|om|ou)";
const SPOKEN_DEMONSTRATIVE = new RegExp(`^${DEMONSTRATIVE}(?:hle|dle)n?(?:c?${DEMONSTRATIVE})?$`, "u");

/** The words left once one or two Czech prefixes are gone ("vysdílím", "renamodelujeme"), for the dictionary. */
function prefixedRoots(word: string): string[] {
    const strip = (lower: string) =>
        LOAN_PREFIXES.filter((prefix) => lower.startsWith(prefix) && lower.length - prefix.length >= 4).map((prefix) =>
            lower.slice(prefix.length)
        );
    const once = strip(word.toLowerCase());

    return [...new Set([...once, ...once.flatMap(strip)])];
}

/** OpenSubtitles word counts, so spoken forms ("jakej", "bysme", "můžem") count as real speech. */
const WORD_LIST: Download = {
    file: "frequency-words/cs_full.txt",
    url: "https://raw.githubusercontent.com/hermitdave/FrequencyWords/525f9b560de45753a5ea01069454e72e9aa541c6/content/2018/cs/cs_full.txt",
    sha256: "3080cc08fec2afddfdcea07c0e80de414ae7ad850fc6d646e43367b238004bb8",
    license: "CC-BY-SA-4.0",
};

export const CZECH: LanguageRules = {
    code: "cs",
    loanLanguage: "en",
    wordList: WORD_LIST,
    writtenForms,
    prefixedRoots,
    suffixRoots,
    spokenPattern: SPOKEN_DEMONSTRATIVE,
    loanStems,
    loanSpellings: englishSpellings,
};
