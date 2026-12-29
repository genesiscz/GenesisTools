/**
 * fable-replace — EDITING THE TEXT OF ONE FILE. Everything here is pure: string in,
 * string out, no filesystem.
 *
 * These are the ops you put in a FileEdit's `ops` array: literal (the workhorse),
 * regex, deleteBlock/replaceBlock, insertBefore/insertAfter, fuzzy, rewrite. Every op is
 * VERIFIED — a literal op with the default `count: 1` requires the needle exactly
 * once, so a stale assumption is a loud MISS, never a silent no-op.
 *
 * Prefer literal over regex. Paste the exact current text, indentation included.
 */

import { createHash } from "node:crypto";
import { applyDeleteLines, applyDropComments } from "./comments";
import { applyImports } from "./imports-op";
import {
    countOccurrences,
    dominantEol,
    escapeRegex,
    lineStartOffsets,
    linesAt,
    matchLines,
    nthIndexOf,
    occurrenceOffsets,
    opDesc,
    preview,
} from "./internal";
import { looseMatch } from "./loose-match";
import { nearestText, placesOf } from "./nearest";
import { applyPlace } from "./places";
import type {
    AppendOp,
    AppliedOp,
    DeleteBlockOp,
    DropJsdocParams,
    DropParams,
    FuzzyOp,
    InsertLinesOp,
    InsertOp,
    LiteralOp,
    LiteralSugarParams,
    NearestHintParams,
    Op,
    OpResult,
    RegexOp,
    ReplaceBlockOp,
    RewriteOp,
    Splice,
} from "./types";

/** What the ops before this one did to the buffer, so a MISS can tell "re-run" from "consumed". */
interface BatchContext {
    original: string;
    producedBy?: { index: number; desc: string };
    /** Null once an op changed the text without saying where. */
    kept: Kept[] | null;
}

/** A stretch of the original file that no op has touched: `length` characters at `orig` that now stand at `cur`. */
interface Kept {
    cur: number;
    orig: number;
    length: number;
}

/** `kept` after the cuts of one op. Both lists ascend, so one pass does it: a sweep can cut at thousands of places. */
const cutKept = (kept: Kept[], splices: Splice[]): Kept[] => {
    const next: Kept[] = [];
    const keep = ({ cur, orig, length }: Kept): void => {
        const last = next.at(-1);
        if (last !== undefined && last.cur + last.length === cur && last.orig + last.length === orig) {
            last.length += length;
        } else if (length > 0) {
            next.push({ cur, orig, length });
        }
    };
    let shift = 0;
    let index = 0;
    for (const part of kept) {
        const end = part.cur + part.length;
        let from = part.cur;
        while (index < splices.length && splices[index].at + splices[index].removed <= from) {
            shift += splices[index].added - splices[index].removed;
            index += 1;
        }

        while (index < splices.length && splices[index].at < end) {
            const { at, removed, added } = splices[index];
            if (at > from) {
                keep({ cur: from + shift, orig: part.orig + from - part.cur, length: at - from });
            }

            from = Math.min(at + removed, end);
            if (at + removed >= end) {
                // It can reach into the next stretch, so that one consumes it.
                break;
            }

            shift += added - removed;
            index += 1;
        }

        if (from < end) {
            keep({ cur: from + shift, orig: part.orig + from - part.cur, length: end - from });
        }
    }

    return next;
};

/**
 * The caller writes all ops of a file from the text it read, so a needle that is unique there means that place, also
 * when an op above wrote a second copy. Answers the offsets that are the file's own, each with its line in the file
 * before the run; null when the ops above left no doubt or no trace.
 */
const ownPlaces = ({
    offsets,
    length,
    batch,
}: {
    offsets: number[];
    length: number;
    batch?: BatchContext;
}): { at: number; line: number }[] | null => {
    if (batch === undefined || batch.kept === null || batch.producedBy === undefined) {
        return null;
    }

    const { kept, original } = batch;
    const own: number[] = [];
    const origins: number[] = [];
    let index = 0;
    for (const at of offsets) {
        while (index < kept.length && kept[index].cur + kept[index].length < at + length) {
            index += 1;
        }

        if (index < kept.length && kept[index].cur <= at) {
            own.push(at);
            origins.push(kept[index].orig + at - kept[index].cur);
        }
    }

    const lines = linesAt(original, origins);
    return own.map((at, place) => ({ at, line: lines[place] }));
};

