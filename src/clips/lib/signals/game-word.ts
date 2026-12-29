import { foldText, isWritten } from "../screen-words";
import { screenLines } from "./screen-lines";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

interface OverWord {
    text: string;
    score: number;
    say: string;
    /** The categories of the only games that write it. */
    only?: RegExp;
}

/** What games write in large letters when something ends. A game with words of its own has a pack (games/). */
export const OVER_WORDS: readonly OverWord[] = [
    { text: "WASTED", score: 0.7, say: "he died", only: /grand theft auto|\bgta\b/i },
    { text: "YOU DIED", score: 0.7, say: "he died" },
    { text: "GAME OVER", score: 0.8, say: "the game is over" },
    { text: "DEFEAT", score: 0.6, say: "he lost" },
    { text: "VICTORY", score: 0.7, say: "he won" },
    { text: "YOU WIN", score: 0.7, say: "he won" },
    { text: "WINNER", score: 0.6, say: "somebody won" },
    { text: "ELIMINATED", score: 0.5, say: "somebody is out" },
    { text: "MISSION FAILED", score: 0.6, say: "the mission failed" },
    { text: "MISSION PASSED", score: 0.5, say: "the mission is done" },
    { text: "ACHIEVEMENT UNLOCKED", score: 0.4, say: "he got an achievement" },
    { text: "NEW RECORD", score: 0.6, say: "a new record" },
];
/** A line may say a little more ("Game Over!"), but a sentence that holds the word is a subtitle. */
const MOST_LETTERS_MORE = 6;
/** Small letters are a menu; a game shouts. */
const LEAST_HEIGHT = 0.045;

/** While these are on no game of his is, and "victory" stands in a film or on a machine. */
const NO_GAME = /just chatting|talk shows|slots|casino|gambl|music|\bart\b|\birl\b|watch part|cooking|special events/i;

/** The word of a game that a line says, with at most a few letters more. */
const ruleOf = (line: string): OverWord | undefined => {
    const read = foldText(line);
    return OVER_WORDS.find((item) => {
        const wanted = foldText(item.text);
        const holds = read.includes(wanted) && read.length <= wanted.length + MOST_LETTERS_MORE;
        return holds || isWritten(line, item.text);
    });
};

/** What was on, by the site; a category holds for a stretch of the recording. */
export interface Category {
    category: string;
    fromSec: number;
    toSec: number;
}

/** The game writes that something is over: dead, lost, won. */
export class GameWordSignal extends ClipSignal {
    readonly id = "game-word";
    readonly title = "Words of the game";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["screen"] as const;
    override readonly weight = 5;
    readonly words = {
        noun: "word of the game",
        phrase: "the game writes that it is over",
        none: "the game writes nothing large",
    };

    override readonly after = ["watching", "gambling"] as const;

    /** Without the categories of the recording every word counts. */
    constructor(private readonly categories: readonly Category[] | null = null) {
        super();
    }

    /** The words of a game count only while that game is on. */
    private isOn({ only }: OverWord, atSec: number): boolean {
        const now = this.categories?.filter(({ fromSec, toSec }) => atSec >= fromSec && atSec < toSec) ?? [];
        return now.length === 0 || now.some(({ category }) => (only ? only.test(category) : !NO_GAME.test(category)));
    }

    measure({ picture, of }: SignalInput): SignalSpan[] {
        const busy = this.after.flatMap((id) => of(id));
        const isBusy = (atSec: number) => busy.some(({ fromSec, toSec }) => atSec >= fromSec && atSec <= toSec);
        return picture
            ? screenLines(picture).flatMap(({ texts, box, fromSec, toSec, readings }) => {
                  const found = texts.flatMap((text) => {
                      const rule = ruleOf(text);
                      return rule ? [{ rule, text }] : [];
                  })[0];

                  if (!found) {
                      return [];
                  }

                  const { rule, text } = found;
                  return box.height >= LEAST_HEIGHT && this.isOn(rule, fromSec) && !isBusy(fromSec)
                      ? [
                            {
                                fromSec,
                                toSec: Math.max(toSec, fromSec + 1),
                                peakSec: fromSec,
                                score: rule.score,
                                sure: readings > 1 || foldText(text).includes(foldText(rule.text)) ? 0.85 : 0.55,
                                say: `the game writes "${text.trim()}": ${rule.say}`,
                            },
                        ]
                      : [];
              })
            : [];
    }
}
