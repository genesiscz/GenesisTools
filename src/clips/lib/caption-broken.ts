/**
 * Words that automatic captions broke: they lose letters ("č se stalo", "mikes j ho"). It needs no dictionary of Czech
 * or Slovak, because the short words of both are a small closed set and every other word has a vowel or a syllabic r
 * or l. A longer word that lost a letter and still has a vowel ("taz") is not found.
 */

/** Czech and Slovak words of one letter that is no vowel. Every other lone consonant is what is left of a word. */
const ONE_LETTER = new Set(["k", "s", "v", "z", "a", "i", "o", "u", "á", "é", "e"]);
/** Every word of two letters in Czech and Slovak, and the English ones that streamers say. */
const TWO_LETTERS = new Set(
    (
        "aj ak al an as až ač ať ba be bo by bý co či čo čí da dá de do ej ex fa ha há he hé hi ho hó hů id ig im " +
        "iq ja já je jé jí ji ju ke ko ku ky ma má me mé mě mi mí mu my mý na ná ne né ně ni ní no nó oh ob od ok " +
        "op os ou pa pá po pí se sé si so su sú ta tá te té tě ti tí to tó tu tú ty tý už uf úd ve vi ví vo vy vý " +
        "za zá ze že že " +
        "jo eh ah uh au aa ee oj am um mm em óu aj ej uš já " +
        "am at by go he hi if in is it me my of on or so to up us we ez gg pc tv xd ok lp rp vs dj pr dm ex mc op pm"
    ).split(" ")
);
// "ky" is a word nowhere, and it is what captions leave of "jsi-ky" or "taky".
TWO_LETTERS.delete("ky");
/** Without a vowel and still a word, an interjection or a short form that people write. */
const NO_VOWEL_WORDS = new Set(
    (
        "hm mhm hmm pst psst brr br ch pf pff tss tsss kč km kg cm mm ml gb mb kb hz fps gps tv pc gg wp dk xd " +
        "vs vč př tzn tzv atd mj čj sv dr mr ms nr rpg xp hp mp ult cd dvd xl xxl bjp mma ufc gta " +
        "ps wtf omg pls thx bro rip"
    ).split(" ")
);
const VOWEL = /[aeiouyáéěíóúůýäôöü]/iu;
/** An r or l between consonants, or at the end after one, is the middle of a syllable: "krk", "vlk", "bratr". */
const SYLLABIC = /(?:[bcčdďfghjkmnňpqstťvwxzžš][rlŕĺ]|[rl][rl])(?:$|[^aeiouyáéěíóúůýäôöü])|^[rl][bcčdfghjkmnpstvzžš]/iu;
const PREPOSITION = new Set(["k", "s", "v", "z"]);
/** A preposition never stands before these. */
const AFTER_NOTHING = new Set(["a", "i", "o", "u"]);
const REPEATED = /(\p{L})\1\1/u;

const bare = (word: string) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

function isBroken(word: string, before: string, next: string): boolean {
    const own = bare(word);
    const low = own.toLocaleLowerCase("cs");

    // Numbers, hidden words, names in capitals and laughter are no words to judge.
    if (own.length === 0 || /[\p{N}•*[\]]/u.test(word) || REPEATED.test(low) || /^[hm]{2,}$/u.test(low)) {
        return false;
    }

    if (own.length > 1 && own === own.toLocaleUpperCase("cs")) {
        return false;
    }

    if (own.length === 1) {
        // A capital alone is a letter that somebody spells, or a key of a game.
        if (own !== low) {
            return false;
        }

        if (PREPOSITION.has(low)) {
            return AFTER_NOTHING.has(bare(next).toLocaleLowerCase("cs"));
        }

        // "3 h", "5 m": a unit.
        return !ONE_LETTER.has(low) && /^\p{L}$/u.test(own) && !/\d$/u.test(bare(before));
    }

    if (own.length === 2 && /^\p{L}+$/u.test(own)) {
        return !TWO_LETTERS.has(low) && !NO_VOWEL_WORDS.has(low);
    }

    return !VOWEL.test(low) && !SYLLABIC.test(low) && !NO_VOWEL_WORDS.has(low) && /^\p{L}+$/u.test(own);
}

/** The places of the broken words in what was said, word by word. */
export function brokenWords(words: readonly string[]): number[] {
    return words.flatMap((word, index) =>
        isBroken(word, words[index - 1] ?? "", words[index + 1] ?? "") ? [index] : []
    );
}

/** The stretch that is judged, and what of it may be broken before the captions are not drawn by themselves. */
const STRETCH_WORDS = 60;
const MOST_BROKEN = 3;

export interface BrokenStretch {
    broken: number;
    of: number;
}

/** The worst stretch of the words, when it is too broken; else null. */
export function brokenStretch(words: readonly string[]): BrokenStretch | null {
    const places = brokenWords(words);
    const of = Math.min(STRETCH_WORDS, words.length);
    let worst = 0;

    for (const [at, place] of places.entries()) {
        const inside = places.slice(at).filter((other) => other < place + STRETCH_WORDS).length;
        worst = Math.max(worst, inside);
    }

    return worst > MOST_BROKEN ? { broken: worst, of } : null;
}
