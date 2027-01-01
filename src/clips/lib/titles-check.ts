import { z } from "zod";
import { foldChat } from "./words";

export const HOOK_MAX_WORDS = 6;
export const HOOK_COUNT = 3;
export const TITLE_MAX_CHARS = 60;

/** What the model must answer. The limits are checked by code, not by the schema, so a wrong part can be left out. */
export const answerSchema = z.object({
    hooks: z.array(z.object({ text: z.string(), lines: z.array(z.number().int()) })),
    title: z.object({ text: z.string(), lines: z.array(z.number().int()) }),
});
export type Answer = z.infer<typeof answerSchema>;

export interface SpokenLine {
    n: number;
    fromSec: number;
    toSec: number;
    text: string;
}

export const textLineSchema = z.object({
    text: z.string(),
    /** The numbers of the lines that prove the text. */
    lines: z.array(z.number().int()),
    fromSec: z.number().nonnegative(),
    toSec: z.number().nonnegative(),
    /** Names written in the text that no line of the clip holds. The model can have repaired them wrongly. */
    unheardNames: z.array(z.string()),
});
export type TextLine = z.infer<typeof textLineSchema>;

export interface Checked {
    hooks: TextLine[];
    title: TextLine | null;
    leftOut: Array<{ text: string; why: string }>;
}

export interface CheckContext {
    lines: readonly SpokenLine[];
    streamer: string | null;
    /** A word that may not stand in a text, such as the name of a viewer. */
    isForbidden(text: string): boolean;
}

const lettersOf = (word: string) => foldChat(word).replace(/[^\p{L}\p{N}]/gu, "");
const SENTENCE_END = /[.!?…:]["“”'»)]*$/u;
const CAPITAL = /^[^\p{L}]*\p{Lu}/u;
/** A Czech or Slovak ending may add this many letters to a name that was heard. */
const MAX_ENDING = 2;

/** Whether a line holds this name, also with another ending. */
function heard(name: string, words: readonly string[]): boolean {
    const stem = name.slice(0, Math.max(3, name.length - MAX_ENDING));
    return words.some((word) => word.startsWith(stem) && Math.abs(word.length - name.length) <= MAX_ENDING);
}

/**
 * Capitalised words that no line holds. The first word of a sentence is a capital anyway, so it counts only when a
 * second capitalised word follows it, which is how a first and a family name stand.
 */
export function unheardNames(text: string, context: CheckContext): string[] {
    const known = [...context.lines.map((line) => line.text), context.streamer ?? ""]
        .join(" ")
        .split(/\s+/u)
        .map(lettersOf)
        .filter(Boolean);
    const words = text.split(/\s+/u).filter(Boolean);
    const found = words.filter((word, index) => {
        const starts = index === 0 || SENTENCE_END.test(words[index - 1]);
        const name = lettersOf(word);
        return (
            CAPITAL.test(word) &&
            name.length >= 3 &&
            (!starts || CAPITAL.test(words[index + 1] ?? "")) &&
            !heard(name, known)
        );
    });
    return found.map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
}

function problemOf(
    kind: "hook" | "title",
    text: string,
    lines: readonly number[],
    context: CheckContext
): string | null {
    const words = text.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

    if (words === 0) {
        return "it is empty";
    }

    if (kind === "hook" && words > HOOK_MAX_WORDS) {
        return `it has ${words} words, at most ${HOOK_MAX_WORDS} are allowed`;
    }

    if (kind === "title" && [...text].length > TITLE_MAX_CHARS) {
        return `it has ${[...text].length} characters, at most ${TITLE_MAX_CHARS} are allowed`;
    }

    if (lines.length === 0) {
        return "it names no line that proves it";
    }

    const outside = lines.filter((n) => !context.lines.some((line) => line.n === n));

    if (outside.length > 0) {
        return `line ${outside.join(", ")} is not in the clip`;
    }

    if (/[[\]]/u.test(text)) {
        return "it holds a marker in square brackets";
    }

    return context.isForbidden(text) ? "it holds a name that must not be shown" : null;
}

function textLine(text: string, lines: readonly number[], context: CheckContext): TextLine {
    const used = context.lines.filter((line) => lines.includes(line.n));
    return {
        text,
        lines: [...lines].sort((a, b) => a - b),
        fromSec: Math.min(...used.map((line) => line.fromSec)),
        toSec: Math.max(...used.map((line) => line.toSec)),
        unheardNames: unheardNames(text, context),
    };
}

/** The parts of an answer that hold, and why the others do not. */
export function checkAnswer(answer: Answer, context: CheckContext): Checked {
    const leftOut: Checked["leftOut"] = [];
    const take = (kind: "hook" | "title", item: Answer["title"]) => {
        const text = item.text.trim().replace(/\s+/gu, " ");
        const why = problemOf(kind, text, item.lines, context);

        if (why) {
            leftOut.push({ text, why: `the ${kind}: ${why}` });
            return null;
        }

        return textLine(text, item.lines, context);
    };
    const hooks = answer.hooks
        .map((hook) => take("hook", hook))
        .filter((hook): hook is TextLine => hook !== null)
        .filter((hook, index, all) => all.findIndex((other) => foldChat(other.text) === foldChat(hook.text)) === index)
        .slice(0, HOOK_COUNT);

    if (hooks.length < HOOK_COUNT && leftOut.length === 0) {
        leftOut.push({ text: "", why: `${HOOK_COUNT} different hooks were asked, ${hooks.length} came` });
    }

    return { hooks, title: take("title", answer.title), leftOut };
}
