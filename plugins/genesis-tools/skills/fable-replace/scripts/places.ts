/**
 * fable-replace — AN EDIT BY NAME. `{ symbol: "parseRow", part: "body", replace }` and `{ heading: "## State", append }`
 * name the place instead of quoting it. The parts of a declaration, from the top:
 *
 *     /** What it does. *\/            doc        the comment above, `///` and `//` lines too
 *     @logged                                    attributes and decorators: only "whole" holds them
 *     export async function parseRow(            signature: from the first modifier to the text before the `{`
 *         line: string, strict = false           params: between the parentheses
 *     ): Row {
 *         return split(line);                    body: between the braces; the braces, the header and the doc stay
 *     }
 *                                                whole: all of it, doc comment and attributes included
 *
 * The danger of a name is that it always matches. A quote fails when somebody changed the text, a name does not, and the
 * change is lost without a word. So a replace by name needs `was`, the caller's proof of what it read (docs/adr/0160).
 */

import * as path from "node:path";
import { opDesc } from "./internal";
import { codeMask } from "./lexical";
import { findDeclaration } from "./places-code";
import { findSection } from "./places-headings";
import { changedLines, countLines, fitSection, fitTo, settled, tokenOf } from "./places-text";
import type { AppliedOp, PlaceOp, PlacePart } from "./types";

/** How a new text is written into a part. */
type Mode = "lines" | "inline" | "block" | "doc";

export interface PartRange {
    from: number;
    to: number;
    indent: string;
    mode?: Mode;
    /** Of a block: the indentation of its closing brace. */
    closing?: string;
    /** What goes between the place and the first text of a part that is empty. */
    empty?: string;
}

export interface FoundPlace {
    /** `Model.reset`, `## State`. */
    name: string;
    kind: string;
    /** 0-based: the first line of the declaration itself, below its comment. */
    line: number;
    lastLine: number;
    parts: Partial<Record<PlacePart, PartRange>>;
    /** A property of an object literal: a comma stands between it and its neighbour. */
    listed?: boolean;
}

const MARKDOWN = /\.(?:md|mdx|markdown|mdc)$/i;
const SYMBOL_PARTS: PlacePart[] = ["whole", "doc", "signature", "params", "body"];
const TOKEN = /^[0-9a-f]{8,64}$/i;
const SHOWN = 60;
/** A part of this many lines that loses or gains more than two thirds is worth a second look. */
const LARGE = 10;

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split("\n").length;

/** The place an op names. Throws with the reason when there is none, or more than one. */
export const findPlace = (
    text: string,
    op: Pick<PlaceOp, "symbol" | "heading" | "atLine">,
    file: string
): FoundPlace => {
    if (op.heading !== undefined) {
        if (!MARKDOWN.test(file)) {
            throw new Error(`heading works in Markdown, not in ${path.basename(file)}`);
        }

        return findSection(text, op.heading);
    }

    return findDeclaration({ text, symbol: op.symbol ?? "", file, atLine: op.atLine });
};

const partOf = (place: FoundPlace, part: PlacePart): PartRange => {
    const range = place.parts[part];
    if (range === undefined) {
        const known = Object.keys(place.parts).join(", ");
        throw new Error(`${place.name} (${place.kind}) has no part "${part}"; it has ${known}`);
    }

    return range;
};

const numbered = (text: string, from: number): string => {
    const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const shown = lines.slice(0, SHOWN).map((line, index) => `${from + index}| ${line}`);
    return [...shown, ...(lines.length > SHOWN ? [`… ${lines.length - SHOWN} more lines`] : [])].join("\n");
};

/** What stands in a part now, with the token that proves a caller saw it. */
export const showPlace = (
    text: string,
    op: Pick<PlaceOp, "symbol" | "heading" | "atLine" | "part">,
    file: string
): { name: string; part: PlacePart; lines: string; was: string; text: string } => {
    const place = findPlace(text, op, file);
    const part = op.part ?? "whole";
    const range = partOf(place, part);
    const now = text.slice(range.from, range.to);
    const first = lineAt(text, range.from + (now.length - now.replace(/^\s*\n/, "").length));
    return {
        name: place.name,
        part,
        lines: `${first}-${first + Math.max(countLines(now), 1) - 1}`,
        was: tokenOf(now),
        text: settled(now),
    };
};

