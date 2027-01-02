import { foldChat } from "./words";

/** Endings of Czech and Slovak words, without accents. One is taken off, the longest that leaves three letters. */
const ENDINGS: Record<"cs" | "sk", string> = {
    cs: "ovanim ovani ovala ovali ovalo ovat oval ujeme ujete ujes uju uje ujou ami emi imi ymi ach ich ych ech ove ovi ovy ovu eho emu iho imu ou ho mu ym im em am um es is eme ete ite ate ala alo ali ila ilo ili al il at it et la lo li mi ma ju a e i o u y l",
    sk: "ovaniu ovanie ovali ovala ovalo ovat oval ujeme ujete ujem ujes uje uju ami ach och iach ych ich ovi ov eho emu ho mu ym im om am um eme ete ite ate ali ala alo ili ila ilo al il at it la lo li mi ma ia ie iu a e i o u y l",
};

const BY_LENGTH = [...new Set(Object.values(ENDINGS).flatMap((list) => list.split(" ")))].sort(
    (a, b) => b.length - a.length
);
const MIN_STEM = 3;

export function stemOf(word: string): string {
    const ending = BY_LENGTH.find((item) => word.length - item.length >= MIN_STEM && word.endsWith(item));
    return ending ? word.slice(0, -ending.length) : word;
}

/** A word of a sentence as it is compared: no accents, no punctuation. */
export function tokensOf(text: string): string[] {
    return foldChat(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

const NEGATORS = new Set(["ne", "nie", "nikdy", "nikdar"]);
/** Words that only start like a negated verb. */
const NOT_NEGATED = new Set(
    "nebo nebot neco necim necemu necim nekdo nekoho nekomu nekde nejak nejaky nejaka nekdy nekolik nemoc nemocny nebe nebezpeci nebezpecny nedele nervy nervozni nech nechaj nechej nechat nechal nechala nechali nechte necham nechame nestesti neboli nevim neviem".split(
        " "
    )
);

/** The plain form behind a negated word ("nechci" gives "chci"), or null. "nevím" is a turn of phrase, not a claim. */
export function plainFormOf(token: string): string | null {
    if (token.length < 5 || !token.startsWith("ne") || token.startsWith("nej") || NOT_NEGATED.has(token)) {
        return null;
    }

    return token.slice(2);
}

/** Words that deny the sentence: "ne", "nikdy" and negated verbs. A closing "..., ne?" asks and denies nothing. */
export function negationsOf(text: string): string[] {
    const tokens = tokensOf(text);
    const asksAtEnd = /[?]\s*$/u.test(text) && tokens.at(-1) === "ne";
    const counted = asksAtEnd ? tokens.slice(0, -1) : tokens;
    return counted.filter((token) => NEGATORS.has(token) || plainFormOf(token) !== null);
}

/** Function words, folded. A shared one says nothing about what the sentences are about. */
export const STOP_WORDS = new Set(
    "ale aby ani ano asi az bez bude budu budes bych bys byl byla byli bylo byt co coz dnes dneska do ho hele jako jak jaky je jeho jeji jen jenom jeste jestli jsem jsi jsme jste jsou kde kdyz ke kolik ktery ktera ktere kterou ma mam mas mate me mel mela mi mit mne mnou moc muj muze muzu na nad nam nas nic nez no nyni od on ona oni ono ooo po pod podle pokud pro proc proste protoze se si sice sobe svuj svoje ta tady tak takze tam tato te tebe ted tedy ten tento ti tim to tobe tohle toho tomu tu tuhle tuto ty uz va vam vas vase ve vedle vec vic vice vsak vse vsechno vy za zase ze ze sa som sme ste su bol bola boli bolo ked nez preco tiez este len lebo akoze akoby teraz vsetko vobec pico vole kurva chce chci chcu chcem".split(
        " "
    )
);
