import type { SwearLevel } from "../swears";
import { FIRST_SEC } from "./app-rules";

/** Who may watch the clip, from everybody who can take it to a child. A level says what is hidden; a hand is stronger. */
export const AUDIENCES = ["raw", "grown-ups", "every-app", "with-children"] as const;
export type Audience = (typeof AUDIENCES)[number];

/** Where a word stands in what plays. */
export interface WordPlace {
    level: SwearLevel;
    /** Seconds after the first second that plays. */
    playedSec: number;
}

export interface AudienceLevel {
    id: Audience;
    title: string;
    /** One sentence for the person: what is hidden. */
    about: string;
    hides(word: WordPlace): boolean;
    /** Rude words that no text of the clip shows: the hook, the title, a message of the chat. */
    cleanTexts: readonly SwearLevel[];
    /** A scream is made softer. */
    softens: boolean;
}

export const LEVELS: readonly AudienceLevel[] = [
    {
        id: "raw",
        title: "Raw",
        about: "Nothing is hidden.",
        hides: () => false,
        cleanTexts: [],
        softens: false,
    },
    {
        id: "grown-ups",
        title: "Grown-ups",
        about: "The worst words are hidden.",
        hides: ({ level }) => level === "strong",
        cleanTexts: [],
        softens: false,
    },
    {
        id: "every-app",
        title: "Every app",
        about: `The worst words are hidden, and in the first ${FIRST_SEC} seconds, the hook, the title and the chat every rude word.`,
        hides: ({ level, playedSec }) => level === "strong" || playedSec < FIRST_SEC,
        cleanTexts: ["strong", "mild"],
        softens: false,
    },
    {
        id: "with-children",
        title: "With children",
        about: "Mild words are hidden too, and a scream is softer.",
        hides: () => true,
        cleanTexts: ["strong", "mild"],
        softens: true,
    },
];

export function levelNamed(id: Audience): AudienceLevel {
    const found = LEVELS.find((level) => level.id === id);

    if (!found) {
        throw new Error(`No level ${id}. There are: ${AUDIENCES.join(", ")}`);
    }

    return found;
}

/** The stricter one of two levels: they are listed from the most open one to the strictest. */
export const stricter = (a: Audience, b: Audience): Audience => (AUDIENCES.indexOf(a) >= AUDIENCES.indexOf(b) ? a : b);
