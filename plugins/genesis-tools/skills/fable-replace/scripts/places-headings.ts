/**
 * fable-replace — A SECTION OF A MARKDOWN FILE BY ITS HEADING. `"## State"`, `"State"` (any level), or a path of headings
 * when one title stands more than once: `"## Build > ### Options"`. A section goes to the next heading of its level or
 * above, so it holds its sub-headings. A line that looks like a heading inside a code fence or a comment is text.
 */

import type { FoundPlace } from "./places";

interface Heading {
    /** 0-based. */
    line: number;
    /** The last line of the heading itself: the underline of a Setext heading, else `line`. */
    end: number;
    level: number;
    title: string;
}

const UNDERLINE = /^ {0,3}(=+|-+)[ \t]*\r?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$/;
const LIST = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r?$)/;
/** An ordered list interrupts a paragraph only when it starts with 1. */
const INTERRUPTS = /^ {0,3}(?:>|[-+*][ \t]+\S|1[.)][ \t]+\S|\||<\/?(?:div|p|table|details|summary|ul|ol|section)\b)/i;
/** The line under the header of a table, also one without a pipe at its ends. */
const TABLE_RULE = /^ {0,3}(?=[^\n]*\|)\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*(?::?-+:?)?[ \t]*)*\r?$/;

const headingsOf = (lines: string[]): Heading[] => {
    const headings: Heading[] = [];
    let fence: string | null = null;
    let comment = false;
    // A Setext heading is the paragraph above its underline, so a list, a quote or a table holds none.
    let paragraph: number | null = null;
    let block = false;
    let list = false;
    // The front matter of a file may hold `# comment` lines.
    let start = 0;
    if (lines[0]?.trim() === "---") {
        const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
        start = end === -1 ? 0 : end + 1;
    }

    for (let index = start; index < lines.length; index++) {
        const line = lines[index];
        const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (fence !== null) {
            if (mark !== undefined && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) {
                fence = null;
            }

            continue;
        }

        if (comment || /^ {0,3}<!--/.test(line)) {
            comment = !line.includes("-->");
            paragraph = null;
            continue;
        }

        if (mark !== undefined) {
            fence = mark;
            paragraph = null;
            continue;
        }

        if (line.trim() === "") {
            paragraph = null;
            block = false;
            continue;
        }

        const underline = UNDERLINE.exec(line)?.[1];
        if (underline !== undefined && paragraph !== null) {
            const title = lines.slice(paragraph, index).map((one) => one.trim());
            headings.push({ line: paragraph, end: index, level: underline[0] === "=" ? 1 : 2, title: title.join(" ") });
            paragraph = null;
            continue;
        }

        const found = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)(?:[ \t]+#+)?)?[ \t]*\r?$/.exec(line);
        if (found !== null) {
            headings.push({ line: index, end: index, level: found[1].length, title: (found[2] ?? "").trim() });
        }

        if (found !== null || RULE.test(line)) {
            paragraph = null;
            block = false;
            list = false;
            continue;
        }

        // The indented lines under a list are its own, also after an empty line.
        if (LIST.test(line) && paragraph === null) {
            list = true;
            block = true;
        } else if (list && /^[ \t]{2}/.test(line)) {
            block = true;
        } else if (!block) {
            list = false;
        }

        if (INTERRUPTS.test(line) || TABLE_RULE.test(line) || (paragraph === null && /^ {0,3}(?:>|<)/.test(line))) {
            paragraph = null;
            block = true;
        } else if (!block && (paragraph !== null || !/^(?: {4}|\t)/.test(line))) {
            paragraph ??= index;
        }
    }

    return headings;
};

const pathOf = (headings: Heading[], index: number): Heading[] => {
    const path = [headings[index]];
    for (let at = index - 1; at >= 0; at--) {
        if (headings[at].level < path[0].level) {
            path.unshift(headings[at]);
        }
    }

    return path;
};

const written = ({ level, title }: Heading): string => `${"#".repeat(level)} ${title}`;

const matches = (heading: Heading, address: string): boolean => {
    const [, marks, title] = /^(#{0,6})\s*(.*?)\s*$/.exec(address) ?? [];
    return title === heading.title && (marks === "" || marks.length === heading.level);
};

/** Throws with the reason when the address names no section, or more than one. */
export const findSection = (text: string, address: string): FoundPlace => {
    const lines = text.split("\n");
    const headings = headingsOf(lines);
    // A title may hold " > " itself, so the whole address is tried first.
    let hits = headings.flatMap((heading, index) => (matches(heading, address) ? [index] : []));
    const steps = address.split(/\s+>\s+/);
    if (hits.length === 0 && steps.length > 1) {
        hits = headings.flatMap((_, index) => {
            const path = pathOf(headings, index);
            let at = path.length - 1;
            if (!matches(path[at], steps[steps.length - 1])) {
                return [];
            }

            for (const step of steps.slice(0, -1).reverse()) {
                at -= 1;
                while (at >= 0 && !matches(path[at], step)) {
                    at -= 1;
                }

                if (at < 0) {
                    return [];
                }
            }

            return [index];
        });
    }

    if (hits.length === 0) {
        const near = headings.map(written).slice(0, 20).join(", ");
        throw new Error(`no heading "${address}"; the file has ${near === "" ? "no headings" : near}`);
    }

    if (hits.length > 1) {
        const places = hits.map(
            (hit) => `line ${headings[hit].line + 1}: "${pathOf(headings, hit).map(written).join(" > ")}"`
        );
        throw new Error(`"${address}" stands ${hits.length} times, name the path: ${places.join("; ")}`);
    }

    const heading = headings[hits[0]];
    const next = headings.find((other) => other.line > heading.line && other.level <= heading.level);
    const offsets = [0];
    for (const line of lines) {
        offsets.push(offsets[offsets.length - 1] + line.length + 1);
    }

    let last = (next?.line ?? lines.length) - 1;
    while (last > heading.end && lines[last].trim() === "") {
        last -= 1;
    }

    let first = heading.end + 1;
    while (first <= last && lines[first].trim() === "") {
        first += 1;
    }

    const endOf = (line: number): number =>
        Math.min(offsets[line] + lines[line].replace(/\r$/, "").length, text.length);
    return {
        name: written(heading),
        kind: "section",
        line: heading.line,
        lastLine: last,
        parts: {
            whole: { from: offsets[heading.line], to: endOf(last), indent: "" },
            body:
                first > last
                    ? { from: endOf(heading.end), to: endOf(heading.end), indent: "", empty: "\n\n" }
                    : { from: offsets[first], to: endOf(last), indent: "" },
        },
    };
};
