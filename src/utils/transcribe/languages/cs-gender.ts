/** Words that mark the first person of a Czech or Slovak past or conditional verb. "sem" is how speech is heard. */
const MARKERS = new Set(["jsem", "sem", "bych", "abych", "kdybych", "som"]);
/** How far the verb may stand from its marker inside one clause. */
const REACH = 3;
/** Words that end like a past verb and are none. */
const NOT_VERBS = new Set(
    (
        "mail email detail model panel cíl díl úkol tool url html xml sql kanál materiál manuál signál terminál portál " +
        "stůl půl rozdíl podíl debil idol škola skála síla chvíla šablona celá malá zcela docela dokola okolo " +
        "cool full null all call well still april apríl styl titul modul formul profil mobil automobil"
    ).split(" ")
);
const SAID = new Map<string, keyof GenderCount>([
    ["rád", "male"],
    ["ráda", "female"],
    ["nerad", "male"],
    ["nerada", "female"],
    ["sám", "male"],
    ["sama", "female"],
]);

export interface GenderCount {
    female: number;
    male: number;
}

function genderOf(word: string | undefined): keyof GenderCount | undefined {
    if (word === undefined || word.length < 3 || NOT_VERBS.has(word)) {
        return undefined;
    }

    return SAID.get(word) ?? (word.endsWith("l") ? "male" : word.endsWith("la") ? "female" : undefined);
}

/**
 * How often the speaker's own verbs show a woman ("dělala jsem", "byla bych ráda") and a man ("dělal jsem"). One verb
 * for each marker: the nearest one in the same clause.
 */
export function speakerGender(text: string): GenderCount {
    const found: GenderCount = { female: 0, male: 0 };
    for (const clause of text.toLowerCase().split(/[,.;:?!…—–]+/u)) {
        const words = clause.match(/\p{L}+/gu) ?? [];
        for (const [index, word] of words.entries()) {
            for (let away = 1; MARKERS.has(word) && away <= REACH; away++) {
                const gender = genderOf(words[index - away]) ?? genderOf(words[index + away]);
                if (gender) {
                    found[gender] += 1;
                    break;
                }
            }
        }
    }

    return found;
}
