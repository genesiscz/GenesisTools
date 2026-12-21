/**
 * fable-replace: two accidents of an edit, looked for only in what this run added or moved. A doc
 * comment that now stands above another declaration, and a leftover: a conflict marker, a `debugger`
 * statement, or `.only(` in a test file.
 */

import * as path from "node:path";
import { scanComments } from "../comments";
import { maskNonCode } from "../move-imports-ts";
import type { CheckInput, CheckNote, PlannedFile } from "./types";

/** Above this many differing lines the two versions are not compared line by line. */
const MAX_DISTANCE = 4000;

const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const DOC_COMMENTS = /\.(?:[cm]?[jt]s|[jt]sx|swift|php|rs|java|kt|c|h|cpp|hpp|m|mm|cs)$/i;
const PROSE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
const TEST_FILE = /(?:\.(?:test|spec|e2e)\.[cm]?[jt]sx?$)|(?:(?:^|\/)__tests__\/)/;

const linesOf = (content: string): string[] => content.replace(/^\uFEFF/, "").split(/\r?\n/);

/**
 * Indexes of the lines of `after` that the shortest edit script adds, so a moved line counts too.
 * Null when the versions differ by more than MAX_DISTANCE lines.
 */
const addedLines = (before: string[], after: string[]): Set<number> | null => {
    let head = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) {
        head++;
    }

    let tail = 0;
    while (
        tail < before.length - head &&
        tail < after.length - head &&
        before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
        tail++;
    }

    const a = before.slice(head, before.length - tail);
    const b = after.slice(head, after.length - tail);
    const added = new Set<number>(b.map((_, index) => head + index));
    if (a.length === 0 || b.length === 0) {
        return added;
    }

    // Myers' greedy shortest edit script; each round keeps its row to walk back over.
    const limit = Math.min(a.length + b.length, MAX_DISTANCE);
    const offset = limit + 1;
    const reach = new Int32Array(2 * limit + 3);
    const trace: Int32Array[] = [];
    for (let distance = 0; distance <= limit; distance++) {
        trace.push(reach.slice(offset - distance - 1, offset + distance + 2));
        for (let k = -distance; k <= distance; k += 2) {
            const down = k === -distance || (k !== distance && reach[offset + k - 1] < reach[offset + k + 1]);
            let x = down ? reach[offset + k + 1] : reach[offset + k - 1] + 1;
            let y = x - k;
            while (x < a.length && y < b.length && a[x] === b[y]) {
                x++;
                y++;
            }

            reach[offset + k] = x;
            if (x >= a.length && y >= b.length) {
                walkBack(trace, a.length, b.length, (matched) => added.delete(head + matched));
                return added;
            }
        }
    }

    return null;
};

const walkBack = (trace: Int32Array[], length: number, width: number, matched: (y: number) => void): void => {
    let x = length;
    let y = width;
    for (let distance = trace.length - 1; distance >= 0; distance--) {
        const row = trace[distance];
        const at = (k: number): number => row[k + distance + 1];
        const k = x - y;
        const down = k === -distance || (k !== distance && at(k - 1) < at(k + 1));
        const previousK = down ? k + 1 : k - 1;
        const previousX = distance === 0 ? 0 : at(previousK);
        const previousY = distance === 0 ? 0 : previousX - previousK;
        while (x > previousX && y > previousY) {
            x--;
            y--;
            matched(y);
        }

        x = previousX;
        y = previousY;
    }
};

interface DocComment {
    /** The comment with each line trimmed: the identity across the two versions. */
    text: string;
    line: number;
    /** The declaration it stands on. */
    name: string;
    declarationLine: number;
}

const MODIFIERS =
    "(?:(?:export|default|declare|abstract|async|public|private|protected|internal|open|fileprivate|static|readonly|final|override|mutating|nonisolated|pub|get|set)\\s+)*";
const KEYWORD = new RegExp(
    `^${MODIFIERS}(?:const\\s+enum|function\\s*\\*?|class|interface|type|enum|const|let|var|namespace|func|struct|protocol|trait|def|fn|extension|actor|record)\\s+([\\w$]+)`
);
/** A class member or an object property: `name(`, `name<`, `name:`, `name =`, `name?:`. */
const MEMBER = new RegExp(`^${MODIFIERS}\\*?\\s*#?([\\w$]+)\\s*[?!]?\\s*[(<:=]`);
const STATEMENT_WORDS = /^(?:if|for|while|switch|return|catch|await|new|super|throw)$/;

const declarationName = (line: string): string | null => {
    const name = KEYWORD.exec(line)?.[1] ?? MEMBER.exec(line)?.[1];
    return name === undefined || STATEMENT_WORDS.test(name) ? null : name;
};

/** The first declaration line under line `from`, past decorators and comments; no blank line. */
const declarationUnder = (lines: string[], from: number): { name: string; line: number } | null => {
    let depth = 0;
    let comment = false;
    for (let index = from; index < lines.length; index++) {
        let line = lines[index].trim();
        if (comment || (depth === 0 && line.startsWith("/*"))) {
            const end = line.indexOf("*/", comment ? 0 : 2);
            comment = end === -1;
            line = comment ? "" : line.slice(end + 2).trim();
            if (line === "") {
                continue;
            }
        }

        if (depth === 0) {
            if (line === "") {
                return null;
            }

            if (!line.startsWith("@") && !line.startsWith("//")) {
                const name = declarationName(line);
                return name === null ? null : { name, line: index + 1 };
            }
        }

        if (depth > 0 || line.startsWith("@")) {
            depth += (line.match(/[({[]/g)?.length ?? 0) - (line.match(/[)}\]]/g)?.length ?? 0);
            depth = Math.max(depth, 0);
        }
    }

    return null;
};

