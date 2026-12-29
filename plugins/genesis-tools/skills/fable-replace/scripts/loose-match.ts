/**
 * fable-replace — A NEEDLE THAT DIFFERS ONLY IN WHITE SPACE. A formatter breaks or joins a line after an edit, and the next
 * batch is refused although its text is right. When the exact text is not there and exactly one place holds the same
 * tokens, that place is taken, and the run says so with a warning. Where white space carries meaning the needle stays exact:
 * in Python, YAML and Make files, and inside of quotes.
 */

import * as path from "node:path";
import { dominantEol } from "./internal";
import { indentOf, reindent } from "./places-text";

const EXACT_FILE = /\.(?:py|pyi|pyx|ya?ml|mk|haml|pug|sass|styl|coffee|nim|diff|patch|tsv|csv|feature)$/i;
const EXACT_NAME = /^(?:GNU)?makefile$/i;
const PROSE = /\.(?:md|mdx|markdown|mdc|txt)$/i;
const TOKENS = /[\p{L}\p{N}_$]+|\S/gu;
const QUOTED = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;

export interface LooseMatch {
    from: number;
    to: number;
    /** The replacement at the indentation of the place. */
    text: string;
    /** 1-based lines of the match. */
    lines: [number, number];
}

const same = (a: string[] | null, b: string[] | null): boolean =>
    (a ?? []).length === (b ?? []).length && (a ?? []).every((one, index) => one === b?.[index]);

/** The text without its white space, and where each of its characters stands. */
const squash = (text: string): { text: string; at: number[] } => {
    const at: number[] = [];
    let out = "";
    for (let index = 0; index < text.length; index++) {
        if (!/\s/.test(text[index])) {
            out += text[index];
            at.push(index);
        }
    }

    return { text: out, at };
};

export const looseMatch = ({
    content,
    find,
    replace,
    file,
}: {
    content: string;
    find: string;
    replace: string;
    file: string | undefined;
}): LooseMatch | null => {
    if (file === undefined || EXACT_FILE.test(file) || EXACT_NAME.test(path.basename(file))) {
        return null;
    }

    const needle = squash(find).text;
    const all = squash(content);
    const hit = needle === "" ? -1 : all.text.indexOf(needle);
    if (hit === -1 || all.text.indexOf(needle, hit + 1) !== -1) {
        return null;
    }

    let from = all.at[hit];
    let to = all.at[hit + needle.length - 1] + 1;
    const found = content.slice(from, to);
    // "a b" is not "ab", and what stands in quotes is a value.
    if (
        !same(found.match(TOKENS), find.match(TOKENS)) ||
        (!PROSE.test(file) && !same(found.match(QUOTED), find.match(QUOTED)))
    ) {
        return null;
    }

    let text = replace.replace(/\r\n/g, "\n");
    const lead = /^\s*/.exec(find)?.[0] ?? "";
    const lineStart = content.lastIndexOf("\n", from - 1) + 1;
    const before = content.slice(lineStart, from);
    if (lead.includes("\n")) {
        return null;
    }

    if (lead !== "" && before.trim() === "") {
        from = lineStart;
        text = reindent(text, lead, before);
    } else if (lead !== "") {
        // In the middle of a line the spaces in front are no indentation: the new text goes without them too.
        if (!text.startsWith(lead)) {
            return null;
        }

        text = text.slice(lead.length);
    } else if (find.includes("\n")) {
        // The needle starts in its line, so its later lines show how deep the caller believed it to be.
        const inner = find.split("\n").at(-1) ?? "";
        text = reindent(text, indentOf(inner), indentOf(content.slice(content.lastIndexOf("\n", to - 1) + 1, to)));
    }

    if (/\n\s*$/.test(find)) {
        const rest = /^[ \t]*\r?\n/.exec(content.slice(to));
        if (rest === null) {
            return null;
        }

        to += rest[0].length;
    }

    // The text is there already in the form that is asked for: a re-run, and the caller should hear that.
    if (content.slice(from, to) === text) {
        return null;
    }

    const lineOf = (offset: number): number => content.slice(0, offset).split("\n").length;
    return {
        from,
        to,
        text: text.replace(/\n/g, dominantEol(content)),
        lines: [lineOf(all.at[hit]), lineOf(all.at[hit + needle.length - 1])],
    };
};
