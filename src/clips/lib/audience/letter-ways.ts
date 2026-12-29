import { maskedWord } from "../swears";

/** What is read instead of a word in the captions and in every text of the clip. A new way is a row here. */
export interface LetterWay {
    id: string;
    title: string;
    /** How the word "word" looks with it, for a key. */
    example: string;
    /** Controls that say something only with it. */
    uses?: readonly string[];
    write(word: string, wish: LetterWish): string;
}

export interface LetterWish {
    /** The emoji, or the other word. Null: the usual one. */
    instead: string | null;
    language: string | null;
}

const LETTERS = /[\p{L}\p{M}]+/gu;
const SIGNS = "#@!%";
const MOST_MARKS = 4;

const marks = (letters: string, most = MOST_MARKS) => Math.min(most, Array.from(letters).length);
/** The word without its letters keeps the comma behind it. */
const replaced = (word: string, by: string) => {
    let isFirst = true;
    const text = word.replace(LETTERS, () => {
        const now = isFirst ? by : "";
        isFirst = false;
        return now;
    });
    return isFirst ? by : text;
};

export const LETTER_WAYS: readonly LetterWay[] = [
    { id: "dots", title: "Dots", example: "w•••", write: maskedWord },
    {
        id: "stars",
        title: "Stars",
        example: "w***",
        write: (word) =>
            word.replace(LETTERS, (letters) => {
                const [first, ...rest] = Array.from(letters);
                return first + "*".repeat(marks(rest.join("")));
            }),
    },
    {
        id: "signs",
        title: "Signs",
        example: SIGNS,
        write: (word) => word.replace(LETTERS, (letters) => SIGNS.slice(0, Math.max(3, marks(letters)))),
    },
    {
        id: "bar",
        title: "Bar",
        example: "████",
        // A block is as wide as two letters, and a longer bar would run over the word beside it.
        write: (word) => word.replace(LETTERS, (letters) => "█".repeat(Math.max(3, marks(letters)))),
    },
    {
        ...{ id: "emoji", title: "Emoji", example: "🤬", uses: ["instead"] },
        write: (word, { instead }) => replaced(word, instead ?? "🤬"),
    },
    {
        id: "word",
        title: "Another word",
        example: "beep",
        uses: ["instead"],
        write: (word, { instead, language }) =>
            replaced(word, instead ?? (language === "cs" || language === "sk" ? "píp" : "beep")),
    },
];

export const letterWay = (id: string): LetterWay => LETTER_WAYS.find((way) => way.id === id) ?? LETTER_WAYS[0];