/** Where an op's text was found, for a miss: in the file as the caller read it, apart from what this run wrote. */
const foundWhere = ({
    found,
    lines,
    own,
}: {
    found: number;
    lines: number[];
    own: { line: number }[] | null;
}): string => {
    if (own === null || own.length === found) {
        return `found ${found} at line(s) ${lineList(own === null ? lines : own.map(({ line }) => line))}`;
    }

    const mine =
        own.length === 0
            ? "none in the file"
            : `${own.length} in the file at line(s) ${lineList(own.map(({ line }) => line))}`;
    return `found ${found}: ${mine}, ${found - own.length} in text that the ops above it wrote`;
};

const ownPlaceNote = (desc: string, lines: number[]): string =>
    `${desc}: took the text the file had at line ${lineList(lines)}, not the copy that an op above it wrote`;

/** Splice `replacement` over `length` characters at each offset, from the end so offsets stay valid. */
const replaceAtOffsets = ({
    content,
    offsets,
    length,
    replacement,
}: {
    content: string;
    offsets: number[];
    length: number;
    replacement: string;
}): string => {
    let out = content;
    for (const at of [...offsets].reverse()) {
        out = out.slice(0, at) + replacement + out.slice(at + length);
    }
    return out;
};

const applyLiteral = (content: string, op: LiteralOp, batch?: BatchContext, file?: string): AppliedOp => {
    const desc = opDesc(op);
    // `wholeLines` (what `<<< delete` compiles to) counts only occurrences that start a
    // line: "foo" inside "notfoo" used to match, report OK, and leave "not" behind.
    const atLineStarts = op.wholeLines === true;
    const offsets = atLineStarts ? lineStartOffsets(content, op.find) : occurrenceOffsets(content, op.find);
    const found = offsets.length;
    const lines = linesAt(content, offsets);
    const want = op.count ?? 1;
    const own = ownPlaces({ offsets, length: op.find.length, batch });
    /** Replace at these offsets of `offsets` and say where. */
    const replaceAt = (at: number[], where: number[], note?: string): AppliedOp => ({
        content: replaceAtOffsets({ content, offsets: at, length: op.find.length, replacement: op.replace }),
        result: { status: "OK", desc, found: at.length, lines: where, ...(note === undefined ? {} : { note }) },
        splices: at.map((offset) => ({ at: offset, removed: op.find.length, added: op.replace.length })),
    });
    if (op.atLine !== undefined && op.find !== op.replace && found > 0) {
        // Without the map to the file as it was read, a line number would pick an occurrence of the changed text.
        if (batch?.kept === null) {
            const reason = `atLine ${op.atLine} names a line of the file as it was read, but an op above changed the text without saying where: send this op before that one, or add surrounding context instead`;
            return { content, result: { status: op.optional ? "SKIP" : "MISS", desc, reason, found, lines } };
        }

        const places = own ?? offsets.map((at, index) => ({ at, line: lines[index] }));
        const here = places.filter(({ line }) => line === op.atLine);
        if (here.length === 1) {
            return replaceAt([here[0].at], [op.atLine]);
        }

        const reason =
            here.length === 0
                ? `no occurrence starts at line ${op.atLine}; ${foundWhere({ found, lines, own })}`
                : `${here.length} occurrences start at line ${op.atLine} — add surrounding context to disambiguate`;
        return { content, result: { status: op.optional ? "SKIP" : "MISS", desc, reason, found, lines } };
    }

    if (op.find === op.replace) {
        // Refused like a MISS, but named apart: the needle matched, the op itself changes nothing.
        return { content, result: { status: "NOOP", desc, reason: "find === replace (no-op edit)", found, lines } };
    }

    if (found === 0) {
        // Only a plain edit of one place: a count, a delete of whole lines and an optional op mean the exact text.
        const plain = want === 1 && !atLineStarts && op.optional !== true && op.atLine === undefined;
        const loose = plain ? looseMatch({ content, find: op.find, replace: op.replace, file }) : null;
        if (loose !== null) {
            const [first, last] = loose.lines;
            return {
                content: content.slice(0, loose.from) + loose.text + content.slice(loose.to),
                result: {
                    status: "OK",
                    desc,
                    found: 1,
                    lines: [first],
                    warning: `line ${first === last ? first : `${first}-${last}`}: your find differs from the file in white space only, so it was taken: "${preview(op.find.trim(), 60)}". Look at the new text there`,
                },
                splices: [{ at: loose.from, removed: loose.to - loose.from, added: loose.text.length }],
            };
        }

        const midLine = atLineStarts ? countOccurrences(content, op.find) : 0;
        const where =
            midLine > 0
                ? `needle occurs ${midLine}× but never at the start of a line (a delete body must be whole lines).`
                : `needle not found. ${nearestHint({
                      content,
                      needle: op.find,
                      replacement: op.replace,
                      expected: want,
                      original: batch?.original,
                      producedBy: batch?.producedBy,
                  })}`;
        return { content, result: { status: op.optional ? "SKIP" : "MISS", desc, reason: where, found, lines } };
    }

    if (want === "all" || found === want) {
        return replaceAt(offsets, lines);
    }

    if (own !== null && own.length === want) {
        const where = own.map(({ line }) => line);
        return replaceAt(
            own.map(({ at }) => at),
            where,
            ownPlaceNote(desc, where)
        );
    }

    return {
        content,
        result: {
            status: op.optional ? "SKIP" : "MISS",
            desc,
            reason: `expected exactly ${want} occurrence(s), ${foundWhere({ found, lines, own })} — ${placesOf(content, lines)}. Take one with at: <line>, or all with count: ${found}`,
            found,
            lines,
        },
    };
};