/**
 * Why the caller may not replace this text, or null. `was` is the token of the part, its text, or the whole file as the
 * caller read it: a script holds that in a variable, so the proof costs no tokens.
 */
const guard = (
    op: PlaceOp,
    { now, line, file, part, name }: { now: string; line: number; file: string; part: PlacePart; name: string }
): string | null => {
    const token = tokenOf(now);
    const what = `${name} (${part})`;
    const current = `was: "${token}" stands for this text:\n${numbered(settled(now), line)}`;
    if (op.was === undefined) {
        return `a replace by name needs was, the proof that you know what stands in ${what} now. ${current}`;
    }

    // The text itself is a proof, also one that looks like a token.
    if (settled(op.was) === settled(now)) {
        return null;
    }

    if (TOKEN.test(op.was)) {
        return token.startsWith(op.was.toLowerCase().slice(0, 8))
            ? null
            : `${what} is not the text that was "${op.was}" stands for: somebody changed it. ${current}`;
    }

    let then = op.was;
    // A whole file as the caller read it. The line may have moved, so the name alone is tried first, then the line that
    // picks one of several declarations.
    for (const atLine of [undefined, op.atLine]) {
        try {
            const place = findPlace(op.was, { ...op, atLine }, file);
            const range = partOf(place, part);
            then = op.was.slice(range.from, range.to);
            break;
        } catch {
            // Not a whole file that holds the name: then it is the text of the part itself, and it differs.
        }
    }

    if (settled(then) === settled(now)) {
        return null;
    }

    return `${what} changed after you read it (- as you read it, + now):\n${changedLines(then, now)}\nKeep that change in your new text, then send was: "${token}"`;
};

const unwrapped = (text: string, open: string, close: string, file: string): string => {
    const body = text.trim();
    if (!body.startsWith(open) || !body.endsWith(close)) {
        return text;
    }

    // A delimiter in a string or a comment opens and closes nothing.
    const code = codeMask(body, file) ?? body;
    let depth = 0;
    for (let at = 0; at < body.length; at++) {
        depth += code[at] === open ? 1 : code[at] === close ? -1 : 0;
        if (depth === 0) {
            return at === body.length - 1 ? body.slice(1, -1) : text;
        }
    }

    return text;
};

