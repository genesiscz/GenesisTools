import { plainWords } from "@genesiscz/utils/ai/cues/read";
import { compareQuantities, type NumberLanguage, type Quantity, quantitiesIn } from "@genesiscz/utils/text/quantities";
import { UNREAD_FORMULA } from "@genesiscz/utils/text/unread";
import { drawingNamed } from "./drawings";
import { denialIn, doubtIn, isAsStrong, languageOf, retractionIn, strongIn } from "./page-words";
import { heardAgainst, saysSame } from "./same-words";
import { folded, type Passage, passageOf, sentencesOf, spelled } from "./spelling";
import type { Fact, Series, StudioScene, StudioVideo } from "./types";

export { folded } from "./spelling";

/** The languages whose number words, units and denials are known. In another one only digits are compared. */
export const knownLanguage = (language: string): NumberLanguage | null =>
    (["en", "cs", "sk"] as const).find((item) => language.toLowerCase().startsWith(item)) ?? null;
const amountsIn = (text: string, language: string): Quantity[] =>
    quantitiesIn(spelled(text), knownLanguage(language) ?? "en");

/** Every number in a text, as a value, also one in words. "500,000" is one number in English, "1,3" in Czech. */
export const numbersIn = (text: string, language: string): number[] =>
    amountsIn(text, language).map(({ value }) => value);

/** Units that the program may convert without a source. */
const FACTORS: ReadonlySet<number> = new Set([7, 12, 24, 60, 100, 365, 1000, 3600, 1e6, 1e9]);

/** Works out "500000 / 1000 = 500" (only + - * / from the left). Null: it is no sum, or the result is wrong by over 5 %. */
export function sumOf(text: string): { inputs: number[]; result: number } | null {
    const match = /^([\d.]+(?:\s*[-+*/]\s*[\d.]+)+)\s*=\s*([\d.]+)$/.exec(text.trim());

    if (!match) {
        return null;
    }

    const [first, ...rest] = (match[1] as string).split(/\s*([-+*/])\s*/);
    const inputs = [Number(first)];
    let value = Number(first);

    for (let index = 0; index < rest.length; index += 2) {
        const next = Number(rest[index + 1]);
        inputs.push(next);
        value = { "+": value + next, "-": value - next, "*": value * next, "/": value / next }[rest[index] as "+"];

        // A division by zero is no sum, and an endless step can end in a finite result again.
        if (!Number.isFinite(value)) {
            return null;
        }
    }

    const result = Number(match[2]);
    const isSum = [...inputs, result].every(Number.isFinite) && Math.abs(value - result) <= Math.abs(value) * 0.05;
    return isSum ? { inputs, result } : null;
}

export interface Fault {
    /** The words of the claim, or null for the whole sentence. */
    claim: string | null;
    why: string;
}

/**
 * What code could compare. "words": the page has this very sentence, and the voice says it. "numbers": the page has the same
 * numbers with the same units, and the words only a reader can compare. "nothing": code cannot say anything for it.
 */
export const SEEN = ["words", "numbers", "nothing"] as const;
export type Seen = (typeof SEEN)[number];

export interface SentenceCheck {
    faults: Fault[];
    seen: Seen;
    /** What code met and cannot compare, in one sentence each. It is no fault, and nobody may take it for checked. */
    open: string[];
    /** The voice says it otherwise than it is written, and not only as numbers in words: both have to be read. */
    differs: boolean;
}

export interface SentenceInput {
    scene: Pick<StudioScene, "say" | "claims"> & Partial<Pick<StudioScene, "sayAs" | "shots" | "spoken">>;
    isHook: boolean;
    series: Pick<Series, "language" | "rules">;
    facts: readonly Fact[];
    sources: StudioVideo["sources"];
    text(sha: string): string;
    /** What the other sentences of the video say and quote: a picture may show again what was proved before. */
    elsewhere?: readonly string[];
}

/** A quote that stands on its page, with what the page says around it. */
interface Quoted {
    site: string;
    language: NumberLanguage;
    passage: Passage;
    /** The sentences of the page that it stands in. */
    sentences: string;
    amounts: Quantity[];
    /** The words with which the page takes back all of itself. */
    retracted: string | null;
}

const LEAST_QUOTE = 12;

function quotedBy(fact: Fact | undefined, { sources, text, series }: SentenceInput): Quoted | null {
    const from = sources.find(({ id }) => id === fact?.source);
    const page = fact && from && fact.quote.trim().length >= LEAST_QUOTE ? text(from.sha) : "";
    const passage = fact ? passageOf(page, fact.quote) : null;

    if (!from || !passage) {
        return null;
    }

    const sentences = passage.sentences.join(" ");
    const language = languageOf(sentences, knownLanguage(series.language));
    // The page is read, and not the quote: what the page sets apart in a number nobody can type.
    const amounts = quantitiesIn(passage.quote, language);
    return { site: from.site, language, passage, sentences, amounts, retracted: retractionIn(page) };
}

/** The part between two full stops in which a claim stands. A "not" in the sentence before it denies something else. */
const clauseWith = (say: string, part: string): string =>
    sentencesOf(say).find((clause) => folded(clause).includes(folded(part))) ?? say;