const LARGE_MATCH_LINES = 40;

/** A lazy pattern that starts at an earlier place than meant takes everything up to its end, and still answers OK. */
const largeRemoval = (content: string, op: RegexOp): string | undefined => {
    const kept = typeof op.replace === "string" ? op.replace.split("\n").length : 0;
    for (const match of content.matchAll(new RegExp(op.find.source, `${op.find.flags.replace("g", "")}g`))) {
        const lines = match[0].split("\n");
        if (lines.length > LARGE_MATCH_LINES && kept * 2 < lines.length) {
            const [first] = linesAt(content, [match.index ?? 0]);
            return `one match of the regex took ${lines.length} lines, from line ${first} ("${preview(lines[0].trim(), 50)}") to "${preview(lines[lines.length - 1].trim(), 50)}". Undo the run when it started too early`;
        }
    }

    return undefined;
};
const applyRegex = (content: string, op: RegexOp): AppliedOp => {
    const desc = opDesc(op);
    const global = op.find.global ? op.find : new RegExp(op.find.source, `${op.find.flags}g`);
    // A fresh copy for the scan: matchAll starts at the regex's own lastIndex.
    const offsets: number[] = [];
    for (const match of content.matchAll(new RegExp(global.source, global.flags))) {
        offsets.push(match.index ?? 0);
    }

    const found = offsets.length;
    const lines = linesAt(content, offsets);

    if (found === 0) {
        return {
            content,
            result: { status: op.optional ? "SKIP" : "MISS", desc, reason: "regex matched nothing", found, lines },
        };
    }

    if (op.expect !== undefined && found !== op.expect) {
        return {
            content,
            result: {
                status: op.optional ? "SKIP" : "MISS",
                desc,
                reason: `expected ${op.expect} match(es), found ${found} at line(s) ${lineList(lines)}`,
                found,
                lines,
            },
        };
    }

    const next =
        typeof op.replace === "string"
            ? content.replace(global, op.replace)
            : content.replace(global, op.replace as (substring: string, ...args: unknown[]) => string);

    const warning = largeRemoval(content, op);
    return {
        content: next,
        result: { status: "OK", desc, found, lines, ...(warning === undefined ? {} : { warning }) },
    };
};

/**
 * A block anchor written with LF against a CRLF file. The literal form is tried first, so
 * a mixed-ending file keeps matching exactly what it did; only an absent LF anchor is
 * retried in its CRLF spelling. `dropJsdocStarting` closes on the JSDoc terminator plus
 * "\n", which no CRLF file contains.
 */
const eolAnchor = (content: string, anchor: string): string => {
    if (content.includes(anchor) || !anchor.includes("\n") || anchor.includes("\r") || !content.includes("\r\n")) {
        return anchor;
    }

    return anchor.replace(/\n/g, "\r\n");
};

/** The block's span and the line of the "from" anchor it starts at, or why it missed and every line "from" occurs on. */
const locateBlock = (
    content: string,
    op: DeleteBlockOp | ReplaceBlockOp
): { start: number; end: number; lines: number[] } | { error: string; lines: number[] } => {
    const from = eolAnchor(content, op.from);
    const to = eolAnchor(content, op.to);
    const fromLines = (): number[] => linesAt(content, occurrenceOffsets(content, from));
    if (op.occurrence === undefined) {
        // Acting on the FIRST of several matching anchors silently leaves the others
        // alone and still reports OK. Ambiguity is a MISS, like every other op.
        const fromCount = countOccurrences(content, from);
        if (fromCount > 1) {
            return {
                error: `"from" anchor occurs ${fromCount}× (lines ${matchLines({ content, needle: from })}); add context to make it unique, or set occurrence`,
                lines: fromLines(),
            };
        }
    }
    const fromIdx = nthIndexOf({ haystack: content, needle: from, n: op.occurrence ?? 1 });
    if (fromIdx === -1) {
        return {
            error: `"from" anchor not found (occurrence ${op.occurrence ?? 1}). ${nearestHint({ content, needle: from })}`,
            lines: fromLines(),
        };
    }
    const lines = linesAt(content, [fromIdx]);
    const searchFrom = fromIdx + from.length;
    const toIdx = content.indexOf(to, searchFrom);
    if (toIdx === -1) {
        return { error: `"to" anchor not found after "from"`, lines };
    }
    const start = op.keepFrom ? fromIdx + from.length : fromIdx;
    const end = op.keepTo ? toIdx : toIdx + to.length;
    return { start, end, lines };
};