const render = (
    range: PartRange,
    { part, text, file, section }: { part: PlacePart; text: string; file: string; section: boolean }
): string => {
    const fit = (body: string): string => (section ? fitSection(body) : fitTo(body, range.indent, file));
    switch (range.mode ?? "lines") {
        case "block": {
            const body = unwrapped(text, "{", "}", file);
            return body.trim() === "" ? "" : `\n${fit(body)}\n${range.closing ?? ""}`;
        }
        case "inline": {
            const body = part === "params" ? unwrapped(text, "(", ")", file) : text.replace(/\s*\{\s*$/, "");
            return fit(body).trimStart();
        }
        case "doc":
            return text.trim() === "" ? "" : `${fit(text)}\n`;
        default:
            return text.trim() === "" ? "" : `${range.empty ?? ""}${fit(text)}`;
    }
};

const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s/;
const sameKind = (above: string, below: string): boolean =>
    (LIST_LINE.test(above) && LIST_LINE.test(below)) || (/^\s*\|/.test(above) && /^\s*\|/.test(below));

/** The new content and what the caller should read about it. */
interface Placed {
    content: string;
    at: number;
    removed: number;
    added: number;
    note?: string;
    warning?: string;
}

const splice = (content: string, from: number, to: number, text: string): Placed => ({
    content: `${content.slice(0, from)}${text}${content.slice(to)}`,
    at: from,
    removed: to - from,
    added: text.length,
});

/** The property with a comma after its last character of code, so it is not lost in a comment. */
const withComma = (text: string, file: string): string => {
    const code = (codeMask(text, file) ?? text).trimEnd().length;
    return code === 0 || text[code - 1] === "," ? text : `${text.slice(0, code)},${text.slice(code)}`;
};

const insert = (content: string, place: FoundPlace, op: PlaceOp, file: string): Placed => {
    const whole = partOf(place, "whole");
    const { indent } = whole;
    const given = op.before ?? op.after ?? op.append ?? "";
    const text = place.kind === "section" ? fitSection(given) : fitTo(given, indent, file);
    if (op.append !== undefined) {
        const above = content.slice(whole.from, whole.to).split("\n").at(-1) ?? "";
        const gap = sameKind(above, text.split("\n")[0]) ? "\n" : "\n\n";
        return splice(content, whole.to, whole.to, `${gap}${text}`);
    }

    // One-line neighbours without an empty line between them stay together.
    const tight =
        !text.includes("\n") && place.kind !== "section" && !content.slice(whole.from, whole.to).includes("\n");
    const gap = tight ? "\n" : "\n\n";
    if (place.listed === true) {
        if (op.before !== undefined) {
            return splice(content, whole.from, whole.from, `${withComma(text, file)}${gap}`);
        }

        const comma = /^[ \t]*,/.exec(content.slice(whole.to))?.[0].length;
        return comma === undefined
            ? splice(content, whole.to, whole.to, `,${gap}${text}`)
            : splice(content, whole.to + comma, whole.to + comma, `${gap}${withComma(text, file)}`);
    }

    return op.before === undefined
        ? splice(content, whole.to, whole.to, `${gap}${text}`)
        : splice(content, whole.from, whole.from, `${text}${gap}`);
};

/** The comments, attributes and decorators in front of a declaration. */
const LEAD = /^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|@[\w.]+(?:\([^\n]*\))?))*/;
/** A block comment, or a run of line comments. `https://` in a string is none. */
const COMMENT = /\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/[^\n]*(?:\n[ \t]*\/\/[^\n]*)*/gm;
const QUOTED = 80;

const commentsIn = (text: string): string[] =>
    [...text.matchAll(COMMENT)].map(([comment]) => comment.replace(/\s+/g, " ").trim());

