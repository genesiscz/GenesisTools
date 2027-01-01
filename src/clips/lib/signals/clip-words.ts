import { foldChat } from "../words";
import list from "./clip-words.json";

/** Nobody writes accents in chat, so "klipnete" is a wish there and only a statement when somebody says it. */
export const ASKED_IN_CHAT: readonly string[] = list.askInChat;

/** The streamer or a viewer asks for a clip; "never" forbids one and always wins. */
export interface ClipAsk {
    kind: "ask" | "never";
    /** The words that say it. */
    text: string;
    /** Where they stand in the list of words. */
    index: number;
    length: number;
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lettersOf = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const isPlain = (word: string) => foldChat(word) === word.toLowerCase();

/** Answers whether a word of the text is this word of a phrase. */
function matcherOf(word: string): (said: string) => boolean {
    const isStem = word.endsWith("*");
    const pattern = new RegExp(`^${literal(isStem ? word.slice(0, -1) : word)}${isStem ? "\\p{L}*" : ""}$`, "u");
    // "klipněte" asks and "klipnete" tells, so a phrase with an accent wants the accent.
    const keepsAccents = !isPlain(word);
    return (said) => pattern.test(lettersOf(keepsAccents ? said : foldChat(said)));
}

/**
 * Finds "klipněte to", "clip that" and "to je na klip" in what was said or written. Each phrase of the list is some
 * words, and a star stands for any ending ("neklip*"). `own` are the phrases that a person added for this streamer.
 */
export function clipAsks(words: readonly string[], own: readonly string[] = []): ClipAsk[] {
    const find = (phrases: readonly string[], kind: ClipAsk["kind"]) =>
        phrases.flatMap((phrase) => {
            const parts = phrase.toLowerCase().split(" ").map(matcherOf);
            return words.flatMap((_, index) =>
                parts.every((fits, i) => index + i < words.length && fits(words[index + i]))
                    ? [{ kind, text: words.slice(index, index + parts.length).join(" "), index, length: parts.length }]
                    : []
            );
        });
    const never = find(list.never, "never");
    const asks = find([...list.ask, ...own], "ask")
        .filter((ask) => !never.some((item) => Math.abs(item.index - ask.index) <= list.neverWithinWords))
        .sort((a, b) => b.length - a.length || a.index - b.index);
    // "clip it" can be found by two phrases of the list; the longer one says it.
    const once: ClipAsk[] = [];

    for (const ask of asks) {
        // Only an ask that stays covers its words; one that was dropped must not take the next one with it.
        if (!once.some((other) => ask.index >= other.index && ask.index < other.index + other.length)) {
            once.push(ask);
        }
    }

    return [...never, ...once].sort((a, b) => a.index - b.index);
}
