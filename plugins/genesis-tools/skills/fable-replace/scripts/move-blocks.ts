/**
 * fable-replace — MOVE a block of code from one file to another.
 *
 * Moving code by hand costs the body twice: once to delete it, once to retype it where it now
 * lives, and a single transcription slip turns a move into a rewrite nobody reviewed. A move names
 * the block instead, so the text is never authored again: it is cut from the source and pasted
 * into the target byte for byte.
 *
 * A move expands into ordinary file edits before the sweep engine runs, so it inherits everything
 * that engine already guarantees: one backup, all-or-nothing writes, the post-edit syntax check,
 * and the same report.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { lineStartOffsets } from "./internal";
import { planImportFixes } from "./move-imports";
import { phpPreamble } from "./move-imports-php";
import { importLanguage, MoveError, type PlannedMove } from "./move-imports-shared";
import { pasteMember, planSwiftMember, type SwiftMemberMove, swiftTypeAt } from "./move-swift-members";
import type { FileEdit, Op, PastedBlock } from "./types";

/**
 * Where the moved block lands in the target file. There is no "start": the top of a file is its
 * imports, so a block pasted there is wrong more often than right. Anchor on the first line instead.
 * `replace` swaps a declaration (or a `between` span) of the target for the block, doc comment
 * included, so the old text never has to be typed out to delete it.
 */
export type MoveAnchor =
    | "end"
    | { after: string }
    | { before: string }
    | { replace: { symbol: string } | { between: { start: string; end: string } } };

export interface MoveSpec {
    /** File the block is cut from. */
    from: string;
    /** File the block is pasted into. Must differ from `from`; a move within one file is an ordinary op. */
    to: string;
    /**
     * Name the block by its declaration: `actOnSurface`, `ListenView`, `NativeControlDriver`.
     * The whole declaration moves, including the doc comment directly above it.
     */
    symbol?: string;
    /** Or name it by 1-indexed inclusive line numbers, when it is not a single declaration. */
    lines?: [number, number];
    /** Or by the first line that contains `start` through the first later line containing `end`. */
    between?: { start: string; end: string };
    /** Default `end`. */
    at?: MoveAnchor;
    /** `cut` (default): the block leaves `from`. `copy`: `from` is never touched. */
    mode?: "cut" | "copy";
    /**
     * Guard: the located text must still hash to this (sha256 of the lines joined by "\n", a hex
     * prefix of 8 or more characters is enough), so a line range read before the file changed
     * refuses the batch instead of pasting the wrong lines.
     */
    sha256?: string;
    /** Guard: the located text must still start with this (a cheaper check for a hand-written spec). */
    expectStart?: string;
    /** Content for `to` when it does not exist yet; the block is appended to it. */
    createWith?: string;
    label?: string;
    /**
     * `fix`: the target gains the imports the block uses, the source drops the ones only the block
     * used, and every importer of a moved export is re-pointed (mixed imports split). On a copy only the
     * first part applies (TS/JS): the source and its importers are never edited.
     */
    imports?: "fix";
    /**
     * `widen`, with `imports: "fix"`: a declaration that must cross the new file boundary is
     * exported (TS) or loses `private`/`fileprivate`, or gains `public` across modules (Swift).
     */
    visibility?: "widen";
    /**
     * `extension`: a block that is cut out of a Swift type goes into an extension of that type at the end of `to`.
     * Unset, it is pasted as it is, outside of every type, and a warning says so.
     */
    members?: "extension";
}

export interface ExpandMovesOptions {
    cwd?: string;
    /** Content a file will have before any op runs, by absolute path: a `create` in the same batch. */
    files?: Map<string, string>;
    onWarning?: (message: string) => void;
    /** Overrides the files scanned for importers (tests); defaults to git's view of the repository. */
    projectFiles?: string[];
    /** True when an op elsewhere in the same spec already rewrites `needle` in `abs`. */
    isHandled?: (abs: string, needle: string) => boolean;
}

export interface LocatedBlock {
    /** 0-indexed, inclusive. */
    start: number;
    /** 0-indexed, inclusive. */
    end: number;
    text: string;
}

const DECLARATION = (symbol: string): RegExp =>
    new RegExp(
        // Any run of modifiers, in any order: `export abstract class`, `export declare const`
        // and Swift's `public final class` were all refused as "no declaration" before.
        // An attribute may stand on the same line: `@ViewBuilder private func row()`.
        "^\\s*(?:@[\\w.]+(?:\\([^)]*\\))?\\s+)*(?:(?:export|default|declare|abstract|public|private|protected|internal|package|fileprivate|open|final|override|async|static|readonly|mutating|nonmutating|nonisolated|lazy|weak|unowned|dynamic|indirect|(?:public|internal|package|fileprivate|private)\\(set\\)|class(?=\\s+(?:func|var)\\b))\\s+)*" +
            `(?:function|class|interface|type|enum|struct|extension|protocol|actor|typealias|const|let|var|func)\\s+` +
            `${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_$])`,
        // `\b` is ASCII-only, so `symbol=ž` never matched; the lookahead ends a name at any letter or digit.
        "u"
    );

/**
 * A `/` right after one of these, or at the start of a line, opens a regex literal, not a division.
 * No `<`: in TSX the `/` of a closing tag `</li>` follows it, and reading that as a regex skipped
 * the `)}` that closed the JSX expression.
 */
const REGEX_PRECEDERS = "(,=:[!&|?{};+-*%>~^";
const REGEX_KEYWORDS = /(?:^|[^\w$])(?:return|typeof|case|yield|await|throw|in|of|delete|void|new)$/;

