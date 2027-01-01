/** Czech and Slovak words as a search compares them: without accents, without the ending, and which ones say nothing. */

/** Lower case without diacritics, so one list covers both spellings of a Czech or Slovak word. */
export function foldAccents(text: string): string {
    return text
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase();
}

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
    return foldAccents(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Function words, folded. A shared one says nothing about what the sentences are about. */
export const STOP_WORDS = new Set(
    "ale aby ani ano asi az bez bude budu budes bych bys byl byla byli bylo byt co coz dnes dneska do ho hele jako jak jaky je jeho jeji jen jenom jeste jestli jsem jsi jsme jste jsou kde kdyz ke kolik ktery ktera ktere kterou ma mam mas mate me mel mela mi mit mne mnou moc muj muze muzu na nad nam nas nic nez no nyni od on ona oni ono ooo po pod podle pokud pro proc proste protoze se si sice sobe svuj svoje ta tady tak takze tam tato te tebe ted tedy ten tento ti tim to tobe tohle toho tomu tu tuhle tuto ty uz va vam vas vase ve vedle vec vic vice vsak vse vsechno vy za zase ze ze sa som sme ste su bol bola boli bolo ked nez preco tiez este len lebo akoze akoby teraz vsetko vobec pico vole kurva chce chci chcu chcem".split(
        " "
    )
);
