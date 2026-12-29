import { type FactsFile, factsOf } from "./facts";
import { foldChat } from "./words";

export interface Heard {
    atSec: number;
    /** Until when it can be seen, for a thing that stands in the picture. */
    toSec?: number;
    /** The words as they were said or read, for the reason a person sees. */
    text: string;
    where: "said" | "on screen";
}

/** A phrase can spread over this many words. */
const PHRASE_WORDS = 3;
/** Two hits this close to each other are one mention, also a row of them. */
const SAME_SEC = 5;

/** Every place where the voice or the picture says something that matches, the pattern written for folded text. */
export function heardIn(facts: FactsFile, pattern: RegExp): Heard[] {
    const words = factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);
    const said = words.flatMap((word, index): Heard[] => {
        const phrase = words.slice(index, index + PHRASE_WORDS);
        const found = pattern.exec(foldChat(phrase.map((item) => item.text).join(" ")));
        return found && found.index < foldChat(word.text).length
            ? [{ atSec: word.fromSec, text: phrase.map((item) => item.text).join(" "), where: "said" }]
            : [];
    });
    const read = factsOf(facts, "screen-text")
        .filter((line) => pattern.test(foldChat(line.text)))
        .map((line): Heard => ({ atSec: line.atSec, text: line.text, where: "on screen" }));

    return [...said, ...read].sort((a, b) => a.atSec - b.atSec);
}

/** The places grouped into what a person would count: all of a group is one mention. */
export function mentionsOf<T extends Heard>(hits: readonly T[]): T[][] {
    const groups: T[][] = [];

    for (const hit of [...hits].sort((a, b) => a.atSec - b.atSec)) {
        const last = groups.at(-1);
        const previous = last?.at(-1);

        if (last && previous && hit.atSec - previous.atSec < SAME_SEC) {
            last.push(hit);
        } else {
            groups.push([hit]);
        }
    }

    return groups;
}