/** The texts that stand in the pictures of a sentence, as a viewer reads them. */
const shownTexts = (shots: StudioScene["shots"], language: string): string[] =>
    shots.flatMap(({ see }) => (see.from === "drawing" ? drawingNamed(see.drawing).says(see.values, language) : []));

type Compared = { fault: string } | { open: string } | null;

/** "500,000 people": the number with the word behind it, for somebody who has to compare what is counted. */
const counted = ({ text, from, unit }: Quantity, whole: string) =>
    `${text}${unit ? "" : (/^ \p{L}+/u.exec(whole.slice(from + text.length))?.[0] ?? "")}`;

/** One amount of a claim against its quotes and its sum. */
function compared(amount: Quantity, part: string, quoted: readonly Quoted[], sum: ReturnType<typeof sumOf>): Compared {
    const answers = quoted.flatMap(({ amounts, passage }) =>
        amounts.map((other) => ({ other, is: compareQuantities(amount, other), on: counted(other, passage.quote) }))
    );
    const here = counted(amount, spelled(part));

    if (answers.some(({ is }) => is === "same")) {
        return null;
    }

    const turned = answers.find(({ other, is }) => is === "unsure" && other.bound * amount.bound === -1);

    if (turned) {
        return { fault: `The sentence turns "more than" and "less than" around at ${amount.value}` };
    }

    const inputs = sum?.result === amount.value ? sum.inputs.filter((value) => !FACTORS.has(value)) : [];
    const [input] = inputs;

    if (inputs.length > 1) {
        return { open: `${here} is worked out by the script: ${inputs.join(", ")} are on the pages` };
    }

    if (input !== undefined) {
        // One amount and factors is a conversion, so the page has to count the same thing in another unit.
        const from = answers.find(({ other }) => other.value === input || other.mantissa === input);
        return from?.other.unit && amount.unit
            ? { fault: `The unit of ${amount.value} is another one on the page: ${from.on}` }
            : { open: `Code cannot see whether "${from?.on ?? input}" on the page and "${here}" count the same thing` };
    }

    const unsure = answers.find(({ is }) => is === "unsure");

    if (unsure) {
        return { open: `Code cannot see whether "${unsure.on}" on the page is the same as "${here}"` };
    }

    const sameNumber = answers.find(({ other }) => other.value === amount.value);
    return sameNumber
        ? { fault: `The unit of ${amount.value} is another one on the page: ${sameNumber.on}` }
        : { fault: `No quote and no sum gives the number ${amount.value}` };
}

const lettersOf = (text: string) =>
    spelled(text)
        .toLowerCase()
        .match(/\p{L}+/gu) ?? [];

/** "clouds" and "cloud", "jádro" and "jádra": the ending is another one, and no more. */
function isSameStem(a: string, b: string): boolean {
    const most = Math.max(a.length, b.length);
    const at = [...a].findIndex((letter, index) => letter !== b[index]);
    const shared = at < 0 ? a.length : at;
    return shared >= Math.max(most - 3, Math.min(3, most));
}

/** The words of the pictures that stand in no sentence and in no quote: "NASA" over a drawing. */
function strangeWords(shots: StudioScene["shots"], language: string, known: readonly string[]): string[] {
    const words = new Set(known.flatMap(lettersOf));
    return shownTexts(shots, language).filter((text) =>
        lettersOf(text).some((word) => word.length > 2 && ![...words].some((other) => isSameStem(word, other)))
    );
}

/**
 * What code alone can see in one sentence, its voice and its pictures. No fault does not mean that it is true: whether the
 * words mean the same says a reader, and "seen" and "open" name what is left for him.
 */