const applyBlock = (content: string, op: DeleteBlockOp | ReplaceBlockOp): AppliedOp => {
    const desc = opDesc(op);
    const loc = locateBlock(content, op);
    if ("error" in loc) {
        return {
            content,
            result: { status: op.optional ? "SKIP" : "MISS", desc, reason: loc.error, lines: loc.lines },
        };
    }
    const substitute = op.kind === "replaceBlock" ? op.replace : "";
    return {
        content: content.slice(0, loc.start) + substitute + content.slice(loc.end),
        result: { status: "OK", desc, lines: loc.lines },
        splices: [{ at: loc.start, removed: loc.end - loc.start, added: substitute.length }],
    };
};

const applyInsert = (content: string, op: InsertOp): AppliedOp => {
    const desc = opDesc(op);
    const idx = nthIndexOf({ haystack: content, needle: op.anchor, n: op.occurrence ?? 1 });
    if (idx === -1) {
        return {
            content,
            result: {
                status: op.optional ? "SKIP" : "MISS",
                desc,
                reason: `anchor not found (occurrence ${op.occurrence ?? 1})`,
                lines: linesAt(content, occurrenceOffsets(content, op.anchor)),
            },
        };
    }
    const at = op.kind === "insertBefore" ? idx : idx + op.anchor.length;
    return {
        content: content.slice(0, at) + op.text + content.slice(at),
        result: { status: "OK", desc, lines: linesAt(content, [idx]) },
        splices: [{ at, removed: 0, added: op.text.length }],
    };
};

/**
 * Offset in `content` where `needle` starts once EVERY whitespace character is
 * removed from both sides, or -1. "two=2" finds "two = 2" and vice versa, which a
 * whitespace-run-tolerant regex cannot do (it needs at least one space on both sides).
 */
const squashedIndexOf = ({ content, needle }: { content: string; needle: string }): number => {
    const map: number[] = [];
    let squashed = "";
    for (let i = 0; i < content.length; i += 1) {
        if (!/\s/.test(content[i])) {
            squashed += content[i];
            map.push(i);
        }
    }
    const target = needle.replace(/\s+/g, "");
    if (target.length === 0) {
        return -1;
    }
    const at = squashed.indexOf(target);
    return at === -1 ? -1 : map[at];
};
/** 1-based line number of the line that contains offset `at`. */
const lineAt = (content: string, at: number): number => content.slice(0, at).split("\n").length;

const WORD_CHAR = /[\p{L}\p{N}_$]/u;

/**
 * Where `text` stands as its own token (a word character at its edge does not run on into the file): the first
 * offset and the count. The count stops at `limit`, because the caller only compares it with one expected count.
 */
const standaloneAt = ({
    content,
    text,
    limit,
}: {
    content: string;
    text: string;
    limit: number;
}): { first: number; count: number } => {
    let first = -1;
    let count = 0;
    const wordStart = WORD_CHAR.test(text.at(0) ?? "");
    const wordEnd = WORD_CHAR.test(text.at(-1) ?? "");

    for (let i = content.indexOf(text); i !== -1 && count < limit; i = content.indexOf(text, i + text.length)) {
        const runsOn =
            (wordStart && WORD_CHAR.test(content[i - 1] ?? "")) ||
            (wordEnd && WORD_CHAR.test(content[i + text.length] ?? ""));

        if (!runsOn) {
            first = count === 0 ? i : first;
            count += 1;
        }
    }

    return { first, count };
};

/** The line numbers a count-mismatch message lists, cut after `cap` the way `matchLines` cuts them. */
const lineList = (lines: number[], cap = 12): string =>
    lines.length > cap ? `${lines.slice(0, cap).join(", ")}, …` : lines.join(", ");

/**
 * Why did a literal needle miss? Say something a reader can act on: the file
 * already holds the replacement, the needle matches once whitespace is ignored
 * (so it is an indentation problem, use `fuzzy`), or the needle's first line
 * exists at line N and the text diverges from line N+k. A bare "not found" made
 * agents guess; this points at the line to re-read.
 */
