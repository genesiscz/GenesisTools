import swears from "./swears.json";

export type SwearLevel = "strong" | "mild";

const LEVELS: readonly SwearLevel[] = ["strong", "mild"];
/** Czech and Slovak stand side by side in one stream, so the lists of all languages count for every clip. */
const PATTERNS = LEVELS.map((level) => ({
    level,
    pattern: new RegExp(
        `^(?:${Object.values(swears)
            .flatMap((list) => list[level])
            .join("|")})$`,
        "u"
    ),
}));

/** A slur can get a channel banned, which no rude word does: the lists have them apart. */
const SLUR = new RegExp(
    `^(?:${Object.values(swears)
        .flatMap((list) => ("slur" in list ? list.slur : []))
        .join("|")})$`,
    "u"
);

export const isSlur = (word: string, never: readonly string[] = []): boolean =>
    SLUR.test(bare(word)) && !never.some((item) => bare(item) === bare(word));

/** A word as the lists have it: small letters, and nothing around it. */
export const bare = (word: string) =>
    word
        .normalize("NFC")
        .toLowerCase()
        .replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");

/**
 * How rude one word is, or undefined. What a person said about a word goes before the lists: `own` are always strong,
 * and `never` are no rude words for him.
 */
export function swearLevel(
    word: string,
    own: readonly string[] = [],
    never: readonly string[] = []
): SwearLevel | undefined {
    const text = bare(word);

    if (!text || never.some((item) => bare(item) === text)) {
        return undefined;
    }

    if (own.some((item) => bare(item) === text)) {
        return "strong";
    }

    return PATTERNS.find(({ pattern }) => pattern.test(text))?.level;
}

/** The word as a caption may show it: its first letter and dots, so that nobody reads what nobody hears. */
export function maskedWord(word: string): string {
    return word.replace(
        /(\p{L})(\p{L}+)/gu,
        (_, first: string, rest: string) => first + "•".repeat(Math.min(4, rest.length))
    );
}
