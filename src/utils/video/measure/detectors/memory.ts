import { detector, wordsOf } from "../detector";
import type { Draft } from "../reading";
import { spanOf, wordBasis } from "./shared";

/** Up to four words between two others, all in one part of the sentence. */
const ANY = "(?: [^ /]+){0,4}";

const ENGLISH = (() => {
    const filler =
        "(?: (?:really|quite|even|actually|honestly|exactly|clearly|fully|now|just|ever|anymore|any more|(?:be )?certain i|(?:be )?sure i|right|properly|precisely|specifically|necessarily|for the life of me|seem to|be able to|think i|think i can|know if i|possibly|always|fully))*";
    const cannot =
        "(?:dont|didnt|cant|cannot|couldnt|wont|can not|do not|did not|could not|will not|(?:m|am|was|wasnt|im) (?:not |un)?able to|never could|never can|no longer)";
    const remember =
        "(?:remember|recall|recollect|bring (?:it|that|him|her|them) to mind|place (?:him|her|it|them|that|the))";
    return [
        // Without "I" only where a part of a sentence begins: "my mother couldn't remember" is not the speaker.
        `(?:(?<=^|/ )|i(?: (?:really|honestly|just|still|also|actually|simply|genuinely|truly))* )${cannot}${filler} ${remember}`,
        "i(?: have|ve| had|d)? (?:no|hardly any|barely any|zero) (?:memory|recollection)",
        "(?:no|any) (?:memory|recollection) of",
        "i(?: have|ve|d| had)?(?: just| completely| totally| clean| almost| since| already| actually| honestly| kind of| sort of)* (?:forgot|forgotten|forget)",
        "i (?:keep|kept) forgetting",
        "i(?: always| often| constantly) forget",
        "(?:slipped|slips|escapes|escaped) (?:my mind|me)",
        "(?:gone|went|gone right|went right|gone clean|went clean|gone straight) out of my (?:head|mind)",
        "my (?:mind|memory) ?(?:s|is|was|went|goes|has gone|just went)?(?: a| completely| totally)? blank",
        "i(?:m| am| was)? draw(?:ing|n)? a blank|i drew a blank",
        "on the tip of my tongue",
        "my memory(?:s| is| was)(?: a bit| pretty| really| very)? (?:hazy|foggy|fuzzy|gone|patchy)",
    ];
})();

/** The form of the verb says "I", so no word for it is needed. */
const CZECH = [
    "nepamatuj[iu]",
    "nevzpomínám|nevzpomenu",
    "nevybavuj[iu]|nevybavím|nevybavuje se mi|nevybavilo se mi",
    `(?:nemůžu|nemohu|nedokážu|neumím|nedovedu)${ANY} (?:vzpomenout|vybavit)`,
    `(?:nemohla?|nedokázala?|neuměla?) jsem${ANY} (?:vzpomenout|vybavit)`,
    `jsem${ANY} (?:nemohla?|nedokázala?|neuměla?)${ANY} (?:vzpomenout|vybavit)`,
    "(?:nepamatovala?|nevzpomněla?|nevybavila?) jsem",
    `jsem${ANY} (?:nepamatovala?|nevzpomněla?|nevybavila?)`,
    `zapomněla? jsem|(?:jsem|já)${ANY} zapomněla?`,
    "zapomínám",
    "(?:vypadlo|vypadl|vypadla|vyletělo|vyletěl|vyletěla|vyklouzlo) mi|(?:mi|mně)(?: to| úplně| nějak)* (?:vypadlo|vyletělo|vyklouzlo)",
    "mám(?: v tom| tam| úplné)* okno",
];

const SLOVAK = [
    "nepamätám",
    "nespomínam|nespomeniem",
    "nevybavujem|nevybavím|nevybavuje sa mi|nevybavilo sa mi",
    `(?:neviem|nemôžem|nedokážem)${ANY} (?:spomenúť|vybaviť)`,
    `(?:nevedela?|nemohol|nemohla|nedokázala?) som${ANY} (?:spomenúť|vybaviť)`,
    `som${ANY} (?:nevedela?|nemohol|nemohla|nedokázala?)${ANY} (?:spomenúť|vybaviť)`,
    "(?:nepamätala?|nespomenula?|nevybavila?) som",
    `som${ANY} (?:nepamätala?|nespomenula?|nevybavila?)`,
    `(?:zabudol|zabudla) som|(?:som|ja)${ANY} (?:zabudol|zabudla)`,
    "zabúdam",
    "(?:vypadlo|vypadol|vypadla|vyletelo|vyfučalo|vykĺzlo|vyšlo) mi|(?:mi|mne)(?: to| úplne| nejako)* (?:vypadlo|vyletelo|vyfučalo|vykĺzlo)",
    "mám(?: v tom| tam| úplné)* okno",
];

/** "It is not that I do not remember", "if I forgot", "before I forget": nothing is forgotten. */
const NOT_SAID = [
    "not that(?: i)? |not because(?: i)? ",
    "(?:if|unless|suppose|supposing|imagine|before|in case|lest|whenever|pretend|say) ",
    "by ",
    "(?:ne že|ne že by|kdyby|kdybych|aby|abych|jestli|pokud|než)(?: si| to| se)? ",
    "(?:nie že|nie že by|keby|aby|ak|než|pokiaľ)(?: si| to| sa)? ",
];

/** A transcript writes marks as it likes, so "don't" stands here as "dont"; a slash ends a part of a sentence. */
const SAYS = new RegExp(
    `(?<![^ ])(?<!(?<![^ ])(?:${NOT_SAID.join("|")}))(?:${[...ENGLISH, ...CZECH, ...SLOVAK].join("|")})(?![^ /])`,
    "gu"
);

const bare = (text: string): string =>
    text
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, "");

export const memory = detector({
    id: "memory",
    title: "Says that something is not remembered",
    version: 3,
    group: "words",
    about: "speaker",
    science: "memory-gaps",
    needs: { words: { read: "words", heard: false } },
    params: {},
    say: () =>
        'the speaker says with a verb of memory that something is gone, such as "I can\'t recall" or "nepamatuju si", by rules for English, Czech and Slovak; "I have no idea" does not count, because it need not be memory',
    read({ words }, _own, { of }) {
        const mine = wordsOf(words, of)
            .map((word) => ({ ...word, bare: bare(word.text) }))
            .filter((word) => word.bare !== "")
            .sort((a, b) => a.fromSec - b.fromSec);
        const text = mine.map((word) => word.bare + (/[.,;:?!…]["'”“)]*$/u.test(word.text) ? "/" : "")).join(" ");
        const wordAt = (place: number): number => text.slice(0, place).split(" ").length - 1;
        const found = [...text.matchAll(SAYS)].map((match): Draft => {
            const said = mine.slice(wordAt(match.index), wordAt(match.index + match[0].length) + 1);
            return {
                quantity: "memory",
                of,
                when: { ...spanOf(said[0].fromSec, said[said.length - 1].toSec), peakSec: said[0].fromSec },
                shape: { kind: "event" },
                outcome: {
                    state: "measured",
                    value: 1,
                    error: { unknown: "found by a list of phrases, which misses other ways to say it" },
                },
                against: null,
                basis: wordBasis(said.length),
                assumes: [],
                quote: said.map((word) => word.text).join(" "),
                say: "says that something is not remembered",
            };
        });
        return { found, windows: mine.length };
    },
});
