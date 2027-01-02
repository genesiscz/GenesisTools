/**
 * fable-replace — TEXT THAT GOES TO A PLACE. The caller does not know how deep the place is indented, so a new text
 * takes the indentation of the place it goes to. Shared by the edits by name and the match that ignores white space.
 */

import { createHash } from "node:crypto";
import { type LiteralSpan, literalSpans } from "./lexical";

export const indentOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";

/**
 * The lines with the end of a doc comment blanked, when the text starts inside of one: without its opening the scanner
 * takes those lines for code. Lines with a `*` in front are no comment when none closes it: `* items()` is a generator.
 */
const withoutCommentTail = (lines: string[]): string[] => {
    const code = lines.findIndex((line) => line.trim() !== "" && !/^\s*\*(?:[\s/]|$)/.test(line));
    // The comment may also end on a line without a `*` in front, as its last characters.
    const run = code === -1 ? lines : lines.slice(0, lines[code].trimEnd().endsWith("*/") ? code + 1 : code);
    // A `*/` with its `/*` in front of it on the same line closes nothing from above.
    const closer = run.findIndex((line) => line.includes("*/") && !line.slice(0, line.indexOf("*/")).includes("/*"));
    if (closer === -1 && code !== -1) {
        return lines;
    }

    const last = closer === -1 ? lines.length : closer;
    return lines.map((line, index) => {
        if (index > last) {
            return line;
        }

        const end = index === closer ? line.indexOf("*/") + 2 : line.length;
        return " ".repeat(end) + line.slice(end);
    });
};

/**
 * A string that may span lines, and in front of it in the pattern what may hold its delimiter without opening one: a
 * comment, a string of one line, a character.
 */
const LONG_STRING =
    /("""|`)(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|$)|\/\/.*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])'|(?<!\S)(?:#(?!\[)|--[ \t]).*/g;

/** The long strings of a text in a language without a scanner. */
const longStrings = (text: string): LiteralSpan[] =>
    [...text.matchAll(LONG_STRING)].flatMap((match) =>
        match[1] === undefined ? [] : [{ start: match.index, end: match.index + match[0].length, kind: "string" }]
    );

/** Whether each line starts inside a string that spans lines: its spaces are content, and no shift may touch them. */
const insideString = (lines: string[], file: string | undefined): boolean[] => {
    const text = withoutCommentTail(lines).join("\n");
    const spans = (file === undefined ? null : literalSpans(text, file)) ?? longStrings(text);
    let offset = 0;
    return lines.map((line) => {
        const newline = offset - 1;
        offset += line.length + 1;
        return spans.some((one) => one.kind === "string" && one.start <= newline && newline < one.end);
    });
};

const shift = (text: string, from: string, to: string, file?: string): string => {
    if (from === to) {
        return text;
    }

    const lines = text.split("\n");
    const inside = insideString(lines, file);
    return lines
        .map((line, index) =>
            inside[index] || line.trim() === "" || !line.startsWith(from) ? line : `${to}${line.slice(from.length)}`
        )
        .join("\n");
};

/** `text` with its least indented line at `indent`; line ends as LF, without empty lines around it. */
export const fitTo = (text: string, indent: string, file?: string): string => {
    const lines = text
        .replace(/\r\n/g, "\n")
        .replace(/^(?:[ \t]*\n)+/, "")
        .replace(/\s+$/, "")
        .split("\n");
    const inside = insideString(lines, file);
    const depths = lines.flatMap((line, index) => (line.trim() === "" || inside[index] ? [] : [indentOf(line)]));
    const least = depths.reduce((min, one) => (one.length < min.length ? one : min), depths[0] ?? "");
    return shift(lines.join("\n"), least, indent, file);
};

/**
 * A new text of a Markdown section. Four columns or more in front of every line make a code block, so they stay. A common
 * indentation of a heading is the caller's habit and goes, as does one of fewer columns.
 */
export const fitSection = (text: string): string => {
    const body = text
        .replace(/\r\n/g, "\n")
        .replace(/^(?:[ \t]*\n)+/, "")
        .replace(/\s+$/, "");
    const depths = body
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => indentOf(line).replace(/\t/g, "    ").length);
    const dedented = fitTo(body, "");
    return depths.length > 0 && Math.min(...depths) >= 4 && !/^#{1,6}(?:[ \t]|$)/m.test(dedented) ? body : dedented;
};

/** `text` was written for a place at `from` and goes to one at `to`. */
export const reindent = shift;

/** The text a guard compares: line ends, trailing spaces and empty lines around it are nobody's change. */
export const settled = (text: string): string =>
    text
        .replace(/\r\n/g, "\n")
        .replace(/[ \t]+$/gm, "")
        .replace(/^\n+|\s+$/g, "");

/** Eight hex characters that stand for this text. */
export const tokenOf = (text: string): string => createHash("sha256").update(settled(text)).digest("hex").slice(0, 8);

export const countLines = (text: string): number => {
    const body = settled(text);
    return body === "" ? 0 : body.split("\n").length;
};

/** What differs between two texts, without the lines both share at their start and end; at most `max` lines a side. */
export const changedLines = (before: string, after: string, max = 12): string => {
    const old = settled(before).split("\n");
    const now = settled(after).split("\n");
    let head = 0;
    while (head < old.length && head < now.length && old[head] === now[head]) {
        head += 1;
    }

    let tail = 0;
    while (tail < old.length - head && tail < now.length - head && old.at(-1 - tail) === now.at(-1 - tail)) {
        tail += 1;
    }

    const side = (lines: string[], mark: string): string[] => {
        const middle = lines.slice(head, lines.length - tail);
        const more = middle.length - max;
        return [
            ...middle.slice(0, max).map((line) => `${mark} ${line}`),
            ...(more > 0 ? [`${mark} … ${more} more`] : []),
        ];
    };
    return [...side(old, "-"), ...side(now, "+")].join("\n");
};
