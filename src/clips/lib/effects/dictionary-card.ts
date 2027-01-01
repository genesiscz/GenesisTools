import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import {
    all,
    type Condition,
    defineFact,
    type FactCondition,
    type Moment,
    not,
    reaction,
    type Scene,
} from "../conditions";
import { type Notes, readNotes } from "../notes";
import type { ValuesOf } from "../params";
import { readable, spanOf, TEXT, writeText } from "./text-parts";
import { plainWord, wordsOf } from "./words-of";

const CARD_SEC = 2.5;
type Card = Notes["cards"][number];

/** A rare word gets a card with its meaning, for as long as it takes to read it. */
export class DictionaryCard extends ClipEffect<typeof TEXT> {
    readonly id = "dictionary-card";
    readonly title = "Dictionary card";
    readonly about =
        `A rare word gets a card with its meaning. Ask for the words with \`${toolCommand("clips notes")} <movie> --cards\`.`;
    readonly group = "words";
    readonly worth = 0.6;
    readonly needs = ["words"] as const;
    readonly limits = { perClip: { careful: 1, normal: 1, wild: 2 }, apartSec: 6, notWith: [] };
    readonly params = TEXT;
    readonly when: Condition;
    private readonly cards: FactCondition<Card>;

    constructor(cardsOf: (movie: string) => readonly Card[] = (movie) => readNotes(movie).cards) {
        super();
        // Nobody reads a definition while somebody laughs.
        const calm = not(reaction());
        this.cards = defineFact<Card>({
            id: "cards",
            phrase: "a rare word is said whose meaning was written down",
            none: "no meaning of a rare word was written for this clip",
            find: (scene, read) =>
                cardsOf(scene.facts.movie).flatMap((card) => {
                    // One card for each word: at the first time that it is said with nobody laughing over it.
                    const said = wordsOf(scene.facts)
                        .filter((word) => plainWord(word.text) === plainWord(card.word))
                        .map((spoken) => ({
                            fromSec: spoken.fromSec,
                            toSec: spoken.toSec,
                            peakSec: spoken.fromSec,
                            score: 1,
                            sure: spoken.estimated ? 0.7 : 1,
                            say: `few people know the word "${card.word}"`,
                            data: card,
                        }));
                    const quiet = said.find((moment) => calm.check({ ...moment, parts: [] }, scene, read).ok);
                    return (quiet ?? said[0]) ? [quiet ?? said[0]] : [];
                }),
        });
        this.when = all(this.cards, calm);
    }

    build(moment: Moment, own: ValuesOf<typeof TEXT>, scene: Scene): Built | Refused {
        const card = this.cards.of(moment);
        const text = own.text ?? (card ? `${card.word}\n${card.gloss}` : null);

        if (!text) {
            return refuse("no meaning of a word was written for this clip, so write the card yourself");
        }

        const during = spanOf(own.when, readable(moment, text, scene, CARD_SEC));
        const written = writeText({
            scene,
            own,
            text,
            during,
            sizes: [0.05, 0.042],
            wanted: { x: 0.5, y: 0.2 },
            animate: { kind: "slideUp", ms: 250 },
            align: "left",
            insists: own.text !== null,
        });
        return "refused" in written
            ? written
            : {
                  ops: [written.op],
                  does: `Show a dictionary card at ${clockAt(during.fromSec)}`,
                  note: own.text ? undefined : "A model wrote the meaning, so read it before you accept.",
                  ...during,
                  values: { ...written.values, text, when: during },
              };
    }
}

export const dictionaryCard = new DictionaryCard();
