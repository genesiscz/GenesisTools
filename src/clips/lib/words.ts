import words from "./words.json";

export const REACTION_KINDS = ["laugh", "shock", "hype", "clip"] as const;
export type ReactionKind = (typeof REACTION_KINDS)[number];

export interface WordMatcher {
    /** Whether a program writes under this name. Kick puts an "@" in front of some of them. */
    isBot(name: string): boolean;
    /** The kinds of reaction a chat line shows. */
    kindsOf(text: string, emotes: readonly string[]): ReactionKind[];
}

/** Lower case without diacritics, so one list covers both spellings of a Czech or Slovak word. */
export function foldChat(text: string): string {
    return text
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase();
}

/**
 * The lists of every language and, beside them, what this streamer's memory adds (`laugh`, `shock`, `hype`, `clip`).
 * `never`: the words that a person switched off.
 */
export function wordMatcher(extra: Record<string, string[]> = {}, never: readonly string[] = []): WordMatcher {
    const off = new Set(never.map(foldChat));
    const lists = Object.values(words.lists);
    const tokens = REACTION_KINDS.map((kind) => {
        // Switched off words are literal text, so they are taken out before the escape for the pattern.
        const own = (extra[kind] ?? [])
            .map(foldChat)
            .filter((word) => !off.has(word))
            .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        const sources = [...lists.flatMap((list) => list[kind]).map(foldChat), ...own];
        return {
            kind,
            pattern: new RegExp(`^(?:${sources.join("|")})$`, "u"),
            // A reaction of several words, such as "ty vole", is in no single one of them.
            phrase: new RegExp(
                `(?:^| )(?:${sources.filter((source) => source.includes(" ") && !off.has(source)).join("|") || "(?!)"})(?= |$)`,
                "u"
            ),
        };
    });
    const phrases = lists
        .flatMap((list) => list.clipPhrases)
        .map(foldChat)
        .filter((phrase) => !off.has(phrase));

    const bots = new Set(words.bots);

    return {
        isBot: (name) => bots.has(name.replace(/^@/, "").toLowerCase()),
        kindsOf(text, emotes) {
            const folded = foldChat(text);
            const bare = (part: string) =>
                part.replace(/^[^\p{L}\p{N}\p{Emoji_Presentation}]+|[^\p{L}\p{N}\p{Emoji_Presentation}]+$/gu, "");
            const said = folded.split(/\s+/).map(bare).filter(Boolean);
            const parts = [...said, ...emotes.map(foldChat).map(bare)].filter((part) => part !== "" && !off.has(part));
            const sentence = said.join(" ");
            const found = new Set<ReactionKind>();

            for (const { kind, pattern, phrase } of tokens) {
                if (parts.some((part) => pattern.test(part)) || phrase.test(sentence)) {
                    found.add(kind);
                }
            }

            if (phrases.some((phrase) => folded.includes(phrase))) {
                found.add("clip");
            }

            return [...found];
        },
    };
}
