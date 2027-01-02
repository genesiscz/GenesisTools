import type { NumberLanguage } from "@genesiscz/utils/text/quantities";

/**
 * What code can compare in the words of a sentence and of a page: the language, whether one of them denies something, how
 * strong it is, and whether the words are the same ones. It understands nothing, so whoever asks has to say so.
 */

const wordsIn = (text: string): string[] => text.toLowerCase().match(/[\p{L}]+(?:'\p{L}+)?/gu) ?? [];

/** Small words that stand in one of the languages only. "to", "by", "do" and "a" stand in two. */
const TELLS: Record<NumberLanguage, ReadonlySet<string>> = {
    en: new Set(
        "the of and is are was were that this it its with from for has have would than about each which at an as to by in be can not one there they their or when into".split(
            " "
        )
    ),
    cs: new Set(
        "je se že ve která které který jsou byl byla bylo nebo jako při asi více jen už tak ale si ze není na za od pod nad před v k z u o s mezi má mají být lidé".split(
            " "
        )
    ),
    sk: new Set(
        "je sa že vo ktorá ktoré ktorý sú bol bola bolo alebo ako pri asi viac len už tak ale si zo nie na za od pod nad pred v k z u o s medzi má majú byť ľudia".split(
            " "
        )
    ),
};

/**
 * The language of a passage, or null when nothing tells. `likely` is the one of the video, and it decides between two
 * that fit the same.
 */
export function toldLanguage(text: string, likely: NumberLanguage | null = null): NumberLanguage | null {
    const words = wordsIn(text);
    const isAccented = /[áéíóúýčďňšťž]/iu.test(text) ? 1 : 0;
    const letters = {
        en: 0,
        cs: isAccented + (/[ěřů]/iu.test(text) ? 2 : 0),
        sk: isAccented + (/[ľĺŕôä]/iu.test(text) ? 2 : 0),
    };
    const scoreOf = (language: NumberLanguage) =>
        letters[language] + words.filter((word) => TELLS[language].has(word)).length + (language === likely ? 0.5 : 0);
    const [best = "en"] = (["en", "cs", "sk"] as const).toSorted((a, b) => scoreOf(b) - scoreOf(a));
    return scoreOf(best) < 1 ? null : best;
}

/** The language of a passage; English when nothing tells, because most pages are. */
export function languageOf(text: string, likely: NumberLanguage | null = null): NumberLanguage {
    return toldLanguage(text, likely) ?? "en";
}

/** They have a word that denies in them and deny nothing: "no doubt", "bez pochyby", "not only". */
const IDIOMS: Record<NumberLanguage, RegExp> = {
    en: /(?<!\p{L})(?:no doubt|without (?:a |any )?doubt|no matter|no wonder|not (?:only|just|merely)|nothing but|no (?:less|more|fewer) than|whether or not)(?!\p{L})/giu,
    cs: /(?<!\p{L})(?:beze?(?: \p{L}+)? pochyb\p{L}*|bezpochyby|není (?:divu|pochyb\p{L}*)|nejen(?:om|že)?|ne(?:jen|pouze)|nic než|ne (?:méně|víc) než)(?!\p{L})/giu,
    sk: /(?<!\p{L})(?:bez(?: \p{L}+)? pochýb\p{L}*|bezpochyby|niet (?:divu|pochýb\p{L}*)|nielen(?:že)?|nič než)(?!\p{L})/giu,
};
const EN_DENIES =
    /(?<!\p{L})(not|no|never|none|nobody|nothing|neither|nor|without|cannot|nowhere|hardly|barely|scarcely)(?!\p{L})|\p{L}+n't(?!\p{L})/iu;
/** Words that deny and nothing else. */
const SLAVIC_DENIES =
    /^(ne|není|nie|nikdy|nikdo|nikto|nikoho|nikde|nikam|nijak|nic|nič|ničeho|ničím|ani|bez|beze|bezo|nelze|žádn\p{L}*|žiadn\p{L}*|nikoliv?)$/u;
/**
 * The verbs of short sentences about the world, without their "ne". A word that begins with "ne" can be a planet, an age or a
 * charge ("Neptun", "neolit", "negativní"), so only a verb of this list denies by itself. For every other one the other text
 * has to have the same word without its "ne": see `denialIn`.
 */
const VERBS = [
    "js(?:ou|em|i|me|te)|sú|som|by[lt]\\p{L}{0,2}|bol\\p{L}{0,2}|bude\\p{L}*|budou|budú|budu|má[mš]?|máme|máte|mají|majú|měl\\p{L}{0,2}|mal\\p{L}{0,2}|mít|mať",
    "můž\\p{L}*|môž\\p{L}*|moh\\p{L}*|sm[íie]\\p{L}*|směl\\p{L}*|mus\\p{L}*|chc\\p{L}*|chtěl\\p{L}*|exist\\p{L}*|fung\\p{L}*|potřebu\\p{L}*|potrebu\\p{L}*",
    "váž[íi]\\p{L}*|vážil\\p{L}*|pad[eáal]\\p{L}*|padn\\p{L}*|spad\\p{L}*|let[íěe]\\p{L}*|plav\\p{L}*|pluj\\p{L}*|svít\\p{L}*|svie\\p{L}*|hoř\\p{L}*|hor[íe]\\p{L}*",
    "taj[eí]\\p{L}*|mrz\\p{L}*|drž\\p{L}*|stoj\\p{L}*|stál\\p{L}*|leží|ležel\\p{L}*|rost\\p{L}*|rast\\p{L}*|vid(?:í|ím|íš|ěl\\p{L}*|el\\p{L}*)|slyš\\p{L}*|cít\\p{L}*",
    "ví|vím|víš|vědí|věděl\\p{L}*|vie|zná|znají|znal\\p{L}*|dá|dají|dal\\p{L}{0,2}|děl\\p{L}*|rob\\p{L}*|jde|jdou|šel|šl[aoi]|přijd\\p{L}*|přišl\\p{L}*|vrát\\p{L}*",
    "platí|platil\\p{L}*|zmiz\\p{L}*|zastav\\p{L}*|pohyb\\p{L}*|toč\\p{L}*|otáč\\p{L}*|obíh\\p{L}*|odráž\\p{L}*|zůst\\p{L}*|zost\\p{L}*|přest\\p{L}*|začín\\p{L}*|začn\\p{L}*",
    "začal\\p{L}*|konč\\p{L}*|obsah\\p{L}*|měř\\p{L}*|trv\\p{L}*|stač\\p{L}*|unik\\p{L}*|roztaj\\p{L}*|zmrz\\p{L}*|vypař\\p{L}*|kap[eá]\\p{L}*|prš\\p{L}*|sněž\\p{L}*",
    "jí|jedí|jedl\\p{L}*|pij\\p{L}*|dých\\p{L}*|žij\\p{L}*|žil\\p{L}*|umř\\p{L}*|umír\\p{L}*|vyhyn\\p{L}*|najd\\p{L}*|našel|našl\\p{L}*|tvoř\\p{L}*|stan\\p{L}*|stal\\p{L}*",
    "mění|změn\\p{L}*|hřej\\p{L}*|kles\\p{L}*|stoup\\p{L}*|patř\\p{L}*|znamen\\p{L}*|řík\\p{L}*|řekl\\p{L}*|bol[íe]\\p{L}*|spí|spal\\p{L}*|teče|tekl\\p{L}*|nos[íi]\\p{L}*|vede",
    "umí|uměl\\p{L}*|objev\\p{L}*|pomáh\\p{L}*|zasáhn\\p{L}*|otevř\\p{L}*|věř\\p{L}*|mysl\\p{L}*|přežij\\p{L}*|vznik\\p{L}*|přitahuj\\p{L}*|pohltí|pohlcuj\\p{L}*",
];
const DENIED_VERB = new RegExp(`^ne(?:${VERBS.join("|")})$`, "u");

/**
 * The word that denies something in this text: "not", "není", "nespadne". Null: none that code can see. `other` is the text
 * that it is held against: "nehustý" denies something beside "hustý".
 */
export function denialIn(text: string, language: NumberLanguage, other = ""): string | null {
    const plain = text.replace(IDIOMS[language], " ");

    if (language === "en") {
        return EN_DENIES.exec(plain)?.[0] ?? null;
    }

    const beside = new Set(wordsIn(other));
    const isDenied = (word: string) => word.length >= 5 && word.startsWith("ne") && beside.has(word.slice(2));
    return wordsIn(plain).find((word) => SLAVIC_DENIES.test(word) || DENIED_VERB.test(word) || isDenied(word)) ?? null;
}

const DOUBTS: Record<NumberLanguage, RegExp> = {
    en: /(?<!\p{L})(myths?|false(?:ly)?|wrong(?:ly)?|untrue|hoax|misconceptions?|mistaken(?:ly)?|incorrect(?:ly)?|debunked|retracted|allegedly|supposedly|used to (?:think|believe)|once (?:thought|believed)|no evidence)(?!\p{L})/iu,
    cs: /(?<!\p{L})(mýt(?:us|y|u|em)|nepravd\p{L}*|omyl\p{L}*|chybn\p{L}*|údajně|prý|dezinform\p{L}*|vyvrá[tc]\p{L}*|hoax)(?!\p{L})/iu,
    sk: /(?<!\p{L})(mýt(?:us|y|u|om)|nepravd\p{L}*|omyl\p{L}*|chybn\p{L}*|údajne|vraj|dezinform\p{L}*|vyvrát\p{L}*|hoax)(?!\p{L})/iu,
};

/** The word with which a page says that something is not so: "myth", "wrong". */
export const doubtIn = (text: string, language: NumberLanguage): string | null =>
    DOUBTS[language].exec(text)?.[0] ?? null;

const UNSURE: Record<NumberLanguage, RegExp> = {
    en: /(?<!\p{L})(lies?|legends?|jok(?:e|es|ing)|fiction\p{L}*|(?:people|many|some|they|he|she|scientists) (?:\p{L}+ )?(?:say|says|said|think|thought|believed?|claim\p{L}*)|imagine|suppose|not (?:true|so)|cartoons?|fairy tales?|rumou?rs?|was long)(?!\p{L})/iu,
    cs: /(?<!\p{L})(lež\p{L}*|lže\p{L}*|legend\p{L}*|vtip\p{L}*|pověst\p{L}*|pohád\p{L}*|smyšlen\p{L}*|vymyšlen\p{L}*|(?:lidé|někteří|vědci) (?:\p{L}+ )?(?:říka\p{L}*|mysl\p{L}*|věř\p{L}*|tvrd\p{L}*)|představ\p{L}*|(?:není|to) (?:\p{L}+ )?pravda|říká se)(?!\p{L})/iu,
    sk: /(?<!\p{L})(lož\p{L}*|klam\p{L}*|legend\p{L}*|vtip\p{L}*|povesť\p{L}*|rozpráv\p{L}*|vymyslen\p{L}*|(?:ľudia|niektorí|vedci) (?:\p{L}+ )?(?:hovor\p{L}*|mysl\p{L}*|ver\p{L}*|tvrd\p{L}*)|predstav\p{L}*|(?:nie je|to) (?:\p{L}+ )?pravda|hovorí sa)(?!\p{L})/iu,
};
/** How a sentence begins that takes back or narrows the one before it. */
const TURNS: Record<NumberLanguage, RegExp> = {
    en: /^["'(]*(but|however|yet|though|although|except|unless|only|actually|in (?:fact|reality|truth)|at least|if|not|no|nope|wrong|false|never|or so|instead|nonsense|just kidding)(?!\p{L})/iu,
    cs: /^["'(]*(ale|avšak|však|jenže|jenomže|ovšem|naopak|kdyby|pokud|jen|jenom|pouze|kromě|ledaže|aspoň|alespoň|ve skutečnosti|ne|nikoliv?|nesmysl|omyl|tedy aspoň|až na)(?!\p{L})/iu,
    sk: /^["'(]*(ale|avšak|však|lenže|naopak|keby|ak|len|iba|okrem|ledaže|aspoň|v skutočnosti|nie|nezmysel|omyl)(?!\p{L})/iu,
};

/** Whether a sentence takes back, narrows or doubts the one before it: "But only in cartoons.", "To ale není pravda." */
export const takesBack = (text: string, language: NumberLanguage): boolean =>
    TURNS[language].test(text) ||
    UNSURE[language].test(text) ||
    doubtIn(text, language) !== null ||
    (denialIn(text, language) !== null && text.split(" ").length <= 6);

/** Whether a sentence says of the next one that it is only a tale: "People once believed this:", "Imagine it." */
export const setsUp = (text: string, language: NumberLanguage): boolean =>
    /:["')]*$/.test(text) || UNSURE[language].test(text) || doubtIn(text, language) !== null;

/** The page itself says that it is not to be believed. */
const RETRACTED =
    /(?<!\p{L})(retraction(?: notice)?|(?:article|page|paper|study|text|post|story)(?: \p{L}+){0,4} (?:retracted|withdrawn|satire|a hoax)|(?:numbers?|figures?|facts?|everything) (?:(?:on|in) this \p{L}+|below|above|here) (?:is|are|was|were) (?:\p{L}+ )?(?:wrong|false|incorrect|made up)|(?:článe?k|stránka|text|studie|článok|štúdia)(?: \p{L}+){0,4} (?:odvolán|stažen|stiahnut|odvolan|satir)\p{L}*|(?:čísla|údaje) (?:(?:na|v) této \p{L}+|(?:na|v) tejto \p{L}+|níže|nižšie|zde|tu) (?:jsou|sú) (?:chybn|špatn|nepravdiv|vymyšlen|nesprávn)\p{L}*)(?!\p{L})/iu;
const retractions = new Map<string, string | null>();

/** The words with which a page takes back all of itself: "This article is retracted". Null: it does not. */
export function retractionIn(page: string): string | null {
    const saved = retractions.get(page);

    if (saved !== undefined) {
        return saved;
    }

    const found = /(?<!\p{L})RETRACTED(?!\p{L})/u.exec(page)?.[0] ?? RETRACTED.exec(page)?.[0] ?? null;

    if (retractions.size >= 60) {
        retractions.clear();
    }

    retractions.set(page, found);
    return found;
}

const STRONG = ["only", "first", "most", "always", "never", "all", "proves", "exactly"] as const;
type Strong = (typeof STRONG)[number];
const STRONG_WORDS: Record<NumberLanguage, Record<Strong, string>> = {
    en: {
        ...{ only: "only", first: "first", most: "biggest|largest", always: "always", never: "never" },
        ...{ all: "every|all", proves: "proves?|proven", exactly: "exactly" },
    },
    cs: {
        ...{
            only: "jen|jenom|pouze|jedin(?:ý|á|é|ou|ého|ým|ému)",
            first: "první(?:ho|mu|m|ch)?",
            most: "největší\\p{L}*",
        },
        ...{ always: "vždy|vždycky", never: "nikdy", all: "každ\\p{L}+|všich\\p{L}+|všech\\p{L}*|vše" },
        ...{ proves: "dokazuj\\p{L}+|dokáza\\p{L}+", exactly: "přesně" },
    },
    sk: {
        ...{ only: "len|iba|jedin(?:ý|á|é|ú|ého|ým|ému)", first: "prv(?:ý|á|é|ého|ú|ej)", most: "najväčš\\p{L}*" },
        ...{ always: "vždy", never: "nikdy", all: "každ\\p{L}+|všet\\p{L}+" },
        ...{ proves: "dokazuj\\p{L}+|dokáza\\p{L}+", exactly: "presne" },
    },
};

/** The words that claim much, each with what it claims, so that "každý" can be held against "every". */
export function strongIn(text: string, language: NumberLanguage): Array<{ word: string; claims: Strong }> {
    return STRONG.flatMap((claims) => {
        const form = new RegExp(`(?<![\\p{L}\\p{N}])(?:${STRONG_WORDS[language][claims]})(?![\\p{L}\\p{N}])`, "giu");
        return (text.match(form) ?? []).map((word) => ({ word, claims }));
    });
}

/** What a page says as strongly in softer words: "each cubic meter" carries "every". */
export const isAsStrong = (claims: Strong, text: string, language: NumberLanguage): boolean =>
    strongIn(text, language).some((strong) => strong.claims === claims) ||
    (claims === "all" && language === "en" && /(?<!\p{L})each(?!\p{L})/iu.test(text));