export const nearestHint = (params: NearestHintParams): string => {
    const hint = missHint(params);
    const near = nearestText(params.content, params.needle);
    if (near === null || hint.startsWith("the REPLACEMENT is present only")) {
        return hint;
    }

    const lines = `The nearest text (> differs from your find):\n${near.text}`;
    if (hint.startsWith("the REPLACEMENT")) {
        // The new text can stand elsewhere by chance ("sum += 1"). It was applied before only where the find belongs.
        const at = params.content.indexOf(params.replacement ?? "");
        return Math.abs(lineAt(params.content, at) - near.line) <= 1
            ? hint
            : `${lines}\nThe new text stands at line ${lineAt(params.content, at)} already; if that is this edit, drop it.`;
    }

    // With the lines in the answer, "re-read the file" would send the caller away for nothing.
    return /Re-read/.test(hint) ? lines : `${hint} ${lines}`;
};

const missHint = ({ content, needle, replacement, expected, original, producedBy }: NearestHintParams): string => {
    if (replacement !== undefined && replacement.length > 0 && content.includes(replacement)) {
        if (original !== undefined && !original.includes(replacement)) {
            // The text is there because THIS batch put it there: an earlier op consumed the
            // needle. "Make it optional" would hide an ordering mistake, so it is not offered.
            const who =
                producedBy === undefined
                    ? "an earlier op in this batch"
                    : `op ${producedBy.index + 1} of this batch (${producedBy.desc})`;
            return `the REPLACEMENT is present only because ${who} produced it: that op consumed this needle before this one ran. This is not a re-run. Reorder or merge the two ops, or drop this one.`;
        }

        // A short replacement ("x") occurs by chance, also inside a longer word ("export"). Only the count this op would
        // have left behind, counted where the replacement stands as its own token, reads as a re-run, so "all", which
        // leaves any count, never claims one.
        const want = expected === "all" ? 0 : (expected ?? 1);
        const standalone =
            want > 0 ? standaloneAt({ content, text: replacement, limit: want + 1 }) : { first: -1, count: 0 };
        if (standalone.count > 0 && standalone.count === want) {
            return `the REPLACEMENT is already in the file (first at line ${lineAt(content, standalone.first)}): this edit was probably applied before (make the op optional to allow re-runs).`;
        }
    }

    const noSpace = squashedIndexOf({ content, needle });
    if (noSpace !== -1) {
        return `matches when ALL whitespace is ignored (first at line ${lineAt(content, noSpace)}): the difference is spaces, tabs, indentation or line breaks. Copy the exact text, or use kind "fuzzy".`;
    }
    const noCase = squashedIndexOf({ content: content.toLowerCase(), needle: needle.toLowerCase() });
    if (noCase !== -1) {
        return `matches when case AND whitespace are ignored (first at line ${lineAt(content, noCase)}): the needle has a letter-case typo somewhere. Re-read that line.`;
    }
    const nfcAt = content.normalize("NFC").indexOf(needle.normalize("NFC"));
    if (nfcAt !== -1) {
        return `matches after Unicode normalization (line ${lineAt(content.normalize("NFC"), nfcAt)}): the file and the needle spell the same accented text with different code points (NFC vs NFD). Copy the text from the file itself, or use kind "fuzzy".`;
    }
    const needleLines = needle.split("\n");
    const firstLine = needleLines.find((l) => l.trim().length > 0)?.trim() ?? "";
    if (firstLine.length === 0) {
        return "the needle is blank.";
    }
    const contentLines = content.split("\n");
    const candidates = contentLines.map((l, i) => ({ i, l })).filter(({ l }) => l.includes(firstLine));
    if (candidates.length === 0) {
        const probe = firstLine.slice(0, Math.max(12, Math.floor(firstLine.length / 2)));
        const probeLower = probe.toLowerCase();
        const partial = contentLines.findIndex((l) => l.toLowerCase().includes(probeLower));
        return partial === -1
            ? "no line of the file contains the needle's first line. Re-read the file: the text is different, or it lives in another file."
            : `the needle's first line is not in the file, but line ${partial + 1} starts the same way: "${preview(contentLines[partial].trim(), 70)}". Re-read from there.`;
    }
    for (const { i } of candidates) {
        for (let k = 1; k < needleLines.length; k += 1) {
            const actual = contentLines[i + k];
            if (actual === undefined || actual.trim() !== needleLines[k].trim()) {
                return `first line found at line ${i + 1}, text diverges at line ${i + k + 1}: file has "${preview((actual ?? "<end of file>").trim(), 70)}", needle has "${preview(needleLines[k].trim(), 70)}".`;
            }
        }
    }
    return `the needle's first line is at line ${candidates[0].i + 1} but the exact text is not. Check trailing spaces and tabs.`;
};

