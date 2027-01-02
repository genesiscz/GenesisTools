/**
 * fable-replace — A DECLARATION BY ITS NAME, with the span of each part. TypeScript and JavaScript are read from the
 * compiler's syntax tree; Swift and PHP from their text with comments and strings masked. Any other language is refused:
 * a guess at where a function ends is how a neighbour gets lost.
 */

import * as path from "node:path";
import { codeMask } from "./lexical";
import { attributesStart, blockEnd, docCommentStart } from "./move-blocks";
import { maskPhp } from "./move-imports-php";
import { importLanguage } from "./move-imports-shared";
import { MODIFIER, maskSwift } from "./move-imports-swift";
import { loadTypeScript } from "./move-imports-ts";
import type { FoundPlace, PartRange } from "./places";
import { indentOf } from "./places-text";
import { tsDeclarations } from "./places-ts";

/** One declaration, as offsets into the text. */
export interface NamedDeclaration {
    name: string;
    /** The names around it and its own: `Model.Row.parse`. */
    path: string;
    kind: string;
    /** The first modifier or keyword, below its attributes. */
    start: number;
    /** Where the attributes begin when they stand on the same line; `start` without any. */
    outer: number;
    signatureEnd: number;
    params?: { from: number; to: number };
    body?: { from: number; to: number; expression: boolean };
    end: number;
    /** A property of an object literal: a comma stands between it and its neighbour. */
    listed?: boolean;
}