/** What a new text drops without a word: the comment above, attributes, and comments between the lines. */
const lostWith = (content: string, place: FoundPlace, part: PlacePart, text: string): string[] => {
    const { doc, signature } = place.parts;
    const range = partOf(place, part);
    const lost: string[] = [];
    let before = content.slice(range.from, range.to);
    let after = text;
    if (part === "whole" && doc !== undefined && signature !== undefined) {
        const lead = LEAD.exec(text)?.[0] ?? "";
        if (doc.to > doc.from && !/\/\*|\/\/|#(?!\[)/.test(lead)) {
            lost.push(`the doc comment of ${place.name} is gone: "whole" replaces it too`);
        }

        const attributes = content.slice(doc.to, signature.from).match(/(?<=^|\s)(?:@[\w.]+|#\[\s*[\w\\]+)/g) ?? [];
        const gone = attributes.filter((name) => !text.includes(name));
        if (gone.length > 0) {
            lost.push(`${gone.join(", ")} of ${place.name} is gone too`);
        }

        before = content.slice(signature.from, range.to);
        after = text.slice(lead.length);
    }

    const kept = commentsIn(after);
    const were = commentsIn(before);
    const count = were.length - kept.length;
    const first = were.find((comment) => !kept.includes(comment));
    if (count > 0 && first !== undefined) {
        const quote = `"${first.length > QUOTED ? `${first.slice(0, QUOTED)}…` : first}"`;
        lost.push(
            count === 1
                ? `a comment inside ${place.name} is gone: ${quote}`
                : `${count} comments inside ${place.name} are gone, the first: ${quote}`
        );
    }

    return lost;
};

const replace = (content: string, place: FoundPlace, op: PlaceOp, file: string): Placed => {
    const part = op.part ?? "whole";
    const range = partOf(place, part);
    const now = content.slice(range.from, range.to);
    const text = render(range, { part, text: op.replace ?? "", file, section: place.kind === "section" });
    let { to } = range;
    // A part of whole lines that goes away takes its line end and one empty line along.
    if (text === "" && (range.mode ?? "lines") === "lines") {
        to += /^\r?\n(?:[ \t]*\r?\n)?/.exec(content.slice(to))?.[0].length ?? 0;
    }

    const placed = splice(content, range.from, to, text);
    const before = countLines(now);
    const after = countLines(text);
    const what = `${place.name} (${part})`;
    const problems: string[] = [];
    if (Math.max(before, after) >= LARGE && (after * 3 < before || before * 3 < after)) {
        problems.push(`${what} went from ${before} lines to ${after}`);
    }

    if (part === "whole" && text !== "" && place.kind !== "section") {
        let declared: string | undefined;
        try {
            declared = findPlace(placed.content, { ...op, atLine: undefined }, file).name;
        } catch {
            declared = undefined;
        }

        if (declared !== place.name) {
            problems.push(`the new text does not declare ${place.name} any more`);
        }
    }

    // An empty text is a removal: the caller asked for it.
    if ((part === "whole" || part === "body") && text.trim() !== "" && place.kind !== "section") {
        problems.push(...lostWith(content, place, part, text));
    }

    return {
        ...placed,
        ...(before + after > 6 ? { note: `${what}: ${before} lines became ${after}` } : {}),
        ...(problems.length > 0
            ? { warning: `${problems.join("; ")}. Read the new text, and undo the run when that is not meant` }
            : {}),
    };
};

const problemOf = (op: PlaceOp): string | null => {
    const actions = [op.replace, op.append, op.before, op.after].filter((text) => text !== undefined);
    if (actions.length !== 1) {
        return "a place takes one of replace, append, insertBefore or insertAfter";
    }

    if (op.append !== undefined && op.heading === undefined) {
        return "append adds to a section (heading); for a symbol use insertAfter: { symbol }";
    }

    if (op.replace === undefined) {
        return null;
    }

    const parts = op.heading === undefined ? SYMBOL_PARTS : (["whole", "body"] as PlacePart[]);
    if (op.part === undefined || !parts.includes(op.part)) {
        const meaning =
            op.heading === undefined
                ? "body: between the braces; signature: the header before them; params; doc: the comment above; whole: all of it, comment and attributes too"
                : "body: all below the heading, sub-headings too; whole: the heading as well";
        return `replace needs part, one of ${parts.join(", ")} (${meaning})`;
    }

    return op.part === "doc" && op.replace.trim() !== "" && !/^\s*(?:\/\*|\/\/|#)/.test(op.replace)
        ? "part doc takes the whole comment, with its /** and */"
        : null;
};

export const applyPlace = (content: string, op: PlaceOp, file: string | undefined): AppliedOp => {
    const desc = opDesc(op);
    const miss = (reason: string, line?: number): AppliedOp => ({
        content,
        result: { status: "MISS", desc, reason, lines: line === undefined ? [] : [line] },
    });
    const problem = file === undefined ? "a place needs the path of the file" : problemOf(op);
    if (file === undefined || problem !== null) {
        return miss(problem ?? "");
    }

    let place: FoundPlace;
    try {
        place = findPlace(content, op, file);
        const line = place.line + 1;
        if (op.replace !== undefined) {
            const part = op.part ?? "whole";
            const range = partOf(place, part);
            const now = content.slice(range.from, range.to);
            const first = lineAt(content, range.from + (now.length - now.replace(/^\s*\n/, "").length));
            const refusal = guard(op, { now, line: first, file, part, name: place.name });
            if (refusal !== null) {
                return miss(refusal, line);
            }
        }

        const crlf = content.includes("\r\n");
        const placed = op.replace === undefined ? insert(content, place, op, file) : replace(content, place, op, file);
        const added = placed.content.slice(placed.at, placed.at + placed.added);
        const text = crlf ? added.replace(/\r?\n/g, "\r\n") : added;
        return {
            content: `${placed.content.slice(0, placed.at)}${text}${placed.content.slice(placed.at + placed.added)}`,
            result: {
                status: "OK",
                desc,
                lines: [line],
                ...(placed.note === undefined ? {} : { note: placed.note }),
                ...(placed.warning === undefined ? {} : { warning: placed.warning }),
            },
            splices: [{ at: placed.at, removed: placed.removed, added: text.length }],
        };
    } catch (error) {
        return miss(error instanceof Error ? error.message : String(error));
    }
};