/** Every `/** *\/` block and `///` run that starts its line and stands on a declaration. */
const docComments = (content: string): DocComment[] => {
    const source = linesOf(content).join("\n");
    const lines = source.split("\n");
    const blocks: { text: string; line: number; end: number }[] = [];
    for (const span of scanComments(source)) {
        const lineStart = source.lastIndexOf("\n", span.start - 1) + 1;
        const own = source.slice(lineStart, span.start).trim() === "";
        const end = span.line + span.text.split("\n").length - 1;
        if (own && span.type === "block" && span.text.startsWith("/**")) {
            blocks.push({ text: span.text, line: span.line, end });
        } else if (own && span.type === "line" && /^\/\/\/(?!\/)/.test(span.text)) {
            const previous = blocks.at(-1);
            if (previous?.text.startsWith("///") && previous.end === span.line - 1) {
                previous.text += `\n${span.text}`;
                previous.end = end;
            } else {
                blocks.push({ text: span.text, line: span.line, end });
            }
        }
    }

    return blocks.flatMap((block) => {
        const declaration = declarationUnder(lines, block.end);
        if (declaration === null) {
            return [];
        }

        const text = block.text
            .split("\n")
            .map((line) => line.trim())
            .join("\n");
        return [{ text, line: block.line, name: declaration.name, declarationLine: declaration.line }];
    });
};

const declaredNames = (content: string): Set<string> => {
    return new Set(
        maskNonCode(content)
            .split("\n")
            .flatMap((line) => declarationName(line.trim()) ?? [])
    );
};

const namesByText = (comments: DocComment[]): Map<string, Set<string>> => {
    const names = new Map<string, Set<string>>();
    for (const comment of comments) {
        names.set(comment.text, (names.get(comment.text) ?? new Set()).add(comment.name));
    }

    return names;
};

const tornComments = (file: PlannedFile, before: string): CheckNote[] => {
    const old = namesByText(docComments(before));
    const now = docComments(file.after);
    const current = namesByText(now);
    const stillDeclared = declaredNames(file.after);
    const wasDeclared = declaredNames(before);
    return now.flatMap((comment) => {
        const owners = old.get(comment.text);
        // A new or changed comment, or one that stands where it stood.
        if (owners === undefined || owners.has(comment.name)) {
            return [];
        }

        const lost = [...owners].filter((name) => !current.get(comment.text)?.has(name));
        // The owner is still there without its comment; or it is gone and the comment fell onto a
        // declaration that existed already. A new name in the old name's place is a rename.
        const owner =
            lost.find((name) => stillDeclared.has(name)) ?? (wasDeclared.has(comment.name) ? lost[0] : undefined);
        if (owner === undefined) {
            return [];
        }

        return [
            {
                file: file.file,
                line: comment.line,
                text: `the doc comment of ${owner} now stands above ${comment.name}`,
            },
        ];
    });
};

const MARKER = /^(?:<{7}|>{7}|\|{7})(?: |$)/;
const DEBUGGER = /(?:^|[;{}()])\s*debugger\s*(?:;|\}|$)/;
const ONLY = /(?<![.\w$])(?:it|test|describe|suite|bench|context)(?:\.\w+(?:\([^()]*\))?)*\.only(?:\.\w+)*\s*[(`<]/;

const leftovers = (file: PlannedFile, lines: string[], added: Set<number>): CheckNote[] => {
    const code = SCRIPT.test(file.abs) ? maskNonCode(lines.join("\n")).split("\n") : null;
    const inTest = TEST_FILE.test(file.abs.split(path.sep).join("/"));
    const notes: CheckNote[] = [];
    for (const index of [...added].sort((a, b) => a - b)) {
        const note = (text: string): void => {
            notes.push({ file: file.file, line: index + 1, text });
        };
        const line = lines[index];
        // `=======` alone underlines a heading in prose.
        if (MARKER.test(line) || (line === "=======" && !PROSE.test(file.abs))) {
            note("a conflict marker");
        } else if (code !== null && DEBUGGER.test(code[index])) {
            note("a debugger statement");
        } else if (code !== null && inTest && ONLY.test(code[index])) {
            note(".only( keeps every other test from running");
        }
    }

    return notes;
};

export const findAccidents = (input: CheckInput): CheckNote[] => {
    return input.files.flatMap((file) => {
        if (file.before === file.after) {
            return [];
        }

        const lines = linesOf(file.after);
        const added = file.before === null ? new Set(lines.keys()) : addedLines(linesOf(file.before), lines);
        if (added === null) {
            return [{ file: file.file, text: "not checked for accidents: too many lines differ to compare" }];
        }

        const torn = file.before !== null && DOC_COMMENTS.test(file.abs) ? tornComments(file, file.before) : [];
        return [...torn, ...leftovers(file, lines, added)];
    });
};
