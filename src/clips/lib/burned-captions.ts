import type { FactOf, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { middleOf } from "./layout";
import { foldChat } from "./words";

const LOW = 0.55;
const MIN_LETTERS = 4;
/** Three different lines at three moments: one word on a sign or in a game's menu is a chance hit. */
const MIN_LINES = 3;
const HEARD_NEAR_SEC = 2;
/** A time that was spread over a sentence can be this far from the voice. */
const ESTIMATED_NEAR_SEC = 5;

const lettersOf = (text: string) =>
    foldChat(text)
        .split(/[^\p{L}]+/u)
        .filter((token) => token.length >= MIN_LETTERS);

/** The lines of captions that the source carries in its picture: text low in it that changes with what is said. */
export function burnedCaptions(facts: FactsFile): FactOf<"screen-text">[] {
    const said = factsOf(facts, "word").map((word) => ({
        near: word.estimated ? ESTIMATED_NEAR_SEC : HEARD_NEAR_SEC,
        atSec: word.fromSec,
        letters: lettersOf(word.text),
    }));
    const lines = factsOf(facts, "screen-text").filter((line) => {
        const read = middleOf(line.box).y > LOW ? lettersOf(line.text) : [];
        return said.some(
            (word) =>
                Math.abs(word.atSec - line.atSec) < word.near && word.letters.some((letters) => read.includes(letters))
        );
    });
    const texts = new Set(lines.map((line) => foldChat(line.text).trim()));
    const moments = new Set(lines.map((line) => Math.round(line.atSec)));
    return texts.size >= MIN_LINES && moments.size >= MIN_LINES ? lines : [];
}