/**
 * The index of the `/` that closes a regex literal opening at `at`, or -1 when that `/` is a
 * division. Decided by what precedes it, the way a tokenizer does without a full parse.
 */
function regexLiteralEnd(line: string, at: number): number {
    const before = line.slice(0, at).trimEnd();
    const last = before.at(-1);

    // `/>` closes a self-closing JSX element (`<Row onClick={f} />`), and the `}` before it is a
    // preceder, so without this it opened a "regex" too. Only after `}`: a real regex that starts
    // with `>` follows `(` or `=` (`.replace(/>/g, …)`) and must still be skipped as one.
    if (line[at + 1] === ">" && last === "}") {
        return -1;
    }
    if (last !== undefined && !REGEX_PRECEDERS.includes(last) && !REGEX_KEYWORDS.test(before)) {
        return -1;
    }

    let inClass = false;
    for (let i = at + 1; i < line.length; i++) {
        const char = line[i];
        if (char === "\\") {
            i++;
        } else if (char === "[") {
            inClass = true;
        } else if (char === "]") {
            inClass = false;
        } else if (char === "/" && !inClass) {
            return i;
        }
    }

    // No closing slash on this line: it was a division after all.
    return -1;
}

/**
 * Where the block that starts at `from` closes: the line, and the column just after its closing `}` or `;`.
 *
 * Counts brackets while skipping the places a bracket is not code: line comments, block comments,
 * single and double quoted strings, and template literals. A naive depth count reads the `{` in
 * `"a { b"` as an opening brace and then takes the rest of the file with it, which is exactly the
 * failure that makes an automated move untrustworthy.
 */
export function blockEnd(lines: string[], from: number): { line: number; column: number } | null {
    // A value (`const x = …`, `type T = …`, Swift `let`) can end at a line end, and its `}` can be followed by
    // `.bind(null)`, `as const` or `+ "x"` on the next line; a block declaration ends at its closing `}`.
    const value = VALUE_DECLARATION.test(lines[from] ?? "");
    let lastCode: { line: number; column: number } | null = null;
    let depth = 0;
    let opened = false;
    let inBlockComment = false;
    let inTemplate = false;
    // A Swift `"""` string spans lines, and a `}` on one of its content lines is text. Reading
    // it as code closed the declaration early, and the move cut a valid file at the wrong line.
    let inMultilineString = false;
    for (let index = from; index < lines.length; index++) {
        const line = lines[index];
        let quote: string | null = null;
        let lineCode = -1;
        // Where a string, template or regex literal last closed: a line that ends there is not carried on by a `/`.
        let literalEnd = -1;
        for (let i = 0; i < line.length; i++) {
            const char = line[i];
            const next = line[i + 1];
            if (!inBlockComment && char.trim() !== "" && !(char === "/" && (next === "/" || next === "*"))) {
                lineCode = i + 1;
            }

            if (inBlockComment) {
                if (char === "*" && next === "/") {
                    inBlockComment = false;
                    i++;
                }
                continue;
            }

            if (quote !== null) {
                if (char === "\\") {
                    i++;
                } else if (char === quote) {
                    quote = null;
                    literalEnd = i + 1;
                }
                continue;
            }

            if (inTemplate) {
                if (char === "\\") {
                    i++;
                } else if (char === "`") {
                    inTemplate = false;
                    literalEnd = i + 1;
                }
                continue;
            }

            if (inMultilineString) {
                if (char === "\\") {
                    i++;
                } else if (line.startsWith('"""', i)) {
                    inMultilineString = false;
                    i += 2;
                }
                continue;
            }

            if (char === "/" && next === "/") {
                break;
            }

            if (char === "/" && next === "*") {
                inBlockComment = true;
                i++;
                continue;
            }

            if (line.startsWith('"""', i)) {
                inMultilineString = true;
                i += 2;
                continue;
            }

            if (char === '"' || char === "'") {
                quote = char;
                continue;
            }

            if (char === "`") {
                inTemplate = true;
                continue;
            }

            if (char === "/") {
                // `const re = /}/;` would otherwise close the block on the brace inside the literal.
                const close = regexLiteralEnd(line, i);
                if (close !== -1) {
                    i = close;
                    lineCode = close + 1;
                    literalEnd = close + 1;
                }

                continue;
            }

            // Parentheses and brackets nest too, but only a brace OPENS a block. Otherwise the
            // `{ title }` of `function Card({ title }: Props) {` closed the block on the
            // declaration line, and so did `opts = {}` and `x: { a: number }`.
            // A statement ends on its first `;` at depth 0: `type Id = string;`, the `});` that closes
            // `const x = foo(() => { … });`, and `const a = 1; // note`, which once ran on into the next line.
            if (char === ";" && depth <= 0) {
                return { line: index, column: i + 1 };
            }

            if (char === "(" || char === "[") {
                depth++;
                continue;
            }

            if (char === ")" || char === "]") {
                depth--;
                continue;
            }

            if (char === "{") {
                depth++;
                opened = true;
                continue;
            }

            if (char === "}") {
                depth--;
                if (opened && depth <= 0 && !value) {
                    return { line: index, column: i + 1 };
                }
            }
        }

        if (lineCode === -1) {
            continue;
        }

        lastCode = { line: index, column: lineCode };
        // No `;`: Swift, or TypeScript without semicolons. The statement ends with its line unless the line or the
        // next code line carries it on (`=`, `=>`, `.chain()`, `| "b"`, an Allman `{`).
        const settled =
            depth <= 0 && !inBlockComment && !inTemplate && !inMultilineString && quote === null && (value || !opened);
        if (settled && (literalEnd === lineCode || !CONTINUES_AFTER.test(line.slice(0, lineCode).trimEnd()))) {
            const following = lines.slice(index + 1).find((candidate) => !SKIPPED_LINE.test(candidate));
            if (following === undefined || !CONTINUES_BEFORE.test(following.trimStart())) {
                return lastCode;
            }
        }
    }

    return null;
}

