// The colours of a script's code (mods.codemode.codeColors mod). The engine's Code element loses the colour of a
// token after its first line (2026-12-15: a template literal of 300 lines drew its first line as a string and the
// rest plain), and a plugin cannot colour inside that element. So the mod reads the JavaScript itself: a scanner
// that knows strings, template literals with their substitutions, comments and regex literals, and gives each line
// its own spans. It colours what the engine's highlighter colours in a script: keywords, declarations, calls,
// strings, numbers and comments.

export type PaintKind = "plain" | "keyword" | "storage" | "literal" | "string" | "comment" | "call";

export interface PaintSpan {
    kind: PaintKind;
    text: string;
}

/**
 * The Monokai colours the engine's highlighter draws in a dark theme, so a script reads as it did before (its strings,
 * keywords, declarations and calls sampled from a screenshot of 2026-12-15).
 */
export const PAINT_COLORS: Readonly<Record<Exclude<PaintKind, "plain">, string>> = {
    keyword: "#F92672",
    storage: "#66D9EF",
    literal: "#AE81FF",
    string: "#E6DB74",
    comment: "#75715E",
    call: "#A6E22E",
};

const STORAGE = new Set(["class", "const", "function", "let", "var"]);
const KEYWORDS = new Set([
    "async",
    "await",
    "break",
    "case",
    "catch",
    "continue",
    "default",
    "delete",
    "do",
    "else",
    "export",
    "extends",
    "finally",
    "for",
    "from",
    "if",
    "import",
    "in",
    "instanceof",
    "new",
    "of",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "try",
    "typeof",
    "void",
    "while",
    "yield",
]);
const LITERALS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);
/** The words a regex literal can follow; after any other word a slash divides. */
const BEFORE_REGEX = new Set([
    "await",
    "case",
    "delete",
    "do",
    "else",
    "in",
    "instanceof",
    "new",
    "of",
    "return",
    "throw",
    "typeof",
    "void",
    "yield",
]);
const WORD = /[A-Za-z_$][\w$]*/y;
const NUMBER =
    /0[xX][\da-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?n?/y;
const SPACE = /\s+/y;
const CALL = /[ \t]*\(/y;

/** What stood before a place in the code, spaces and comments left out: it decides whether a slash starts a regex. */
interface Before {
    kind: "none" | "word" | "value" | "punct";
    text: string;
}

function matchAt(pattern: RegExp, source: string, at: number): string | undefined {
    pattern.lastIndex = at;

    return pattern.exec(source)?.[0];
}

/** The end of a quoted string that starts at `start`: after its closing quote, or at the end of its line. */
function quoteEnd(source: string, start: number): number {
    const quote = source.charAt(start);

    for (let at = start + 1; at < source.length; at++) {
        const char = source.charAt(at);

        if (char === "\\") {
            at += 1;
        } else if (char === quote) {
            return at + 1;
        } else if (char === "\n") {
            return at;
        }
    }

    return source.length;
}

/** The end of a regex literal that starts at `start`, its flags included, or -1 when its line holds no closing slash. */
function regexEnd(source: string, start: number): number {
    let inClass = false;

    for (let at = start + 1; at < source.length; at++) {
        const char = source.charAt(at);

        if (char === "\n") {
            return -1;
        }

        if (char === "\\") {
            at += 1;
        } else if (char === "[") {
            inClass = true;
        } else if (char === "]") {
            inClass = false;
        } else if (char === "/" && !inClass) {
            let end = at + 1;

            while (/[a-z]/.test(source.charAt(end))) {
                end += 1;
            }

            return end;
        }
    }

    return -1;
}

function regexCanStart(before: Before): boolean {
    if (before.kind === "word") {
        return BEFORE_REGEX.has(before.text);
    }

    return before.kind === "none" || (before.kind === "punct" && before.text !== ")" && before.text !== "]");
}

/**
 * JavaScript source as coloured spans, one list per line. A token that spans lines (a template literal, a block
 * comment) is a span of its kind on each of its lines, and the code inside a template's substitution is read as code.
 */
export function paintLines(source: string): PaintSpan[][] {
    const lines: PaintSpan[][] = [[]];
    const put = (kind: PaintKind, text: string): void => {
        for (const [index, part] of text.split("\n").entries()) {
            if (index > 0) {
                lines.push([]);
            }

            const line = lines[lines.length - 1];
            const last = line?.[line.length - 1];

            if (part === "" || !line) {
                continue;
            }

            if (last?.kind === kind) {
                last.text += part;
            } else {
                line.push({ kind, text: part });
            }
        }
    };
    // One number per open template literal: -1 while the scan is in its text, else how many braces its substitution
    // has open.
    const templates: number[] = [];
    let before: Before = { kind: "none", text: "" };
    let at = 0;

    while (at < source.length) {
        const depth = templates[templates.length - 1];

        if (depth === -1) {
            let end = at;

            while (
                end < source.length &&
                source.charAt(end) !== "`" &&
                !(source.charAt(end) === "$" && source.charAt(end + 1) === "{")
            ) {
                end += source.charAt(end) === "\\" ? 2 : 1;
            }

            end = Math.min(end, source.length);
            put("string", source.slice(at, end));

            if (source.charAt(end) === "`") {
                put("string", "`");
                templates.pop();
                before = { kind: "value", text: "`" };
                at = end + 1;
            } else if (end < source.length) {
                put("plain", "${");
                templates[templates.length - 1] = 0;
                before = { kind: "punct", text: "{" };
                at = end + 2;
            } else {
                at = end;
            }

            continue;
        }

        const char = source.charAt(at);
        const next = source.charAt(at + 1);
        const space = matchAt(SPACE, source, at);

        if (space !== undefined) {
            put("plain", space);
            at += space.length;
            continue;
        }

        if (char === "/" && next === "/") {
            const stop = source.indexOf("\n", at);
            const end = stop === -1 ? source.length : stop;
            put("comment", source.slice(at, end));
            at = end;
            continue;
        }

        if (char === "/" && next === "*") {
            const close = source.indexOf("*/", at + 2);
            const end = close === -1 ? source.length : close + 2;
            put("comment", source.slice(at, end));
            at = end;
            continue;
        }

        if (char === '"' || char === "'") {
            const end = quoteEnd(source, at);
            put("string", source.slice(at, end));
            before = { kind: "value", text: char };
            at = end;
            continue;
        }

        if (char === "`") {
            put("string", char);
            templates.push(-1);
            at += 1;
            continue;
        }

        if (char === "/" && regexCanStart(before)) {
            const end = regexEnd(source, at);

            if (end !== -1) {
                put("string", source.slice(at, end));
                before = { kind: "value", text: "/" };
                at = end;
                continue;
            }
        }

        if (/\d/.test(char) || (char === "." && /\d/.test(next) && before.kind !== "word" && before.kind !== "value")) {
            const number = matchAt(NUMBER, source, at) ?? char;
            put("literal", number);
            before = { kind: "value", text: number };
            at += number.length;
            continue;
        }

        const word = matchAt(WORD, source, at);

        if (word !== undefined) {
            const member = before.kind === "punct" && before.text === ".";
            const called = matchAt(CALL, source, at + word.length) !== undefined;
            const kind: PaintKind =
                !member && STORAGE.has(word)
                    ? "storage"
                    : !member && KEYWORDS.has(word)
                      ? "keyword"
                      : !member && LITERALS.has(word)
                        ? "literal"
                        : called
                          ? "call"
                          : "plain";
            put(kind, word);
            before = { kind: "word", text: word };
            at += word.length;
            continue;
        }

        if (depth !== undefined && char === "{") {
            templates[templates.length - 1] = depth + 1;
        } else if (depth !== undefined && char === "}") {
            // The brace that closes a substitution gives the scan back to the template's text.
            templates[templates.length - 1] = depth - 1;
        }

        put("plain", char);
        before = { kind: "punct", text: char };
        at += 1;
    }

    return lines;
}
