import { levenshteinDistance } from "@genesiscz/utils/fuzzy-match";
import { brokenWords } from "./caption-broken";
import { bare } from "./said-pairs";
import { foldChat } from "./words";

/**
 * The captions of a site lose letters ("č se stalo"), and the model of this Mac invents words ("policáď"). Where the two
 * hear the same sentence, the whole words of the site stay and only its broken ones come from the model.
 */

/** Leaving a word out costs a little more than half of a word that fits badly. */
const SKIP_COST = 0.55;
/** Two words are the same word, heard a little differently. */
const ALIKE = 0.5;
/** The two have to agree on so much of the words, or they do not say the same thing. */
const LEAST_ALIKE = 0.5;
/** A word of three letters that still has a vowel can have lost two ("taz" is "teraz"). A longer one is left as it is. */
const SHORT = 3;
const MOST_LOST = 2;

const plain = (word: string) => foldChat(bare(word));

function distance(a: string, b: string): number {
    return levenshteinDistance(a, b) / Math.max(1, a.length, b.length);
}

/** Whether `short` is `long` with letters missing. */
function isLeftOf(short: string, long: string): boolean {
    let at = 0;

    for (const letter of long) {
        at += letter === short[at] ? 1 : 0;
    }

    return short.length > 0 && short.length < long.length && at === short.length;
}

function costOf(site: string, heard: string): number {
    const apart = distance(site, heard);
    return isLeftOf(site, heard) ? apart / 2 : apart;
}

/** For each word of the site the place of the word that the model heard there, or null. */
function aligned(site: readonly string[], heard: readonly string[]): (number | null)[] {
    const width = heard.length + 1;
    const costs = new Float64Array((site.length + 1) * width);

    for (let i = 0; i <= site.length; i++) {
        for (let j = 0; j <= heard.length; j++) {
            if (i === 0 || j === 0) {
                costs[i * width + j] = (i + j) * SKIP_COST;
                continue;
            }

            costs[i * width + j] = Math.min(
                costs[(i - 1) * width + j - 1] + costOf(site[i - 1], heard[j - 1]),
                costs[(i - 1) * width + j] + SKIP_COST,
                costs[i * width + j - 1] + SKIP_COST
            );
        }
    }

    const places: (number | null)[] = site.map(() => null);
    let [i, j] = [site.length, heard.length];

    while (i > 0 && j > 0) {
        const cost = costs[i * width + j];

        if (cost === costs[(i - 1) * width + j - 1] + costOf(site[i - 1], heard[j - 1])) {
            places[--i] = --j;
        } else if (cost === costs[(i - 1) * width + j] + SKIP_COST) {
            i--;
        } else {
            j--;
        }
    }

    return places;
}

/** The word of the model with the capital and the marks that the site wrote around its own. */
function written(heard: string, site: string): string {
    const own = bare(site);
    const word = bare(heard);
    const isCapital = own !== own.toLocaleLowerCase("cs");
    const cased = isCapital ? word[0].toLocaleUpperCase("cs") + word.slice(1) : word.toLocaleLowerCase("cs");
    return site.replace(own, () => cased);
}

/** A word with a vowel that still lost letters inside: "taz" for "teraz". */
const lostInside = (site: string, heard: string) =>
    site.length === SHORT &&
    heard.length - site.length <= MOST_LOST &&
    site[0] === heard[0] &&
    site.at(-1) === heard.at(-1) &&
    isLeftOf(site, heard);

/**
 * The words of the site with the broken ones repaired, one for each; null for a leftover that the model did not hear as
 * a word. Null as a whole when the two do not say the same.
 */
export function mendedWords(site: readonly string[], heard: readonly string[]): (string | null)[] | null {
    const [sitePlain, heardPlain] = [site.map(plain), heard.map(plain)];
    const places = aligned(sitePlain, heardPlain);
    const alike = places.filter((place, i) => place !== null && costOf(sitePlain[i], heardPlain[place]) <= ALIKE);

    if (alike.length < LEAST_ALIKE * site.length) {
        return null;
    }

    const broken = new Set(brokenWords(site));
    const counts = new Map<string, number>();

    for (const word of [...sitePlain, ...heardPlain]) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
    }

    // A word that stands there twice is a word, and one of which the site kept half. Another long one can be invented.
    const isKnown = (word: string, left: string) =>
        word.length <= SHORT || (counts.get(word) ?? 0) > 1 || left.length * 2 >= word.length;
    const isRepair = (i: number, own: string, other: string) =>
        broken.has(i) ? isLeftOf(own, other) && isKnown(other, own) : lostInside(own, other) && counts.get(own) === 1;
    return site.map((word, i) => {
        const place = places[i];

        if (place !== null && isRepair(i, sitePlain[i], heardPlain[place])) {
            return written(heard[place], word);
        }

        return broken.has(i) ? null : word;
    });
}