const SWIFT_DECLARATION = new RegExp(
    `^[ \\t]*((?:@[\\w.]+(?:\\([^)\\n]*\\))?[ \\t]+)*)((?:${MODIFIER})*)(func|class|struct|enum|protocol|actor|extension|typealias|let|var|init|deinit|subscript)\\b[?!]?[ \\t]*(\\x60[^\\x60\\n]+\\x60|[A-Za-z_][\\w.]*)?`
);
const PHP_DECLARATION =
    /^[ \t]*((?:#\[[^\n]*\][ \t]*)*)((?:(?:public|private|protected|static|final|abstract|readonly)\s+)*)(function|class|interface|trait|enum|const|namespace)\b[ \t]*&?[ \t]*([A-Za-z_]\w*)?/;

const closing = (masked: string, open: number, pair: "()" | "{}"): number => {
    let depth = 0;
    for (let at = open; at < masked.length; at++) {
        depth += masked[at] === pair[0] ? 1 : masked[at] === pair[1] ? -1 : 0;
        if (depth === 0) {
            return at;
        }
    }

    return -1;
};

/** Where the braces of a declaration open: before a `;`, an end of its container, or the next declaration. */
const bodyOpen = (masked: string, from: number, isNext: (line: string) => boolean): number => {
    let depth = 0;
    for (let at = from; at < masked.length; at++) {
        const char = masked[at];
        if (char === "(" || char === "[") {
            depth += 1;
        } else if (char === ")" || char === "]") {
            depth -= 1;
        } else if (depth === 0 && char === "{") {
            return at;
        } else if (depth === 0 && (char === "}" || char === ";")) {
            return -1;
        } else if (depth === 0 && char === "=" && masked[at - 1] !== "=" && masked[at + 1] !== "=") {
            // The `==` of a Swift same-type constraint is no initializer.
            return -1;
        } else if (depth === 0 && char === "\n") {
            const end = masked.indexOf("\n", at + 1);
            const line = masked.slice(at + 1, end === -1 ? masked.length : end);
            if (isNext(line)) {
                return -1;
            }
        }
    }

    return -1;
};

const CALLABLE = new Set(["func", "function", "init", "subscript", "deinit"]);
const VALUE = new Set(["let", "var", "const", "typealias"]);

/** The declarations of a brace language, those in types included; code inside of a function has no name here. */
const braceDeclarations = (text: string, masked: string, pattern: RegExp): NamedDeclaration[] => {
    const lines = text.split("\n");
    const maskedLines = masked.split("\n");
    const found: NamedDeclaration[] = [];
    const scopes: { path: string; close: number }[] = [];
    let offset = 0;
    /** Inside of a function body nothing is looked at. */
    let skipTo = -1;
    for (const [index, line] of maskedLines.entries()) {
        const at = offset;
        offset += line.length + 1;
        while (scopes.length > 0 && scopes[scopes.length - 1].close < at) {
            scopes.pop();
        }

        const match = at < skipTo ? null : pattern.exec(line);
        if (match === null) {
            continue;
        }

        const [all, attributes, , kind] = match;
        const name = (match[4] ?? kind).replace(/`/g, "");
        const outer = at + indentOf(line).length;
        const start = outer + attributes.length;
        let after = at + all.length;
        let params: NamedDeclaration["params"];
        if (CALLABLE.has(kind)) {
            const open = masked.indexOf("(", after);
            const close = open === -1 || /[{;\n]/.test(masked.slice(after, open)) ? -1 : closing(masked, open, "()");
            if (close !== -1) {
                params = { from: open + 1, to: close };
                after = close + 1;
            }
        }

        const open = kind === "const" ? -1 : bodyOpen(masked, after, (next) => pattern.test(next));
        const close = open === -1 ? -1 : closing(masked, open, "{}");
        const scope = [...scopes.map((one) => one.path)].at(-1);
        const own = scope === undefined ? name : `${scope}.${name}`;
        let end: number;
        if (close === -1) {
            const last = blockEnd(lines, index);
            const endLine = last?.line ?? index;
            end = lines.slice(0, endLine).reduce((sum, one) => sum + one.length + 1, 0) + (last?.column ?? line.length);
            if (masked[end] === ";") {
                end += 1;
            }
        } else {
            end = close + 1;
        }

        const head = masked.slice(start, open === -1 ? end : open);
        const equals = VALUE.has(kind) ? /(?<![=!<>])=(?!=)/.exec(head)?.index : undefined;
        const signature = text.slice(start, start + (equals ?? head.length)).replace(/[\s;]+$/, "");
        found.push({
            name,
            path: own,
            kind,
            start,
            outer,
            signatureEnd: start + signature.length,
            ...(params === undefined ? {} : { params }),
            ...(close === -1 ? {} : { body: { from: open + 1, to: close, expression: false } }),
            end,
        });
        if (close !== -1) {
            if (CALLABLE.has(kind) || VALUE.has(kind)) {
                skipTo = close;
            } else if (kind !== "namespace") {
                scopes.push({ path: own, close });
            }
        }
    }

    return found;
};

const declarationsOf = (text: string, file: string): NamedDeclaration[] => {
    switch (importLanguage(file)) {
        case "ts": {
            const { ts, problem } = loadTypeScript();
            if (ts === undefined) {
                throw new Error(
                    `symbol reads TypeScript with its compiler, and that is missing: ${problem}. Quote the text with find instead`
                );
            }

            return tsDeclarations(ts, text, file);
        }
        case "swift":
            return braceDeclarations(text, maskSwift(text), SWIFT_DECLARATION);
        case "php":
            return braceDeclarations(text, maskPhp(text), PHP_DECLARATION);
        default:
            throw new Error(
                `symbol knows TypeScript, JavaScript, Swift and PHP, not ${path.basename(file)}; quote the text with find, or use replaceBlock`
            );
    }
};

const matchesPath = (declaration: NamedDeclaration, symbol: string): boolean => {
    const wanted = symbol.replace(/::|#/g, ".");
    return declaration.name === wanted || declaration.path === wanted || declaration.path.endsWith(`.${wanted}`);
};

export const findDeclaration = ({
    text,
    symbol,
    file,
    atLine,
}: {
    text: string;
    symbol: string;
    file: string;
    atLine?: number;
}): FoundPlace => {
    const lineOf = (offset: number): number => text.slice(0, offset).split("\n").length - 1;
    const all = declarationsOf(text, file);
    const named = all.filter((one) => matchesPath(one, symbol));
    // A whole path wins over a name inside of something: `parse` is the function, not `Model.parse`.
    const exact = named.filter((one) => one.path === symbol.replace(/::|#/g, "."));
    let hits = exact.length > 0 ? exact : named;
    if (hits.length > 1 && atLine !== undefined) {
        hits = hits.filter((one) => lineOf(one.start) + 1 === atLine || lineOf(one.outer) + 1 === atLine);
    }

    // The signatures of an overload have no body. The implementation is the one that is meant, but the comment stands above
    // the first of them, and nothing may come between them.
    let first = hits[0];
    const bodies = hits.filter((one) => one.body !== undefined);
    const masked = codeMask(text, file) ?? text;
    /** Only comments, `;` and attributes between them: one container, and nothing else in the range. */
    const together = hits.every(
        (one, index) =>
            index === 0 || /^(?:[\s;]|@[\w.]+(?:\([^)]*\))?)*$/.test(masked.slice(hits[index - 1].end, one.outer))
    );
    if (hits.length > 1 && bodies.length === 1 && together && new Set(hits.map((one) => one.path)).size === 1) {
        hits = bodies;
    } else {
        first = hits[0];
    }

    if (hits.length === 0) {
        const word =
            symbol
                .split(/[.#:]+/)
                .at(-1)
                ?.toLowerCase() ?? "";
        const near = [...new Set(all.map((one) => one.path))]
            .filter((one) => one.toLowerCase().includes(word))
            .slice(0, 8);
        throw new Error(`no declaration of ${symbol} here${near.length > 0 ? `; there is ${near.join(", ")}` : ""}`);
    }

    if (hits.length > 1) {
        const places = hits.map((one) => `${one.path} (${one.kind}, line ${lineOf(one.start) + 1})`).join(", ");
        throw new Error(
            `${symbol} is declared ${hits.length} times: ${places}. Name it with its type (Model.reset), or add at: <line>`
        );
    }

    const [hit] = hits;
    const lines = text.split("\n");
    const line = lineOf(hit.start);
    const lineStart = (index: number): number => lines.slice(0, index).reduce((sum, one) => sum + one.length + 1, 0);
    const indent = indentOf(lines[line]);
    const parts: FoundPlace["parts"] = {
        signature: { from: hit.start, to: hit.signatureEnd, indent, mode: "inline" },
    };
    if (hit.params !== undefined) {
        parts.params = { ...hit.params, indent, mode: "inline" };
    }

    if (hit.body !== undefined) {
        parts.body = hit.body.expression
            ? { from: hit.body.from, to: hit.body.to, indent, mode: "inline" }
            : blockRange(text, hit.body, indent);
    }

    // Only a declaration that has its lines to itself can be taken whole, or have something set above it.
    const top = lineOf(first.start);
    const alone = text.slice(lineStart(top), first.outer).trim() === "";
    const rest = lines[lineOf(hit.end)].slice(hit.end - lineStart(lineOf(hit.end)));
    if (alone && /^[\s,;]*(?:\/\/.*|\/\*.*\*\/\s*)?$/.test(rest)) {
        const docLine = docCommentStart(lines, top);
        const attributeLine = attributesStart(lines, top);
        parts.doc = { from: lineStart(docLine), to: lineStart(attributeLine), indent, mode: "doc" };
        parts.whole = { from: lineStart(docLine), to: hit.end, indent, mode: "lines" };
    }

    return {
        name: hit.path,
        kind: hit.kind,
        line,
        lastLine: lineOf(hit.end),
        parts,
        ...(hit.listed === true ? { listed: true } : {}),
    };
};

const blockRange = (text: string, { from, to }: { from: number; to: number }, indent: string): PartRange => {
    const inner = text.slice(from, to);
    const first = inner
        .split("\n")
        .slice(1)
        .find((line) => line.trim() !== "");
    const tail = inner.slice(inner.lastIndexOf("\n") + 1);
    const closingIndent = inner.includes("\n") && tail.trim() === "" ? tail : indent;
    const unit = /^(?:\t|[ ]{2,8})(?=\S)/m.exec(text)?.[0] ?? "    ";
    return {
        from,
        to,
        indent: first === undefined ? `${indent}${unit}` : indentOf(first),
        mode: "block",
        closing: closingIndent,
    };
};
