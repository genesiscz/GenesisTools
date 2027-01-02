/**
 * fable-replace — WHAT OF A TEXT IS NOT CODE. A delimiter, a quote or an indentation inside of a string or a comment means
 * something else than one in the code. Every reader that counts or compares characters asks here, so a comment that holds a
 * backtick or a string that holds a `)` is read the same way everywhere.
 */

import { scanComments } from "./comments";
import { maskPhp } from "./move-imports-php";
import { importLanguage } from "./move-imports-shared";
import { maskSwift } from "./move-imports-swift";
import { maskNonCode } from "./move-imports-ts";

export interface LiteralSpan {
    /** Of a string: its content, without the quotes. Of a comment: all of it. */
    start: number;
    end: number;
    kind: "string" | "line-comment" | "comment";
}

/** The text with comments and string contents blanked, offsets kept; null for a language without a scanner. */
export const codeMask = (text: string, file: string): string | null => {
    switch (importLanguage(file)) {
        case "ts":
            return maskNonCode(text);
        case "swift":
            return maskSwift(text);
        case "php":
            return maskPhp(text);
        default:
            return null;
    }
};

const typeScriptSpans = (text: string): LiteralSpan[] => {
    const literals: { start: number; end: number }[] = [];
    const comments = scanComments(text, literals, { apostrophes: true }).map(
        (one): LiteralSpan => ({
            start: one.start,
            end: one.end,
            kind: one.type === "line" ? "line-comment" : "comment",
        })
    );
    const strings: LiteralSpan[] = [];
    // The body of a template literal comes one character at a time, and its line ends do not come at all.
    for (const literal of literals) {
        let { start } = literal;
        let { end } = literal;
        while (text[start - 1] === "\n") {
            start -= 1;
        }

        while (text[end] === "\n") {
            end += 1;
        }

        const last = strings.at(-1);
        if (last !== undefined && start <= last.end) {
            last.end = end;
        } else {
            strings.push({ start, end, kind: "string" });
        }
    }

    // A quoted string ends in its line. One that does not is an apostrophe in the text of a JSX element, read as a quote.
    for (const span of strings) {
        const quote = text[span.start - 1];
        const newline = text.indexOf("\n", span.start);
        if ((quote === '"' || quote === "'") && newline !== -1 && newline < span.end && text[newline - 1] !== "\\") {
            span.end = newline;
        }
    }

    return [...comments, ...strings];
};

/** The runs that a mask blanked, and what each one was. */
const maskedSpans = (text: string, mask: string): LiteralSpan[] => {
    const spans: LiteralSpan[] = [];
    const blank = (at: number): boolean => mask[at] === " " || mask[at] === "\n";
    let at = 0;
    while (at < text.length) {
        if (!blank(at)) {
            at += 1;
            continue;
        }

        let end = at;
        let first = -1;
        while (end < text.length && blank(end)) {
            if (first === -1 && mask[end] !== text[end]) {
                first = end;
            }

            end += 1;
        }

        if (first !== -1) {
            const before = text.slice(0, first).trimEnd().at(-1);
            const head = text.slice(first, first + 2);
            const quoted = before === '"' || before === "'";
            const line = head === "//" || head.startsWith("#");
            const kind = quoted ? "string" : line ? "line-comment" : head === "/*" ? "comment" : "string";
            spans.push({ start: at, end, kind });
        }

        at = end;
    }

    return spans;
};

/** The strings and comments of a text; null for a language without a scanner. */
export const literalSpans = (text: string, file: string): LiteralSpan[] | null => {
    if (importLanguage(file) === "ts") {
        return typeScriptSpans(text);
    }

    const mask = codeMask(text, file);
    return mask === null ? null : maskedSpans(text, mask);
};
