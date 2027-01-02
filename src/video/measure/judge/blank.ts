import { z } from "zod";

const text = z.string().trim().min(1);

/** What a judging model writes about one moment, one clue or the whole movie. Everything else in the file is measured. */
export const blankSchema = z
    .object({
        /** What the values say together, or why they say nothing. */
        description: text.nullable(),
        /** What the description rests on, by id. */
        proofs: z.array(z.object({ id: text, why: text }).strict()),
        /** What speaks against it: a row of the file, or a reason of every day without one. */
        against: z.array(z.object({ id: text.nullable(), why: text }).strict()),
        /** 0..1: how sure the writer is that the description follows from its proofs. It is never how sure a lie is. */
        confidence: z.number().min(0).max(1).nullable(),
        /** What would settle it. */
        settles: text.nullable(),
    })
    .strict();
export type Blank = z.infer<typeof blankSchema>;

const placed = z.object({ id: z.string(), judge: blankSchema });

/** The blanks of a file without the file: what a model answers, and what is saved beside the analysis. */
export const filledSchema = z.object({ whole: blankSchema, clues: z.array(placed), moments: z.array(placed) });
export type Filled = z.infer<typeof filledSchema>;

export const emptyBlank = (): Blank => ({
    description: null,
    proofs: [],
    against: [],
    confidence: null,
    settles: null,
});
export const isEmpty = (blank: Blank): boolean => blank.description === null;

/**
 * Words that judge a person or name a feeling, in English, Czech and Slovak. Whoever reads such a word judges by it, so
 * it is refused in every meaning, also "no sign of a lie".
 */
const JUDGES =
    /(?<!\p{L})(lies?(?!\s+(?:at|over|under|above|below|between|within|near|outside|inside)\s)|lied|lying|liars?|decei\p{L}*|decepti\p{L}*|(?:dis|un)?honest\p{L}*|(?:un)?truthful\p{L}*|guilt\p{L}*|innocen\p{L}*|suspicious\p{L}*|nervous\p{L}*|anxi\p{L}*|afraid|angry|scared|stressed(?!\s+(?:word|syllable))|lež|lž(?:i|í|ím|emi|ích|e|eš|ou|u|eme|ete)|lhal\p{L}*|lhář\p{L}*|lhát|luhár\p{L}*|klam\p{L}*|(?:ne)?upřímn\p{L}*|(?:ne)?úprimn\p{L}*|pravdomluvn\p{L}*|pravdovravn\p{L}*|vinn\p{L}*|vinen|nevinn\p{L}*|podezřel\p{L}*|podozriv\p{L}*|nervóz\p{L}*|nervozit\p{L}*|úzkost\p{L}*|vystres\p{L}*|naštvan\p{L}*)(?!\p{L})/giu;
/** The thing itself, and never somebody who does it: a sentence about the meter cannot do without it. */
const NAMES_A_LIE = /^(?:lie|lež|lži|lží)$/iu;
const ABOUT_THE_METER = /(?<!\p{L})(?:meters?|metr\p{L}*|merač\p{L}*|ukazatel\p{L}*|ukazovateľ\p{L}*)(?!\p{L})/iu;
const NUMBER = /\d+(?:[.,:]\d+)*/gu;

const numbersOf = (said: string): string[] => (said.match(NUMBER) ?? []).map((found) => found.replace(",", "."));
/** "1:25.40" may be written as 1:25 too. */
const waysToWrite = (number: string): string[] => (number.includes(":") ? [number, number.split(".")[0]] : [number]);

function judgingWords(said: string): string[] {
    return said
        .split(/(?<=[.!?…])\s+|\n+/u)
        .flatMap((sentence) =>
            [...sentence.matchAll(JUDGES)]
                .map(([word]) => word)
                .filter((word) => !(NAMES_A_LIE.test(word) && ABOUT_THE_METER.test(sentence)))
        );
}

/** The text of each thing that a blank may name, by its id. A number of a blank must stand in one that it names. */
export type Facts = ReadonlyMap<string, string>;

/** Why a blank is not taken. The rules stand here and not only in the file, because a model forgets what it was told. */
export function problemsOf(blank: Blank, facts: Facts): string[] {
    const { description, proofs, against, confidence, settles } = blank;

    if (description === null) {
        return proofs.length + against.length > 0 || confidence !== null || settles !== null
            ? ["it has no description"]
            : [];
    }

    const named = [...proofs.map(({ id }) => id), ...against.flatMap(({ id }) => id ?? [])];
    const said = [description, ...proofs.map(({ why }) => why), ...against.map(({ why }) => why), settles ?? ""].join(
        "\n"
    );
    const measured = new Set(named.flatMap((id) => numbersOf(facts.get(id) ?? "").flatMap(waysToWrite)));
    return [
        ...(proofs.length === 0 ? ["it names no proof"] : []),
        ...(against.length === 0 ? ["it says nothing against itself"] : []),
        ...(confidence === null ? ["it has no confidence"] : []),
        ...named.filter((id) => !facts.has(id)).map((id) => `there is no row ${id}`),
        ...numbersOf(said)
            .filter((number) => !measured.has(number))
            .map((number) => `${number} stands in none of the rows that it names`),
        ...judgingWords(said).map((word) => `"${word}" judges a person or names a feeling`),
    ];
}