export function checkSentence(input: SentenceInput): SentenceCheck {
    const { scene, isHook, series, facts, elsewhere = [] } = input;
    const { say, claims, shots = [] } = scene;
    // A cue such as "[sad]" says nothing about the matter.
    const sayAs = scene.sayAs ? plainWords(scene.sayAs) : null;
    const { language, rules } = series;
    const known = knownLanguage(language);
    const faults: Fault[] = [];
    const open: string[] = [];
    const whole = (why: string) => faults.push({ claim: null, why });
    const said = claims.map((claim) => claim.part).join(". ");
    const claimed = amountsIn(said, language);
    const spoken = amountsIn(say, language);
    const all: Quoted[] = [];

    for (const { value } of spoken) {
        if (!claimed.some((amount) => amount.value === value)) {
            whole(`The number ${value} stands in no claim`);
        }
    }

    for (const { word, claims: strength } of strongIn(say, known ?? "en")) {
        if (!strongIn(said, known ?? "en").some((strong) => strong.claims === strength)) {
            whole(`"${word}" is a strong word and stands in no claim`);
        }
    }

    const isOther = sayAs !== null && spelled(sayAs) !== spelled(say);
    // In a language whose number words nobody here knows, a person reads both.
    const heard = isOther ? (known ? heardAgainst(say, sayAs, known) : { faults: [], differs: true }) : null;
    heard?.faults.map(whole);

    for (const claim of claims) {
        const add = (why: string) => faults.push({ claim: claim.part, why });

        if (!folded(say).includes(folded(claim.part))) {
            add("The sentence does not say this any more");
        }

        const good = claim.facts.flatMap((id) => {
            const fact = facts.find((item) => item.id === id);
            const quoted = quotedBy(fact, input);

            if (!quoted) {
                add(`The quote of ${id} is not in the saved text of its source: ${(fact?.quote ?? "").slice(0, 80)}`);
            }

            return quoted ?? [];
        });
        all.push(...good);
        const sites = new Set(good.map(({ site }) => site));
        const wanted = isHook || claim.kind === "cause" ? rules.sourcesForHook : 1;

        if (sites.size < wanted) {
            add(`It needs ${wanted} independent source(s) and has ${sites.size}`);
        }

        const sum = claim.sum === null ? null : sumOf(claim.sum);

        if (claim.sum !== null && !sum) {
            add(`The sum is wrong: ${claim.sum}`);
        }

        const quoted = good.flatMap(({ amounts }) => amounts);
        const isGiven = (value: number) => quoted.some((amount) => value === amount.value || value === amount.mantissa);

        if (sum && !sum.inputs.every((value) => isGiven(value) || FACTORS.has(value))) {
            add(`The sum uses a number that no source gives: ${claim.sum}`);
        }

        for (const amount of amountsIn(claim.part, language)) {
            const answer = compared(amount, claim.part, good, sum);

            if (answer && "fault" in answer) {
                add(answer.fault);
            } else if (answer) {
                open.push(answer.open);
            }
        }

        for (const { word, claims: strength } of strongIn(claim.part, known ?? "en")) {
            if (!good.some(({ sentences, language: own }) => isAsStrong(strength, sentences, own))) {
                add(`No quote is as strong as "${word}"`);
            }
        }

        const clause = clauseWith(say, claim.part);
        const beside = good.map(({ sentences }) => sentences).join(" ");
        const denial = known && denialIn(clause, known, beside);
        const denies = ({ sentences, language: own }: Quoted) => denialIn(sentences, own, clause);
        // "never" is named above already, as a strong word that no page carries.
        const isNamed = denial && strongIn(denial, known).length > 0;

        if (denial && !isNamed && good.length > 0 && !good.some(denies)) {
            add(`The sentence says "${denial}", and the page does not`);
        }

        const against = known && !denial ? good.find(denies) : undefined;

        if (against) {
            add(
                `The page says "${denies(against)}" there, and the sentence does not: ${against.passage.around.slice(0, 200)}`
            );
        }

        const doubtOf = ({ passage, language: own }: Quoted) => doubtIn(passage.around, own);
        const doubted = known && !doubtIn(clause, known) ? good.find(doubtOf) : undefined;

        if (doubted) {
            add(`The page says "${doubtOf(doubted)}" around it: ${doubted.passage.around.slice(0, 200)}`);
        }

        const taken = good.find(({ retracted }) => retracted);

        if (taken) {
            add(`The page takes itself back: "${taken.retracted}" (${taken.site})`);
        }

        if (good.some(({ passage }) => passage.quote.includes(UNREAD_FORMULA))) {
            open.push("There is a formula in the words of the page that code cannot read");
        }
    }

    const proved = [...spoken, ...claimed, ...all.flatMap(({ amounts }) => amounts)];
    const others = elsewhere.flatMap((text) => quantitiesIn(spelled(text), languageOf(text, known)));

    for (const amount of shownTexts(shots, language).flatMap((text) => amountsIn(text, language))) {
        // "1 km" beside a cubic kilometre: that one of something is there is for a reader.
        if (
            amount.value !== 1 &&
            ![...proved, ...others].some((other) => compareQuantities(amount, other) !== "other")
        ) {
            whole(`The picture shows ${amount.text}, and no sentence and no page of this video says that`);
        }
    }

    const texts = [say, sayAs ?? "", ...all.map(({ sentences }) => sentences), ...elsewhere];
    const strange = claims.length > 0 ? strangeWords(shots, language, texts) : [];
    open.push(...strange.map((text) => `The picture says "${text}", and no sentence says that`));

    if (scene.spoken) {
        open.push("Code cannot hear your own recording, so listen whether it says these words");
    }

    const differs = heard?.differs ?? false;
    const isCompared = claims.length > 0 && all.length > 0 && faults.length === 0;
    const seen = !isCompared
        ? "nothing"
        : !differs && open.length === 0 && known && isOnPage(say, all, known)
          ? "words"
          : spoken.length > 0 && open.length === 0
            ? "numbers"
            : "nothing";
    return { faults, seen, open: [...new Set(open)], differs };
}

/** Every sentence of it stands on a page as a whole. */
const isOnPage = (say: string, quotes: readonly Quoted[], language: NumberLanguage): boolean =>
    sentencesOf(say).every((clause) =>
        quotes.some(
            ({ passage, language: own, retracted }) =>
                own === language && !retracted && saysSame(clause, passage, language)
        )
    );

export const faultsOf = (input: SentenceInput): Fault[] => checkSentence(input).faults;