/** A declaration whose value is an expression, so it may end without `;` and may go on after a `}`. */
const VALUE_DECLARATION =
    /^\s*(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:(?:export|default|declare|public|private|protected|internal|fileprivate|open|final|static|readonly|nonisolated|lazy|weak|unowned|override|package)\s+)*(?:let|var|type|typealias|const(?!\s+enum\b))\b/;
/** A line end that carries the statement on to the next line. `?` and `>` are left out: Swift's `String?`, `Map<K, V>`. */
const CONTINUES_AFTER =
    /(?:[=,+\-*/%&|:.([{<^~]|=>|->|\b(?:as|extends|satisfies|implements|in|of|new|typeof|keyof|await|return|throws|where))$/;
/** A next line that goes on with the statement above it. */
const CONTINUES_BEFORE =
    /^(?:\.(?!\.\.)|\?\.|\?\?|\?|:(?!:)|=>|->|[+\-*/%&|^=<>{]|(?:as|satisfies|instanceof|extends|implements|where|throws|rethrows)\b)/;
/** Lines the look-ahead skips: blank, comments, doc comment bodies, PHP attributes, Swift `#if`. */
const SKIPPED_LINE = /^\s*(?:$|\/\/|\/\*|\*|#)/;

/** The line where the block that starts at `from` closes, or -1. */
export function blockEndLine(lines: string[], from: number): number {
    return blockEnd(lines, from)?.line ?? -1;
}

/**
 * The code on `line` after `column`, without comments and a closing `;` or `,`, or undefined when none is left.
 * Whole-line edits take that code along: `export const old = 1; export const keep = 2;` lost `keep`.
 */
export function codeAfter(line: string, column: number): string | undefined {
    const rest = line
        .slice(column)
        .replace(/\/\*.*?\*\//g, " ")
        .replace(/\/\/.*$/, "")
        .replace(/^[\s;,]+/, "")
        .trim();
    return rest === "" ? undefined : rest;
}

/** A line that opens an attribute or decorator: PHP `#[...]`, Swift `@MainActor`, TS `@Component(...)`. */
const ATTRIBUTE_LINE = /^(?:#\[|@[A-Za-z_])/;

/**
 * The first attribute or decorator line directly above `line`, or `line` itself. They belong to the
 * declaration: a cut that left `#[Attr]` behind broke the source file and stripped the class.
 * An attribute over several lines counts from its opening line down to its closing `)` or `]`.
 */
const OPENS_TYPE =
    /\b(?:class|struct|enum|actor|protocol|extension|interface|namespace)\b[^(){}]*\{[ \t]*(?:(?:\/\*.*?\*\/[ \t]*)*(?:(?:\/\/|#).*)?)$/;

export function attributesStart(lines: string[], line: number): number {
    let first = line;
    while (first > 0) {
        const previous = lines[first - 1].trim();
        // `@MainActor extension Model {` is the declaration the block stands in, not an attribute of it.
        if (ATTRIBUTE_LINE.test(previous) && !OPENS_TYPE.test(previous)) {
            first--;
            continue;
        }

        if (!/[)\]]$/.test(previous)) {
            break;
        }

        let opening = first - 2;
        while (opening >= 0 && first - opening <= 30) {
            const candidate = lines[opening].trim();
            // The opener first: `@Other({` ends in a brace, and reading it as a statement end dropped the
            // decorator and everything above it from the block.
            if (ATTRIBUTE_LINE.test(candidate)) {
                break;
            }

            if (candidate === "" || /[;{}]$/.test(candidate)) {
                opening = -1;
                break;
            }

            opening--;
        }

        if (opening < 0 || first - opening > 30) {
            break;
        }

        first = opening;
    }

    return first;
}

/** The first line of the doc comment (and attributes) attached directly above `line`, or `line` itself. */
export function docCommentStart(lines: string[], declared: number): number {
    const line = attributesStart(lines, declared);
    let index = line - 1;
    while (index >= 0 && lines[index].trim().length === 0) {
        return line;
    }

    if (index < 0 || !lines[index].trim().endsWith("*/")) {
        // A run of `//` lines counts as the block's own comment too.
        let first = line;
        while (first - 1 >= 0 && lines[first - 1].trim().startsWith("//")) {
            first--;
        }
        return first;
    }

    while (index >= 0 && !lines[index].trim().startsWith("/*")) {
        index--;
    }

    return index < 0 ? line : index;
}

/**
 * The text a cut removes: the block with its own line terminator, plus one blank line after it
 * (or, for the file's last block, the blank line above it), so repeated cuts leave no gaps.
 */
export function cutFor(source: string, block: LocatedBlock, taken?: Set<number>): string {
    const sourceLines = source.split("\n");
    const next = sourceLines[block.end + 1];
    // `block.end + 2 < length` excludes the "" that follows a file's final newline. A blank line
    // another cut of the same batch already takes stays with that cut (`taken`, which this adds to).
    const trailingBlank =
        next !== undefined &&
        next.trim().length === 0 &&
        block.end + 2 < sourceLines.length &&
        !taken?.has(block.end + 1);
    // The file's last block has no blank line after it to take, so it takes the one above it;
    // otherwise every split that moves the tail leaves the source ending on an empty line.
    const previous = sourceLines[block.start - 1];
    const endsFile = next === undefined || (next === "" && block.end + 2 === sourceLines.length);
    const takesPrevious =
        !trailingBlank &&
        endsFile &&
        previous !== undefined &&
        previous.trim().length === 0 &&
        !taken?.has(block.start - 1);
    if (taken !== undefined) {
        for (let line = takesPrevious ? block.start - 1 : block.start; line <= block.end; line++) {
            taken.add(line);
        }

        if (trailingBlank) {
            taken.add(block.end + 1);
        }
    }

    const leading = takesPrevious ? `${previous}\n` : "";
    return leading + (next === undefined ? block.text : trailingBlank ? `${block.text}\n${next}\n` : `${block.text}\n`);
}

/** Where a declaration sits: its doc comment's first line, its first attribute line, its own line, its last line (0-indexed). */
export function declarationSpan(
    source: string,
    symbol: string,
    file: string
): { docStart: number; attrStart: number; declared: number; end: number; endColumn: number } {
    const lines = source.split("\n");
    const pattern = DECLARATION(symbol);
    const matches = lines.map((line, index) => (pattern.test(line) ? index : -1)).filter((index) => index !== -1);
    if (matches.length === 0) {
        // `export const a = 1; export const b = 2;`: b exists, but not at a line start, so a whole-line block cannot hold it alone.
        const inside = new RegExp(pattern.source.replace(/^\^\\s\*/, "[;}][ \\t]*"), "u");
        const at = lines.findIndex((line) => inside.test(line));
        if (at !== -1) {
            const before = lines[at].slice(0, lines[at].search(inside) + 1).trim();
            throw new Error(
                `${symbol} in ${file} starts in the middle of line ${at + 1}, after \`${before}\`; put it on its own line first, or name the block with lines=<first>-<last>`
            );
        }

        throw new Error(`no declaration of ${symbol} in ${file}`);
    }

    if (matches.length > 1) {
        throw new Error(
            `${symbol} is declared more than once in ${file} (lines ${matches.map((i) => i + 1).join(", ")}): an overload, a value and a type, or an extension. Name the block with lines=<first>-<last> instead`
        );
    }

    const declared = matches[0];
    const closed = blockEnd(lines, declared);
    if (closed === null) {
        throw new Error(`${symbol} in ${file} is never closed; the file may be malformed`);
    }

    return {
        docStart: docCommentStart(lines, declared),
        attrStart: attributesStart(lines, declared),
        declared,
        end: closed.line,
        endColumn: closed.column,
    };
}

/**
 * The anchor an `at=before` paste uses: when the anchor line carries a doc comment, the comment
 * and the line together, so the block lands above the comment instead of between the comment and
 * the line it documents.
 */
function beforeAnchor(target: string | undefined, anchor: string): string {
    if (target === undefined) {
        return anchor;
    }

    const lines = target.split("\n");
    const firstLine = anchor.split("\n")[0];
    const hits = lines.map((line, index) => (line.includes(firstLine) ? index : -1)).filter((index) => index !== -1);
    if (hits.length !== 1 || hits[0] === 0) {
        return anchor;
    }

    const index = hits[0];
    const start = docCommentStart(lines, index);
    if (start === index) {
        return anchor;
    }

    const prefix = lines[index].slice(0, lines[index].indexOf(firstLine));
    return [...lines.slice(start, index), `${prefix}${anchor}`].join("\n");
}

/** The op a spec is, as its marker names it, so a refusal of a copy does not say "move". */
function opName(spec: MoveSpec): "copy" | "move" {
    return spec.mode === "copy" ? "copy" : "move";
}

/** Find the block a spec names. Throws with a reason rather than guessing. */
export function locateBlock(source: string, spec: MoveSpec): LocatedBlock {
    const lines = source.split("\n");
    const slice = (start: number, end: number): LocatedBlock => ({
        start,
        end,
        text: lines.slice(start, end + 1).join("\n"),
    });

    if (spec.lines) {
        const [start, end] = spec.lines;
        // The "" after a final newline is not a line of the file; a range on it copied an empty block.
        const count = source.endsWith("\n") ? lines.length - 1 : lines.length;
        if (start < 1 || end < start || end > count) {
            throw new Error(`${opName(spec)}: lines ${start}..${end} are outside ${spec.from} (${count} lines)`);
        }

        return slice(start - 1, end - 1);
    }

    if (spec.between) {
        const start = lines.findIndex((line) => line.includes(spec.between?.start ?? ""));
        if (start === -1) {
            throw new Error(`${opName(spec)}: no line of ${spec.from} contains the start marker ${spec.between.start}`);
        }

        const offset = lines.slice(start + 1).findIndex((line) => line.includes(spec.between?.end ?? ""));
        if (offset === -1) {
            throw new Error(
                `${opName(spec)}: no line after the start marker contains the end marker ${spec.between.end}`
            );
        }

        return slice(start, start + 1 + offset);
    }

    if (!spec.symbol) {
        throw new Error(`${opName(spec)}: name the block with \`symbol\`, \`lines\` or \`between\``);
    }

    try {
        const { docStart, end, endColumn } = declarationSpan(source, spec.symbol, spec.from);
        // A block is whole lines, so code after the declaration on its last line would go with it.
        const shared = codeAfter(lines[end], endColumn);
        if (shared !== undefined) {
            throw new Error(
                `${spec.symbol} in ${spec.from} shares its last line (${end + 1}) with \`${shared}\`; put that on its own line first, or name the block with lines=<first>-<last>`
            );
        }

        return slice(docStart, end);
    } catch (error) {
        throw new Error(`${opName(spec)}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * Turn moves into the file edits the sweep engine already knows how to run atomically. A failure
 * that belongs to one move is a `MoveError` carrying that move's position in `moves`.
 */
export function expandMoves(moves: MoveSpec[], options: ExpandMovesOptions = {}): FileEdit[] {
    const cwd = options.cwd ?? process.cwd();
    // `strict`: decode fatally, so the text that is hashed and pasted is the one validation saw (one read).
    const readAbs = (abs: string, strict = false): string | undefined => {
        const planned = options.files?.get(abs);
        if (planned !== undefined) {
            return planned;
        }

        let raw: Buffer;
        try {
            raw = fs.readFileSync(abs);
        } catch {
            return undefined;
        }

        if (!strict) {
            return raw.toString("utf8");
        }

        try {
            return new TextDecoder("utf-8", { fatal: true }).decode(raw);
        } catch {
            throw new Error(
                `copy: ${path.relative(cwd, abs) || abs} is not valid UTF-8 — refusing to copy from it, because every invalid byte would silently become U+FFFD. Fix the encoding first (iconv).`
            );
        }
    };
    const edits: FileEdit[] = [];
    const planned: PlannedMove[] = [];
    // A created target's content before any op: the planner reads it, so a new PHP file is seen
    // with its `<?php` and namespace lines and its `use` lines go under them.
    const created = new Map<string, string>();
    const cutLines = new Map<string, Set<number>>();
    const pasted = new Set<string>();
    const members: MemberState = { along: blocksByRoute(moves, cwd, readAbs), last: new Map(), widened: new Set() };
    for (const [index, move] of moves.entries()) {
        try {
            planned.push(
                expandOne({
                    move,
                    index,
                    cwd,
                    readAbs,
                    created,
                    cutLines,
                    pasted,
                    members,
                    edits,
                    warn: options.onWarning,
                })
            );
        } catch (error) {
            throw error instanceof MoveError
                ? error
                : new MoveError(error instanceof Error ? error.message : String(error), index);
        }
    }

    const importEdits = planImportFixes({
        moves: planned,
        cwd,
        read: (abs) => created.get(abs) ?? readAbs(abs),
        ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
        ...(options.projectFiles === undefined ? {} : { projectFiles: options.projectFiles }),
        ...(options.isHandled === undefined ? {} : { isHandled: options.isHandled }),
    });
    // A widened move rewrites its pasted block in one op; the paste's post-condition then names
    // the rewritten text, or it would fail on the very change the batch asked for.
    for (const importEdit of importEdits) {
        for (const op of importEdit.ops ?? []) {
            if (
                !("find" in op) ||
                typeof op.find !== "string" ||
                !("replace" in op) ||
                typeof op.replace !== "string"
            ) {
                continue;
            }

            const rewritten = op.replace;
            for (const move of planned) {
                if (move.blockText !== op.find || path.resolve(cwd, importEdit.file) !== move.toAbs) {
                    continue;
                }

                const before = landmark(move.blockText);
                for (const edit of edits) {
                    if (path.resolve(cwd, edit.file) === move.toAbs && edit.expectAfter !== undefined) {
                        edit.expectAfter = edit.expectAfter.map((text) =>
                            text === before ? landmark(rewritten) : text
                        );
                    }
                }
            }
        }
    }

    // A rewrite inside pasted code (a qualified name re-pointed) changes what the paste left behind.
    // An insertion (an empty match, as the `^` that adds an import line) leaves the landmark whole.
    for (const importEdit of importEdits) {
        for (const op of importEdit.ops ?? []) {
            if (op.kind !== "regex") {
                continue;
            }

            const every = new RegExp(op.find.source, op.find.flags.includes("g") ? op.find.flags : `${op.find.flags}g`);
            const replace = op.replace;
            const rewrite = (text: string): string =>
                typeof replace === "string" ? text.replace(op.find, replace) : text.replace(op.find, replace);
            for (const edit of edits) {
                if (
                    path.resolve(cwd, edit.file) !== path.resolve(cwd, importEdit.file) ||
                    edit.expectAfter === undefined
                ) {
                    continue;
                }

                edit.expectAfter = edit.expectAfter.map((text) =>
                    [...text.matchAll(every)].some((match) => match[0] !== "") ? rewrite(text) : text
                );
            }
        }
    }

    edits.push(...importEdits);
    warnUnfollowed({ planned, cwd, options, read: (abs) => created.get(abs) ?? readAbs(abs) });
    return edits;
}

interface MemberState {
    /** The blocks that go from one source to one target, by `routeOf`. */
    along: Map<string, LocatedBlock[]>;
    /** The block that stands last in an extension this batch fills, by target and extension. */
    last: Map<string, string>;
    /** Source lines that lose their `private`, so two moves do not both edit one. */
    widened: Set<string>;
}

const routeOf = (fromAbs: string, toAbs: string): string => `${fromAbs}\0${toAbs}`;

/** Where every Swift block of the batch stands, before one of them is planned: what moves together may stay private. */
function blocksByRoute(
    moves: MoveSpec[],
    cwd: string,
    readAbs: (abs: string) => string | undefined
): Map<string, LocatedBlock[]> {
    const routes = new Map<string, LocatedBlock[]>();
    // A copy stays in the source, so it does not move with the cut blocks and hides no private name from them.
    const cuts = moves.filter((one) => one.mode !== "copy");
    for (const move of cuts.filter((one) => one.members === "extension" && one.from.endsWith(".swift"))) {
        const fromAbs = path.resolve(cwd, move.from);
        const source = readAbs(fromAbs);
        if (source === undefined) {
            continue;
        }

        const route = routeOf(fromAbs, path.resolve(cwd, move.to));
        try {
            routes.set(route, [...(routes.get(route) ?? []), locateBlock(source, move)]);
        } catch {
            // A block that cannot be located is refused by its own expansion, with the reason.
        }
    }

    return routes;
}

/**
 * A cut without `imports=fix` lands and leaves every import as it was. The answer named none of that, so a caller read
 * "ok" for files that no longer compile. Only the source and the target are read here: the search for importers took
 * 5 s in a repository of 13,000 files, and a caller that wants it asks for the fix.
 */
function warnUnfollowed({
    planned,
    cwd,
    options,
    read,
}: {
    planned: PlannedMove[];
    cwd: string;
    options: ExpandMovesOptions;
    read: (abs: string) => string | undefined;
}): void {
    const loose = planned.filter(
        (move) =>
            !move.copy &&
            !move.fixImports &&
            importLanguage(move.fromAbs) !== null &&
            importLanguage(move.fromAbs) === importLanguage(move.toAbs)
    );
    if (loose.length === 0 || options.onWarning === undefined) {
        return;
    }

    let wanted: FileEdit[];
    try {
        wanted = planImportFixes({
            moves: loose.map((move) => ({ ...move, fixImports: true, widen: true })),
            cwd,
            read,
            projectFiles: [...new Set(loose.flatMap((move) => [move.fromAbs, move.toAbs]))],
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
        options.onWarning(
            `${loose[0].label}: no import follows a move without imports=fix, and here it finds: ${reason}`
        );
        return;
    }

    const open = wanted.filter(({ file, ops = [] }) => {
        const abs = path.resolve(cwd, file);
        return ops.some((op) => !("find" in op && typeof op.find === "string" && options.isHandled?.(abs, op.find)));
    });
    const files = [...new Set(open.map(({ file }) => path.relative(cwd, path.resolve(cwd, file))))];
    if (files.length > 0) {
        options.onWarning(
            `${loose.map((move) => move.label).join(", ")}: no import follows a move without imports=fix, which would also change ${files.join(", ")} and each file that imports what moved`
        );
    }
}

/**
 * What a paste's post-condition looks for: the block's first code line, not the whole block. A
 * later op in the same batch may edit inside the pasted block (add an init, export it), and
 * the whole-block check failed exactly those batches; the first code line still proves the
 * block landed.
 */
function landmark(blockText: string): string {
    // A CRLF block's lines end in \r, and a landmark with it never matched a target that the paste joined with \n.
    const lines = blockText.split("\n").map((line) => line.replace(/\r$/, ""));
    return (
        lines.find((line) => {
            const trimmed = line.trim();
            return trimmed !== "" && !/^(?:\/\/|\/\*|\*|#)/.test(trimmed);
        }) ??
        lines[0] ??
        blockText
    );
}

interface ExpandOneParams {
    move: MoveSpec;
    index: number;
    cwd: string;
    readAbs: (abs: string, strict?: boolean) => string | undefined;
    /** Targets an earlier move in this batch creates. */
    created: Map<string, string>;
    /** Per source, the lines (blank separators included) the batch's earlier cuts take. */
    cutLines: Map<string, Set<number>>;
    /** Every target and block text the batch pastes, to name a block pasted twice. */
    pasted: Set<string>;
    members: MemberState;
    edits: FileEdit[];
    warn?: (message: string) => void;
}

function expandOne({
    move,
    index,
    cwd,
    readAbs,
    created,
    cutLines,
    pasted,
    members,
    edits,
    warn,
}: ExpandOneParams): PlannedMove {
    const fromAbs = path.resolve(cwd, move.from);
    const toAbs = path.resolve(cwd, move.to);
    // A symlink spells the same file another way; a copy "into" it edited its own source.
    if (fromAbs === toAbs || sameFile(fromAbs, toAbs)) {
        throw new Error(`${opName(move)}: \`from\` and \`to\` are the same file; use an ordinary op instead`);
    }

    const copy = move.mode === "copy";
    // A cut source is checked by the runner, which edits it; a copy source never reaches the runner, so a lossy
    // decode (every invalid byte read as U+FFFD) would be hashed and pasted as if it were the file.
    const source = readAbs(fromAbs, copy);
    if (source === undefined) {
        throw new Error(`${opName(move)}: ${move.from} does not exist`);
    }

    if (copy && move.visibility === "widen") {
        throw new Error(
            "copy: visibility=widen edits the source to export what the block reaches, and a copy never edits its source"
        );
    }

    const block = locateBlock(source, move);
    const hash = guardBlock(block, move);
    const where = `${move.symbol ?? `${block.start + 1}..${block.end + 1}`}`;
    // A copy's label carries what the caller needs to pin it: where the lines were and what they hash to.
    // A copy's label always ends with what the caller needs to pin it, also under a label of the caller's own.
    const pin = copy ? ` (${move.from}:${block.start + 1}-${block.end + 1}, sha256 ${hash.slice(0, 12)})` : "";
    const label = `${move.label ?? `${opName(move)} ${where}`}${pin}`;
    // Take one blank line with the block when it is followed by one, so a move does not leave a
    // widening gap behind every time something is lifted out.
    // The cut always takes the block's own line terminator, or an empty line stays where it was.
    // A copy has no cut: the source never enters the batch, so it stays byte for byte as it was.
    let cut = "";
    if (!copy) {
        const taken = cutLines.get(fromAbs) ?? new Set<number>();
        cutLines.set(fromAbs, taken);
        const sourceLines = source.split("\n");
        const shared = Array.from({ length: block.end - block.start + 1 }, (_, i) => block.start + i).find(
            (line) => taken.has(line) && sourceLines[line].trim() !== ""
        );
        if (shared !== undefined) {
            throw new Error(
                `move: ${move.from} line ${shared + 1} is already cut by an earlier move of this batch; a line can leave its file once, so drop one of the two moves or narrow its lines=`
            );
        }

        cut = cutFor(source, block, taken);
        // Cut by CONTENT, not by line number. The block text was just read from the file, so it is
        // exact; if the file moved under us between locating and applying, this MISSes and the
        // batch fails instead of cutting whatever now sits at those lines.
        edits.push({
            file: move.from,
            ops: [{ find: cut, replace: "", label: `${label}: cut` }],
            absentAfter: [block.text],
        });
    }

    const anchor = move.at ?? "end";
    // A target that does not exist yet is created by its first move, so a split into a new
    // file is one batch. Its first block starts the file instead of following a blank line.
    const targetIsNew = !created.has(toAbs) && readAbs(toAbs) === undefined;
    if (targetIsNew && anchor !== "end") {
        throw new Error(
            `${opName(move)}: ${move.to} does not exist yet, so it has no anchor for at=; drop at= to create it`
        );
    }

    // A new PHP file is code only after `<?php`, its namespace and the source's strict types.
    const createWith =
        move.createWith ?? (targetIsNew && toAbs.endsWith(".php") ? phpPreamble(toAbs, source) : undefined);
    // No blank line goes above the block when the new file is empty, or its header already ends with one (a PHP
    // preamble does), or the file got two.
    const startsFile = targetIsNew && ((createWith ?? "") === "" || (createWith ?? "").endsWith("\n\n"));
    if (targetIsNew) {
        created.set(toAbs, createWith ?? "");
    }

    let replaced: LocatedBlock | undefined;
    if (typeof anchor === "object" && "replace" in anchor) {
        const targetSource = created.has(toAbs) ? undefined : readAbs(toAbs);
        if (targetSource === undefined) {
            throw new Error(`${opName(move)}: ${move.to} does not exist yet, so there is nothing to replace in it`);
        }

        replaced = locateBlock(targetSource, {
            from: move.to,
            to: move.from,
            ...(move.mode === undefined ? {} : { mode: move.mode }),
            ...("symbol" in anchor.replace ? { symbol: anchor.replace.symbol } : { between: anchor.replace.between }),
        });
        // The swap is a literal find of the located text: a second copy of it (an example in a comment, a twin
        // declaration) would make that find miss, or, after an earlier op removed the located one, hit the twin.
        // Counted the way the editor's wholeLines search counts, so the check and the swap agree.
        const occurrences = lineStartOffsets(targetSource, replaced.text).length;
        if (occurrences !== 1) {
            throw new Error(
                `${opName(move)}: the text of the declaration to replace occurs ${occurrences} times in ${move.to}, and a replace needs it exactly once`
            );
        }
    }

    const pastedKey = `${toAbs}\0${block.text}`;
    if (pasted.has(pastedKey)) {
        warn?.(`${label}: this batch pastes the same block into ${move.to} more than once`);
    }

    pasted.add(pastedKey);
    const member = memberOf({ move, source, block, fromAbs, toAbs, anchor, label, state: members, edits, warn });
    const extension = member === null ? "" : `${toAbs}\0${member.home.header}`;
    const text = member?.text ?? block.text;
    if (replaced === undefined && member === null && move.symbol !== undefined && !targetIsNew) {
        const targetText = created.get(toAbs) ?? readAbs(toAbs) ?? "";
        if (targetText.split("\n").some((line) => DECLARATION(move.symbol ?? "").test(line))) {
            warn?.(
                `${label}: ${move.to} already declares ${move.symbol}, so it will hold two; add at=replace (body ${move.symbol}) to swap the old one`
            );
        }
    }

    // A replace with the text the target already holds has nothing to do: a re-run of a landed spec is not a failure.
    if (replaced !== undefined && replaced.text === block.text) {
        warn?.(`${label}: ${move.to} already holds this exact block, so nothing is pasted`);
    } else {
        const origin: PastedBlock = {
            mode: copy ? "copy" : "cut",
            from: move.from,
            lines: [block.start + 1, block.end + 1],
            sha256: hash,
        };
        edits.push({
            file: move.to,
            ...(targetIsNew ? { createWith: createWith ?? "" } : {}),
            ops: [
                member === null
                    ? pasteOp({ anchor, replaced, block, label, startsFile, target: readAbs(toAbs), pasted: origin })
                    : pasteMember({
                          target: readAbs(toAbs),
                          home: member.home,
                          text,
                          previous: members.last.get(extension),
                          startsFile,
                          label: `${label}: paste into ${member.home.header}`,
                          pasted: origin,
                      }),
            ],
            expectAfter: [landmark(text)],
        });
        if (member !== null) {
            members.last.set(extension, text);
        }
    }

    return {
        index,
        from: move.from,
        to: move.to,
        fromAbs,
        toAbs,
        blockText: block.text,
        startLine: block.start + 1,
        endLine: block.end + 1,
        cutText: cut,
        copy,
        ...(replaced === undefined ? {} : { replacedText: replaced.text }),
        fixImports: move.imports === "fix",
        widen: move.visibility === "widen",
        marker: markerFor(move),
        label,
    };
}

/** How a block that is cut out of a Swift type lands in an extension of it; null when it is pasted as it is. */
function memberOf({
    move,
    source,
    block,
    fromAbs,
    toAbs,
    anchor,
    label,
    state,
    edits,
    warn,
}: {
    move: MoveSpec;
    source: string;
    block: LocatedBlock;
    fromAbs: string;
    toAbs: string;
    anchor: MoveAnchor;
    label: string;
    state: MemberState;
    edits: FileEdit[];
    warn?: (message: string) => void;
}): SwiftMemberMove | null {
    if (!fromAbs.endsWith(".swift") || !toAbs.endsWith(".swift")) {
        return null;
    }

    if (anchor !== "end") {
        // The text goes to the named line, which may stand inside of the type or not. A reorder in one file is no news.
        const home = fromAbs === toAbs ? null : swiftTypeAt(source, block.start);
        if (home !== null) {
            warn?.(
                `${label}: it is a member of ${home}, and with "at" other than the end it goes to that line as it is, without an extension and without the member checks; see that the place in ${move.to} is inside of ${home}, or move it to the end`
            );
        }

        return null;
    }

    if (move.members !== "extension" || move.mode === "copy") {
        const home = swiftTypeAt(source, block.start);
        if (home !== null) {
            warn?.(
                `${label}: it is a member of ${home}, and in ${move.to} it stands outside of every type; put "extension ${home} {" and "}" around it`
            );
        }

        return null;
    }

    const route = state.along.get(routeOf(fromAbs, toAbs)) ?? [];
    const plan = planSwiftMember({
        source,
        block,
        from: move.from,
        to: move.to,
        widen: move.visibility === "widen",
        along: route.filter((other) => other.start !== block.start),
    });
    const ops = (plan?.sourceOps ?? []).flatMap(({ line, op }) => {
        const key = `${fromAbs}\0${line}`;
        if (state.widened.has(key)) {
            return [];
        }

        state.widened.add(key);
        return [op];
    });
    if (ops.length > 0) {
        edits.push({ file: move.from, ops });
    }

    return plan;
}
interface PasteParams {
    anchor: MoveAnchor;
    /** The target block `at: { replace }` swaps out. */
    replaced: LocatedBlock | undefined;
    block: LocatedBlock;
    label: string;
    startsFile: boolean;
    target: string | undefined;
    /** Where the block came from, reported on the op's result. */
    pasted: PastedBlock;
}

/** The one op that puts the block into the target. */
function pasteOp({ anchor, replaced, block, label, startsFile, target, pasted }: PasteParams): Op {
    if (replaced !== undefined) {
        // The located block starts a line; a copy of its text inside a string or a comment line does not.
        return { find: replaced.text, replace: block.text, wholeLines: true, label: `${label}: replace`, pasted };
    }

    if (anchor === "end") {
        return {
            kind: "append",
            text: startsFile ? `${block.text}\n` : `\n${block.text}\n`,
            label: `${label}: paste`,
            pasted,
        };
    }

    if ("after" in anchor) {
        return {
            kind: "insertAfter",
            anchor: anchor.after,
            text: `\n${block.text}\n`,
            label: `${label}: paste`,
            pasted,
        };
    }

    if ("before" in anchor) {
        return {
            kind: "insertBefore",
            anchor: beforeAnchor(target, anchor.before),
            text: `${block.text}\n\n`,
            label: `${label}: paste`,
            pasted,
        };
    }

    throw new Error("move: a replace anchor needs a located target block");
}

/**
 * Two paths that name one file: a symlink, a hard link, or a case-folded spelling. Compared by device and inode, so a
 * copy "into" another name of its own source is refused. A path that does not exist yet is never the same file.
 */
function sameFile(a: string, b: string): boolean {
    try {
        const one = fs.statSync(a);
        const two = fs.statSync(b);
        return one.dev === two.dev && one.ino === two.ino;
    } catch {
        return false;
    }
}

/**
 * Refuses a block that no longer is what the caller read: the lines moved, or the file changed
 * since. Returns the full sha256 of the block, which a copy puts into its label.
 */
function guardBlock(block: LocatedBlock, move: MoveSpec): string {
    const hash = createHash("sha256").update(block.text).digest("hex");
    const first = (block.text.split("\n").find((line) => line.trim() !== "") ?? "").trim();
    const what = `${opName(move)}: ${move.from} lines ${block.start + 1}-${block.end + 1}`;
    if (move.sha256 !== undefined) {
        const wanted = move.sha256.trim().toLowerCase();
        if (!/^[0-9a-f]{8,64}$/.test(wanted)) {
            throw new Error(`${what}: sha256 takes 8 to 64 hex characters of the block's hash, got "${move.sha256}"`);
        }

        if (!hash.startsWith(wanted)) {
            throw new Error(
                `${what} hash to ${hash.slice(0, Math.max(12, wanted.length))}, not ${wanted}; the file changed since it was read. The block starts with: ${first}. Re-read the block, then dry-run again for its new hash`
            );
        }
    }

    if (move.expectStart !== undefined && !block.text.startsWith(move.expectStart)) {
        throw new Error(`${what} do not start with the expected text; the block starts with: ${first}`);
    }

    return hash;
}

/** The move as the spec marker that would produce it. */
function markerFor(move: MoveSpec): string {
    const what =
        move.symbol !== undefined
            ? `symbol=${move.symbol}`
            : move.lines !== undefined
              ? `lines=${move.lines[0]}-${move.lines[1]}`
              : "";
    const at =
        move.at === undefined || move.at === "end"
            ? ""
            : "after" in move.at
              ? " at=after"
              : "before" in move.at
                ? " at=before"
                : " at=replace";
    const guard = move.sha256 === undefined ? "" : ` sha256=${move.sha256}`;
    const imports = move.imports === "fix" ? " imports=fix" : "";
    const line = `<<< ${opName(move)} to=${move.to} ${what}${guard}${at}${imports}${move.visibility === "widen" ? " visibility=widen" : ""}`;
    // An at= marker is only complete with its body (the anchor, or the target name of a replace).
    const body =
        move.at === undefined || move.at === "end"
            ? undefined
            : "after" in move.at
              ? move.at.after
              : "before" in move.at
                ? move.at.before
                : "symbol" in move.at.replace
                  ? move.at.replace.symbol
                  : undefined;
    return body === undefined ? line : `${line}\n${body}\n>>>`;
}
