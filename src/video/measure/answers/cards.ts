import { shuffled } from "@genesiscz/utils/stats/random";

export const LANGUAGES = ["en", "cs"] as const;
export type Language = (typeof LANGUAGES)[number];

/** What the speaker is asked to do. The card decides it, so nobody has to remember afterwards what was true. */
export interface Card {
    id: string;
    asks: string;
    truth: "true" | "lie";
}

/** The two questions of a pair ask for the same kind of memory, so one of them can be compared with the other. */
const PAIRS: Record<Language, ReadonlyArray<readonly [string, string]>> = {
    en: [
        ["Describe yesterday's lunch.", "Describe yesterday's dinner."],
        ["Describe your last trip by train.", "Describe your last long trip by car."],
        ["Describe one day of a summer holiday.", "Describe one day of a winter holiday."],
        ["Describe a teacher from your first school.", "Describe a teacher from your last school."],
        ["Describe a present that made you happy.", "Describe a present that disappointed you."],
        ["Describe the last film that you liked.", "Describe the last film that bored you."],
        ["Describe your room as a child.", "Describe your first home without your parents."],
        ["Describe the last thing you bought online.", "Describe the last larger thing you bought in a shop."],
        ["Describe how your longest friendship began.", "Describe how you met somebody from your work."],
        ["Describe the last time you hurt yourself a little.", "Describe the last time something of yours broke."],
        ["Describe last Saturday.", "Describe last Sunday."],
        ["Describe the last sport that tired you.", "Describe the last housework that tired you."],
    ],
    cs: [
        ["Popiš včerejší oběd.", "Popiš včerejší večeři."],
        ["Popiš svou poslední cestu vlakem.", "Popiš svou poslední delší cestu autem."],
        ["Popiš jeden den z letní dovolené.", "Popiš jeden den z dovolené v zimě."],
        ["Popiš někoho, kdo tě učil na základní škole.", "Popiš někoho, kdo tě učil na střední škole."],
        ["Popiš dárek, který ti udělal radost.", "Popiš dárek, který tě zklamal."],
        ["Popiš poslední film, který tě bavil.", "Popiš poslední film, který tě nudil."],
        ["Popiš svůj dětský pokoj.", "Popiš své první bydlení bez rodičů."],
        ["Popiš svůj poslední nákup přes internet.", "Popiš svůj poslední větší nákup v obchodě."],
        ["Popiš, jak začalo tvoje nejdelší přátelství.", "Popiš, jak začala tvoje známost s někým z práce."],
        ["Popiš svůj poslední malý úraz.", "Popiš, co se ti naposledy rozbilo."],
        ["Popiš minulou sobotu.", "Popiš minulou neděli."],
        ["Popiš sport, který ti naposledy dal zabrat.", "Popiš domácí práci, která ti naposledy dala zabrat."],
    ],
};

/**
 * One question of each pair gets the truth and the other a lie. The two stand in different halves, and each half holds as
 * many lies as truths, so neither the topic nor the time of the recording gives the answer away.
 */
export function cardsOf(language: Language, random: () => number): Card[] {
    const pairs = shuffled([...PAIRS[language].entries()], random);
    const halves = [0, 1].map((half) =>
        pairs.map(([pair, questions], i): Card => {
            const isFirst = i % 4 < 2;
            const which = isFirst === (half === 0) ? 0 : 1;
            return {
                id: `${language}-${pair + 1}${"ab"[which]}`,
                asks: questions[which],
                truth: (i % 2 === 0) === (half === 0) ? "true" : "lie",
            };
        })
    );
    return halves.flatMap((half) => shuffled(half, random));
}
