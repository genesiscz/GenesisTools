/** A fence opens on three or more backticks or tildes, indented by at most three spaces. */
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/**
 * Applies `transform` to the prose of a markdown text and leaves code as written: fenced blocks (backtick or tilde,
 * any length, closed by a fence at least as long or by the end of the text) and inline code spans of any backtick
 * count. Prose reaches `transform` one line at a time, minus its inline code, and never empty; `endsLine` says whether
 * the piece runs to the end of its line or stops before more of the line (an inline code span, a lone backtick).
 *
 * Code is found by an explicit scan rather than one regex, because a pattern that splits on ``` or a single
 * backtick misses tilde fences, longer fences, unclosed fences and multi-backtick spans.
 */
export function mapOutsideCode(
    markdown: string,
    transform: (prose: string, place: { endsLine: boolean }) => string
): string {
    let fence: string | null = null;

    return markdown
        .split("\n")
        .map((line) => {
            if (fence) {
                if (closesFence(line, fence)) {
                    fence = null;
                }

                return line;
            }

            const opener = line.match(FENCE_RE)?.[1];

            if (opener) {
                fence = opener;
                return line;
            }

            return mapOutsideInlineCode(line, transform);
        })
        .join("\n");
}

/** `text` is markdown, `continuation` an indented line that only carries a paragraph on, `code` a fence or a block. */
export type MarkdownLineKind = "text" | "continuation" | "code";

const QUOTE_RE = /^(?: {0,3}>[ \t]?)*/;
const LIST_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|(?=\r?$))/;
const HEADING_RE = /^#{1,6}(?:\s|$)/;

/** The column of the first character that is not a space or a tab; a tab stops every four columns. */
function indentOf(line: string): number {
    let column = 0;

    for (const char of line) {
        if (char === " ") {
            column++;
        } else if (char === "\t") {
            column += 4 - (column % 4);
        } else {
            break;
        }
    }

    return column;
}

function openingFence(text: string): string | undefined {
    const found = /^(`{3,}|~{3,})(.*)$/.exec(text.trimEnd());

    if (!found || (found[1].startsWith("`") && found[2].includes("`"))) {
        return undefined;
    }

    return found[1];
}

/**
 * The kind of every line, in block context: fences inside block quotes and list items, a closing fence that is at
 * least as long as its opener and carries nothing else, and indented code, which is measured from the content column
 * of the list item that holds the line.
 */
export function markdownLineKinds(markdown: string): MarkdownLineKind[] {
    let fence: { run: string; quotes: number; indent: number } | null = null;
    let lists: number[] = [];
    let quotes = 0;
    let paragraph = false;

    return markdown.split("\n").map((line): MarkdownLineKind => {
        const quote = QUOTE_RE.exec(line)?.[0] ?? "";
        const depth = quote.split(">").length - 1;
        const rest = line.slice(quote.length);
        const indent = indentOf(rest);

        if (fence && depth < fence.quotes) {
            fence = null;
        }

        if (fence) {
            const close = /^[ \t]*(`{3,}|~{3,})\s*$/.exec(rest)?.[1];

            if (
                depth === fence.quotes &&
                close !== undefined &&
                close[0] === fence.run[0] &&
                close.length >= fence.run.length &&
                indent <= fence.indent + 3
            ) {
                fence = null;
            }

            return "code";
        }

        if (depth !== quotes) {
            quotes = depth;
            lists = [];
            paragraph = false;
        }

        if (rest.trim() === "") {
            paragraph = false;
            return "text";
        }

        const base = lists.findLast((column) => column <= indent) ?? 0;

        if (indent >= base + 4) {
            return paragraph ? "continuation" : "code";
        }

        const marker = LIST_RE.exec(rest)?.[0];

        if (marker !== undefined || !paragraph) {
            lists = lists.filter((column) => column <= indent);
        }

        if (marker !== undefined) {
            // CommonMark: one to four spaces after the marker belong to it; with more, the content starts after one.
            const pad = marker.length - marker.trimEnd().length;
            lists.push(indentOf(marker) + marker.trim().length + (pad >= 1 && pad <= 4 ? pad : 1));
        }

        const content = rest.slice(marker?.length ?? 0).trimStart();
        const run = openingFence(content);

        if (run !== undefined) {
            fence = { run, quotes: depth, indent };
            paragraph = false;
            return "code";
        }

        paragraph = !HEADING_RE.test(content);
        return "text";
    });
}

/** A closing fence repeats the opener's character at least as many times, and carries nothing else. */
function closesFence(line: string, fence: string): boolean {
    const run = line.match(FENCE_RE)?.[1];

    if (!run || run[0] !== fence[0] || run.length < fence.length) {
        return false;
    }

    return line.trimStart().slice(run.length).trim() === "";
}

export function mapOutsideInlineCode(
    line: string,
    transform: (prose: string, place: { endsLine: boolean }) => string
): string {
    const prose = (text: string, endsLine: boolean): string => (text ? transform(text, { endsLine }) : text);
    let out = "";
    let i = 0;

    while (i < line.length) {
        const tick = line.indexOf("`", i);

        if (tick === -1) {
            return out + prose(line.slice(i), true);
        }

        out += prose(line.slice(i, tick), false);

        let runEnd = tick;

        while (line[runEnd] === "`") {
            runEnd++;
        }

        const run = line.slice(tick, runEnd);
        const close = line.indexOf(run, runEnd);

        if (close === -1) {
            // A backtick run with no partner is literal text, not a code span.
            out += run;
            i = runEnd;
            continue;
        }

        out += line.slice(tick, close + run.length);
        i = close + run.length;
    }

    return out;
}