const lineBounds = (content: string, at: number): { start: number; end: number } => {
    const start = content.lastIndexOf("\n", at - 1) + 1;
    const nl = content.indexOf("\n", at);
    return { start, end: nl === -1 ? content.length : nl };
};

/**
 * Every offset where `anchor` occurs. An anchor that starts with whitespace carries its
 * indentation on purpose, so it only counts where it begins a line: "    foo" must not
 * match inside "        foo", or a wrong indentation would land the insert anyway.
 */
const anchorOffsets = ({ content, anchor }: { content: string; anchor: string }): number[] => {
    const offsets: number[] = [];
    if (anchor === "") {
        return offsets;
    }

    let idx = content.indexOf(anchor);
    while (idx !== -1) {
        if (!/^\s/.test(anchor) || idx === 0 || content[idx - 1] === "\n") {
            offsets.push(idx);
        }
        idx = content.indexOf(anchor, idx + 1);
    }
    return offsets;
};

const applyInsertLines = (content: string, op: InsertLinesOp, batch?: BatchContext): AppliedOp => {
    const offsets = anchorOffsets({ content, anchor: op.anchor });
    const found = offsets.length;
    const lines = linesAt(content, offsets);
    const raw = countOccurrences(content, op.anchor);
    const anchorLine = op.anchor.split("\n");
    const textLines = op.text.replace(/\n$/, "").split("\n");
    const repeatsAnchor =
        textLines[0] === anchorLine[anchorLine.length - 1] || textLines[textLines.length - 1] === anchorLine[0];
    const desc = repeatsAnchor
        ? `${opDesc(op)} ! the inserted text starts or ends with the anchor line; before/after KEEP the anchor, so it will appear twice`
        : opDesc(op);
    const own = found > 1 ? ownPlaces({ offsets, length: op.anchor.length, batch }) : null;
    if (found !== 1 && own?.length !== 1) {
        const reason =
            found === 0 && raw > 0
                ? `anchor occurs ${raw}× but never at the start of a line: its indentation is wrong. Re-read line ${matchLines({ content, needle: op.anchor })} and copy the leading whitespace exactly`
                : found === 0
                  ? `anchor not found. ${nearestHint({ content, needle: op.anchor })}`
                  : `anchor occurs ${found}× (lines ${matchLines({ content, needle: op.anchor })}), must be unique: add surrounding context`;
        return { content, result: { status: op.optional ? "SKIP" : "MISS", desc, reason, found, lines } };
    }
    // `text` is inserted line for line. A trailing "\n" is a real blank line, because
    // that is what an agent means when it leaves an empty last line in a spec body
    // ("insert this block, then a gap"). Stripping it once made a helper land glued to
    // the next declaration.
    // Inserted lines take the file's own line ending. Hardcoding "\n" spliced a lone LF
    // line into an otherwise all-CRLF file, which every later diff then shows as noise.
    const eol = dominantEol(content);
    const text = op.text.replace(/\r?\n/g, eol);
    // A multi-line anchor starts on one line and ends on another: "before" goes above
    // the line where it STARTS, "after" goes below the line where it ENDS. Inserting
    // after the first line of a two-line anchor once nested a new object key inside
    // the previous one, and the result still parsed.
    const anchorAt = own === null ? offsets[0] : own[0].at;
    const { start } = lineBounds(content, anchorAt);
    const bounds = lineBounds(content, anchorAt + op.anchor.length - 1);
    // lineBounds stops before the "\n" but AFTER a "\r", so on a CRLF file inserting at
    // `end` would leave the anchor line ending in a bare "\r" and split the pair.
    const end = content[bounds.end - 1] === "\r" ? bounds.end - 1 : bounds.end;
    const next =
        op.kind === "insertLinesBefore"
            ? `${content.slice(0, start)}${text}${eol}${content.slice(start)}`
            : `${content.slice(0, end)}${eol}${text}${content.slice(end)}`;
    const at = op.kind === "insertLinesBefore" ? start : end;
    const where = own === null ? {} : { found: 1, lines: [own[0].line], note: ownPlaceNote(desc, [own[0].line]) };
    return {
        content: next,
        result: { status: "OK", desc, found, lines, ...where },
        splices: [{ at, removed: 0, added: text.length + eol.length }],
    };
};

const applyAppend = (content: string, op: AppendOp): AppliedOp => {
    const desc = opDesc(op);
    // Same rule as insertLines: the text is literal, it takes the file's line ending, and
    // the file ends with a newline.
    const eol = dominantEol(content);
    const body = op.text.replace(/\r?\n/g, eol);
    const text = body.endsWith(eol) ? body : `${body}${eol}`;
    const glue = content.length === 0 || content.endsWith("\n") ? "" : eol;
    return {
        content: `${content}${glue}${text}`,
        result: { status: "OK", desc, lines: [] },
        splices: [{ at: content.length, removed: 0, added: glue.length + text.length }],
    };
};

