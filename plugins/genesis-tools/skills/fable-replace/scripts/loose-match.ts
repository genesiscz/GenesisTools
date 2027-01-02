/**
 * fable-replace — A NEEDLE THAT DIFFERS ONLY IN WHITE SPACE. A formatter breaks or joins a line after an edit, and the next
 * batch is refused although its text is right. When the exact text is not there and exactly one place holds the same
 * tokens, that place is taken, and the run says so with a warning. Where white space carries meaning the needle stays exact:
 * in Python, YAML and Make files, inside of strings and quotes, and where a line end closes a line comment.
 */

import * as path from "node:path";
import { dominantEol } from "./internal";
import { type LiteralSpan, literalSpans } from "./lexical";
import { indentOf, reindent } from "./places-text";

const EXACT_FILE = /\.(?:py|pyi|pyx|ya?ml|mk|haml|pug|sass|styl|coffee|nim|diff|patch|tsv|csv|feature)$/i;
const EXACT_NAME = /^(?:GNU)?makefile$/i;
const PROSE = /\.(?:md|mdx|markdown|mdc|txt)$/i;
/** A word, an operator of several characters, or one character: `a++ + b` is not `a + ++b`. */
const TOKENS =
    /[\p{L}\p{N}_$]+|>>>=|===|!==|\*\*=|<<=|>>=|&&=|\|\|=|\?\?=|\.\.\.|\.\.<|<=>|>>>|\+\+|--|->|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\?:|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<|>>|\*\*|::|:=|\/\/|\/\*|\*\/|\S/gu;
/** A quotation in prose may break over lines, but not over an empty one. */
const PROSE_QUOTED = /"(?:[^"\n]|\n(?![ \t]*\n))*"|`(?:[^`\n]|\n(?![ \t]*\n))*`/g;
const QUOTED = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
/**
 * The signs of a comment that ends with its line, by the ending of the file, for a language without a scanner. Null: the
 * language has no such comment. A file that stands in no row may use any of them.
 */
const LINE_SIGNS: [RegExp, RegExp | null][] = [
    [
        /\.(?:go|rs|java|kt|kts|scala|cs|dart|zig|proto|groovy|gradle|scss|less|jsonc?|json5|vue|svelte|astro|html?)$/i,
        /\/\//,
    ],
    [/\.(?:c|h|cc|cpp|cxx|hh|hpp|m|mm)$/i, /\/\/|^\s*#/m],
    [/\.(?:sh|bash|zsh|fish|rb|pl|pm|r|ex|exs|ps1|toml|properties|env|cmake|nix)$/i, /#/],
    [/(?:^|\/)(?:Dockerfile|Containerfile)(?:\.\w+)?$|\.dockerfile$/i, /^\s*#/m],
    [/\.(?:tf|hcl)$/i, /#|\/\//],
    [/\.sql$/i, /--|#/],
    [/\.(?:lua|hs|elm|ada|adb|ads)$/i, /--/],
    [/\.(?:clj|cljs|edn|lisp|el|scm|asm|ini)$/i, /;|#/],
    [/\.(?:css|xml|svg)$/i, null],
];
const ANY_LINE_SIGN = /\/\/|#|--/;
/** A character and then a string: a sign in one of them, as in a URL, starts no comment. */
const SHORT_LITERALS = /'(?:\\.|[^'\\\n])'|"(?:[^"\\\n]|\\.)*"/g;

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

/** What stands between the quotes of each match. */
const between = (text: string, pattern: RegExp): LiteralSpan[] =>
    [...text.matchAll(pattern)].map((match) => ({
        start: match.index + 1,
        end: match.index + match[0].length - 1,
        kind: "string",
    }));

/**
 * Whether a place where the white space differs means something else there. The two lists hold where each character of the
 * needle stands in the file and in the find.
 */
const meansSpace = ({
    content,
    find,
    file,
    inFile,
    inFind,
}: {
    content: string;
    find: string;
    file: string;
    inFile: number[];
    inFind: number[];
}): boolean => {
    const prose = PROSE.test(file);
    const scanned = prose ? between(content, PROSE_QUOTED) : literalSpans(content, file);
    const spans = scanned ?? between(content, QUOTED);
    const row = LINE_SIGNS.find(([ending]) => ending.test(file));
    // Without a scanner nothing says where a comment starts, so a sign in the line is enough to refuse.
    const sign = scanned !== null ? null : row === undefined ? ANY_LINE_SIGN : row[1];
    for (let index = 1; index < inFile.length; index++) {
        const a = inFile[index - 1];
        const b = inFile[index];
        const was = content.slice(a + 1, b);
        const said = find.slice(inFind[index - 1] + 1, inFind[index]);
        if (was === said) {
            continue;
        }

        const lineEnd = was.includes("\n") !== said.includes("\n");
        // Prose is reflowed, so a line end for a space inside of a quotation is no change of it.
        if (prose && (was.includes("\n") || said.includes("\n"))) {
            continue;
        }

        if (!prose && content[a] === content[b] && /["'`]/.test(content[a])) {
            return true;
        }

        // Up to the character behind the gap, which may be the sign itself.
        if (lineEnd && sign?.test(content.slice(content.lastIndexOf("\n", a) + 1, b + 2).replace(SHORT_LITERALS, ""))) {
            return true;
        }

        const touches = (span: LiteralSpan): boolean => span.start <= b && a + 1 <= span.end;
        if (
            spans.some((span) => touches(span) && (span.kind === "string" || (span.kind === "line-comment" && lineEnd)))
        ) {
            return true;
        }
    }

    return false;
};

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

    const wanted = squash(find);
    const needle = wanted.text;
    const all = squash(content);
    const hit = needle === "" ? -1 : all.text.indexOf(needle);
    if (hit === -1 || all.text.indexOf(needle, hit + 1) !== -1) {
        return null;
    }

    let from = all.at[hit];
    let to = all.at[hit + needle.length - 1] + 1;
    const found = content.slice(from, to);
    // "a b" is not "ab", and what stands in quotes is a value, also when the quotes are outside of the find.
    if (
        !same(found.match(TOKENS), find.match(TOKENS)) ||
        (!PROSE.test(file) && !same(found.match(QUOTED), find.match(QUOTED))) ||
        meansSpace({ content, find, file, inFile: all.at.slice(hit, hit + needle.length), inFind: wanted.at })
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
        text = reindent(text, lead, before, file);
    } else if (lead !== "") {
        // In the middle of a line the spaces in front are no indentation: the new text goes without them too.
        if (!text.startsWith(lead)) {
            return null;
        }

        text = text.slice(lead.length);
    } else if (find.includes("\n")) {
        // The needle starts in its line, so its later lines show how deep the caller believed it to be.
        const inner = find.split("\n").at(-1) ?? "";
        text = reindent(
            text,
            indentOf(inner),
            indentOf(content.slice(content.lastIndexOf("\n", to - 1) + 1, to)),
            file
        );
    }

    if (/\n\s*$/.test(find)) {
        const rest = /^[ \t]*\r?\n/.exec(content.slice(to));
        if (rest === null) {
            return null;
        }

        to += rest[0].length;
    }

    // The text is there already in the form that is asked for: a re-run, and the caller should hear that.
    const written = text.replace(/\n/g, dominantEol(content));
    if (content.slice(from, to) === written) {
        return null;
    }

    const lineOf = (offset: number): number => content.slice(0, offset).split("\n").length;
    return {
        from,
        to,
        text: written,
        lines: [lineOf(all.at[hit]), lineOf(all.at[hit + needle.length - 1])],
    };
};
