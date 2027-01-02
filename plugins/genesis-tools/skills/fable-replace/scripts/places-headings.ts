/**
 * fable-replace — A SECTION OF A MARKDOWN FILE BY ITS HEADING. `"## State"`, `"State"` (any level), or a path of headings
 * when one title stands more than once: `"## Build > ### Options"`. A section goes to the next heading of its level or
 * above, so it holds its sub-headings. A line that looks like a heading inside a code fence or a comment is text.
 */

import type { FoundPlace } from "./places";

interface Heading {
    /** 0-based. */
    line: number;
    level: number;
    title: string;
}

const headingsOf = (lines: string[]): Heading[] => {
    const headings: Heading[] = [];
    let fence: string | null = null;
    let comment = false;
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
            continue;
        }

        if (mark !== undefined) {
            fence = mark;
            continue;
        }

        const found = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)(?:[ \t]+#+)?)?[ \t]*\r?$/.exec(line);
        if (found !== null) {
            headings.push({ line: index, level: found[1].length, title: (found[2] ?? "").trim() });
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
    while (last > heading.line && lines[last].trim() === "") {
        last -= 1;
    }

    let first = heading.line + 1;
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
                    ? { from: endOf(heading.line), to: endOf(heading.line), indent: "", empty: "\n\n" }
                    : { from: offsets[first], to: endOf(last), indent: "" },
        },
    };
};