const applyFuzzy = (content: string, op: FuzzyOp): AppliedOp => {
    const desc = op.label ?? `fuzzy "${op.find.replace(/\s+/g, " ").slice(0, 48)}"`;
    const rx = fuzzyWhitespaceRegex(op.find);
    const offsets: number[] = [];
    for (const match of content.matchAll(rx)) {
        offsets.push(match.index ?? 0);
    }
    const found = offsets.length;
    const lines = linesAt(content, offsets);
    const want = op.count ?? 1;
    if (found === 0) {
        return {
            content,
            result: {
                status: op.optional ? "SKIP" : "MISS",
                desc,
                reason: "no whitespace-tolerant match",
                found,
                lines,
            },
        };
    }
    if (want !== "all" && found !== want) {
        return {
            content,
            result: {
                status: op.optional ? "SKIP" : "MISS",
                desc,
                reason: `expected ${want}, found ${found}`,
                found,
                lines,
            },
        };
    }
    return { content: content.replace(rx, () => op.replace), result: { status: "OK", desc, found, lines } };
};

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Replace the whole content, guarded by its sha256 (utf8 bytes). The content is the file before any op, because a
 * rewrite is the first op of its file; the ops below it edit its content. Every MISS reason starts with "current sha256 <hex>" and carries the hash as
 * currentSha256, so the caller re-reads and retries with that hash instead of sending the old text back as a needle.
 * Without expectSha256 the op is a preview: the runner refuses it on a real run, so only a dry run gets here, and its
 * report hands the caller the file's hash as sha256Before.
 */
const applyRewrite = ({ content, op, opsAbove }: { content: string; op: RewriteOp; opsAbove: number }): AppliedOp => {
    const desc = opDesc(op);
    const current = createHash("sha256").update(content, "utf8").digest("hex");
    const miss = (why: string): AppliedOp => ({
        content,
        result: {
            status: "MISS",
            desc,
            reason: `current sha256 ${current}: ${why}`,
            currentSha256: current,
            lines: [],
        },
    });
    // The runner refuses this before planning; a direct applyOps caller would otherwise lose the work of the ops above.
    if (opsAbove > 0) {
        return miss(`a rewrite is the first op of its file, and this one has ${opsAbove} op(s) above it`);
    }

    if (op.expectSha256 === undefined) {
        return { content: op.content, result: { status: "OK", desc, lines: [] } };
    }

    const expected = op.expectSha256.toLowerCase();
    if (!SHA256_HEX.test(expected)) {
        return miss(`expectSha256 must be 64 hex characters, got "${preview(op.expectSha256, 24)}"`);
    }

    if (expected !== current) {
        return miss(
            op.content === content
                ? "the file already holds this content (an earlier run applied it?)"
                : `the file is not the one hashed as ${expected.slice(0, 12)}…; re-read it and send its current hash`
        );
    }

    return { content: op.content, result: { status: "OK", desc, lines: [] } };
};

/**
 * Build a regex that matches `needle` treating every run of whitespace as "any
 * whitespace". Lets a literal op survive reindentation/reformatting drift:
 * pass `fuzzy: true` on a LiteralOp when an exact match keeps missing on
 * whitespace grounds only.
 */
export const fuzzyWhitespaceRegex = (needle: string): RegExp => {
    const parts = needle
        .split(/\s+/)
        .filter((p) => p.length > 0)
        .map(escapeRegex);
    return new RegExp(parts.join("\\s+"), "g");
};

/**
 * An empty needle is never a match: `indexOf("")` succeeds at every offset, so the offset
 * scan of a line insert never terminated, a same-line insert or a block landed at offset
 * 0 and reported OK, and an empty fuzzy or regex needle matched between every character
 * and wrote the replacement everywhere. The marker parser refuses these earlier; this
 * guards the JSON and script doors.
 */
const emptyNeedle = (op: Op): string | null => {
    switch (op.kind) {
        case "fuzzy":
            return op.find.trim() === "" ? "fuzzy needle is empty or whitespace-only" : null;
        case "regex":
            return op.find.source === "(?:)" ? "regex is empty: it would match between every character" : null;
        case "insertBefore":
        case "insertAfter":
        case "insertLinesBefore":
        case "insertLinesAfter":
            return op.anchor === "" ? "anchor is empty: the anchor must hold the line to anchor on" : null;
        case "deleteBlock":
        case "replaceBlock":
            if (op.from === "") {
                return '"from" anchor is empty';
            }

            return op.to === "" ? '"to" anchor is empty' : null;
        default:
            return null;
    }
};

