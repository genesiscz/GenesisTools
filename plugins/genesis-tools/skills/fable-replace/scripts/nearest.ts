/**
 * fable-replace — WHAT STANDS THERE INSTEAD. A refusal that names only a line number costs a read of the file and the whole
 * batch once more. This prints the lines themselves, so the caller can correct the one op from the answer alone.
 */

const MAX_LINES = 10;
const MAX_PLACES = 12;
const MAX_FILE_LINES = 30_000;

const WORDS = /[\p{L}\p{N}_$]{2,}/gu;
const DECLARATION =
    /^\s*(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:(?:export|default|declare|abstract|public|private|protected|internal|package|fileprivate|open|final|override|async|static|readonly|mutating|nonisolated)\s+)*(?:function|class|interface|type|enum|struct|extension|protocol|actor|func|const|let|var)\s+([\p{L}\p{N}_$.]+)/u;
/** A method of a class or an object: a name, its parameters, and a brace at the end of the line. */
const METHOD =
    /^\s*(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*(?!(?:if|for|while|switch|catch|function|return|with|else|do)\b)([\p{L}\p{N}_$#]+)\s*(?:<[^>]*>)?\(.*\{\s*$/u;

const depthOf = (line: string): number => /^[ \t]*/.exec(line)?.[0].length ?? 0;

/** The declaration around a line, by indentation: good enough for a hint, and no parser is needed. */
export const enclosing = (lines: string[], index: number): string | undefined => {
    let depth = lines[index].trim() === "" ? Number.POSITIVE_INFINITY : depthOf(lines[index]);
    for (let at = index - 1; at >= 0 && depth > 0; at--) {
        const line = lines[at];
        if (line.trim() === "" || depthOf(line) >= depth) {
            continue;
        }

        const name = DECLARATION.exec(line)?.[1] ?? METHOD.exec(line)?.[1];
        if (name !== undefined) {
            return name;
        }

        depth = depthOf(line);
    }

    return undefined;
};

/** "line 12 (in parseRow), line 40 (in parseCell)", for a text that stands more than once. */
export const placesOf = (content: string, lineNumbers: number[]): string => {
    const lines = content.split("\n");
    const shown = lineNumbers.slice(0, MAX_PLACES).map((line) => {
        const name = enclosing(lines, line - 1);
        return `line ${line}${name === undefined ? "" : ` (in ${name})`}`;
    });
    return `${shown.join(", ")}${lineNumbers.length > MAX_PLACES ? ` and ${lineNumbers.length - MAX_PLACES} more` : ""}`;
};

/** Where the lines of `needle` stand best: the first line of the window, 0-based, or -1. */
const bestStart = (lines: string[], needle: string[]): number => {
    const places = new Map<string, number[]>();
    for (const [index, line] of lines.entries()) {
        const key = line.trim();
        if (key.length > 3) {
            const at = places.get(key);
            if (at === undefined) {
                places.set(key, [index]);
            } else if (at.length <= 5) {
                // A line that stands more often than that casts no vote, so no more positions are kept.
                at.push(index);
            }
        }
    }

    // Each line that is still there votes for the start that would put it into place.
    const votes = new Map<number, number>();
    for (const [offset, line] of needle.entries()) {
        const hits = places.get(line.trim()) ?? [];
        for (const hit of hits.length <= 5 ? hits : []) {
            votes.set(hit - offset, (votes.get(hit - offset) ?? 0) + 1 / hits.length);
        }
    }

    const [winner] = [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    if (winner !== undefined) {
        return Math.max(0, winner[0]);
    }

    // No whole line is left: the line that shares the most words with one of the needle.
    let best = { at: -1, score: 0.5 };
    for (const [offset, line] of needle.entries()) {
        const wanted = new Set(line.match(WORDS) ?? []);
        if (wanted.size < 2) {
            continue;
        }

        for (const [index, candidate] of lines.entries()) {
            const words = new Set(candidate.match(WORDS) ?? []);
            const shared = [...wanted].filter((word) => words.has(word)).length;
            const score = shared / Math.max(wanted.size, words.size);
            if (score > best.score) {
                best = { at: Math.max(0, index - offset), score };
            }
        }
    }

    return best.at;
};

/**
 * The lines of the file where the needle was meant to be, `>` on each that differs, and the line they start at; null when
 * nothing is near.
 */
export const nearestText = (content: string, needle: string): { line: number; text: string } | null => {
    const lines = content.split("\n").map((line) => line.replace(/\r$/, ""));
    const wanted = needle
        .replace(/\r\n/g, "\n")
        .replace(/^\n+|\n+$/g, "")
        .split("\n");
    if (lines.length > MAX_FILE_LINES) {
        return null;
    }

    const start = bestStart(lines, wanted);
    if (start === -1) {
        return null;
    }

    const window = lines
        .slice(start, start + Math.max(wanted.length, 1) + (wanted.length > 1 ? 1 : 2))
        .map((line, index) => ({
            line,
            number: start + index + 1,
            // What follows the needle is there for the eye, and no difference.
            differs: index < wanted.length && line.trim() !== "" && line !== wanted[index],
        }));
    // A long needle: only the lines around the first difference are news.
    const first = Math.max(0, window.findIndex(({ differs }) => differs) - 2);
    const shown = window.slice(window.length > MAX_LINES ? first : 0).slice(0, MAX_LINES);
    return {
        line: start + 1,
        text: shown.map(({ line, number, differs }) => `${differs ? ">" : " "} ${number}| ${line}`).join("\n"),
    };
};