/**
 * The count an op declares, its result's `expected`: count or expect, "all" for an op that takes every match unless
 * it says how many, and 1 for an op that acts once.
 */
const declaredCount = (op: Op): number | "all" => {
    switch (op.kind) {
        case "regex":
        case "dropComments":
        case "deleteLines":
            return op.expect ?? "all";
        case undefined:
        case "replace":
        case "fuzzy":
            return op.count ?? 1;
        default:
            return 1;
    }
};

/**
 * Apply a list of ops to a string. No filesystem access, except by an `imports` op, which needs `file` (absolute, where
 * the text will stand) to tell modules apart and to read the formatter's line width.
 */
export const applyOps = (content: string, ops: Op[], file?: string): { content: string; results: OpResult[] } => {
    let current = content;
    const results: OpResult[] = [];
    let producedBy: BatchContext["producedBy"];
    let kept: BatchContext["kept"] = [{ cur: 0, orig: 0, length: content.length }];
    for (const op of ops) {
        let outcome: AppliedOp;
        const empty = emptyNeedle(op);
        if (empty !== null) {
            const optional = "optional" in op && op.optional === true;
            results.push({
                status: optional ? "SKIP" : "MISS",
                desc: opDesc(op),
                reason: empty,
                expected: declaredCount(op),
                lines: [],
            });
            continue;
        }

        switch (op.kind) {
            case "regex":
                outcome = applyRegex(current, op);
                break;
            case "deleteBlock":
            case "replaceBlock":
                outcome = applyBlock(current, op);
                break;
            case "insertBefore":
            case "insertAfter":
                outcome = applyInsert(current, op);
                break;
            case "insertLinesBefore":
            case "insertLinesAfter":
                outcome = applyInsertLines(current, op, { original: content, producedBy, kept });
                break;
            case "append":
                outcome = applyAppend(current, op);
                break;
            case "dropComments":
                outcome = applyDropComments(current, op);
                break;
            case "deleteLines":
                outcome = applyDeleteLines(current, op);
                break;
            case "fuzzy":
                outcome = applyFuzzy(current, op);
                break;
            case "rewrite":
                outcome = applyRewrite({ content: current, op, opsAbove: results.length });
                break;
            case "imports":
                outcome = applyImports(current, op, file);
                break;
            case "place":
                outcome = applyPlace(current, op, file);
                break;
            default: {
                // The script door: a misspelled kind is not a literal op.
                const kind = (op as { kind?: string }).kind;
                if (kind !== undefined && kind !== "replace") {
                    outcome = {
                        content: current,
                        result: { status: "MISS", desc: opDesc(op), reason: `unknown op kind "${kind}"`, lines: [] },
                    };
                    break;
                }

                outcome = applyLiteral(current, op as LiteralOp, { original: content, producedBy, kept }, file);
                break;
            }
        }
        if (outcome.result.status === "OK" && outcome.content !== current) {
            producedBy = { index: results.length, desc: outcome.result.desc };
            kept = kept === null || outcome.splices === undefined ? null : cutKept(kept, outcome.splices);
        }

        current = outcome.content;
        results.push({
            ...outcome.result,
            expected: declaredCount(op),
            ...("pasted" in op && op.pasted !== undefined ? { pasted: op.pasted } : {}),
        });
    }
    return { content: current, results };
};

/** Literal op with count:"all" — replace every occurrence in the file. */
export const all = ({ find, replace, label }: LiteralSugarParams): LiteralOp => ({
    find,
    replace,
    count: "all",
    label,
});

/** Literal op that is allowed to not match (idempotent re-runs, optional cleanups). */
export const maybe = ({ find, replace, label }: LiteralSugarParams): LiteralOp => ({
    find,
    replace,
    optional: true,
    label,
});

/** Delete an exact literal chunk (must occur exactly once). */
export const drop = ({ find, label }: DropParams): LiteralOp => ({
    find,
    replace: "",
    label: label ?? `drop "${preview(find, 44)}"`,
});

/**
 * Delete a whole /** … *\/ JSDoc (or any block) that STARTS with the given prefix.
 * Sugar over deleteBlock with the closing anchor defaulted to the end of a JSDoc
 * plus its trailing newline.
 */
export const dropJsdocStarting = ({ fromPrefix, label }: DropJsdocParams): DeleteBlockOp => ({
    kind: "deleteBlock",
    from: fromPrefix,
    to: " */\n",
    label: label ?? `dropJsdoc "${preview(fromPrefix, 40)}"`,
});
