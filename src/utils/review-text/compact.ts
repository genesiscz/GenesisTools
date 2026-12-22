import { declaredReviewClass, isSeverityLabel } from "./declared-class";

/** A section of a comment that `compactComment` left out. Its caller names it, so a reader knows what to ask for. */
export interface FoldedSection {
    title: string;
    /** The size of the section as it was written. */
    chars: number;
    /** The `path:line` places the section names and the kept text does not. */
    places: string[];
}

export interface CompactComment {
    text: string;
    folded: FoldedSection[];
}

interface Section {
    title: string;
    nodes: Node[];
    raw: string;
    /** A `</details>` closed it. The end of an open one is a guess, so it is never folded. */
    isClosed: boolean;
}

type Node = string | Section;

/**
 * The sections that repeat a finding for a machine or describe the review run, by what their title says. Every other
 * section is kept in full: a title this table does not know may hold a finding. A row names a kind of section, never
 * a reviewer, so a reviewer nobody has seen yet needs no change here.
 */
const FOLDED_SECTIONS: ReadonlyArray<{ kind: string; title: RegExp }> = [
    {
        kind: "a prompt for an agent",
        title: /^(?:prompts? (?:to fix\b.*|for (?:.*\b)?(?:ai|llms?|agents?)\b.*)|(?:ai )?agent prompts?)$/i,
    },
    {
        kind: "what the reviewer ran",
        title: /^(?:(?:supported by )?static analysis|analysis chain|linter output|(?:shell )?scripts? executed)$/i,
    },
    {
        kind: "how the review ran",
        title: /^(?:run configuration|configuration used|commits|previous runs|files (?:selected for processing|ignored\b.*|skipped\b.*|with no reviewable changes))$/i,
    },
    {
        kind: "what the reviewer knows",
        title: /^(?:learnings(?: (?:used|added))?|(?:path|path-based) instructions|(?:code|coding) guidelines?|code graph analysis)$/i,
    },
    { kind: "how to use the reviewer", title: /^(?:tips|share|thanks for using\b.*|view limit details)$/i },
];

/** Private-use characters: a comment that holds one is returned as it is. */
const MASK_OPEN = "\uE000";
const MASK_CLOSE = "\uE001";
const MASKED = new RegExp(`${MASK_OPEN}(\\d+)${MASK_CLOSE}`, "g");

/** A fence line, also inside quotes and list items: the prefix, then the run of backticks or tildes, then the info. */
const FENCE = /^((?:[ \t]*>)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/;
/** The quote, heading and list marks before the words of a line. */
const LINE_PREFIX = /^(?:[\s>#]|(?:[-*+]|\d{1,9}[.)])[ \t]+)+/;
/** A line that starts a block of its own, so a code span opened above it cannot go on. */
const BLOCK_START =
    /^(?:(?:`{3,}|~{3,})|#{1,6}[ \t]|(?:[-*+]|\d{1,9}[.)])[ \t]|(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$|\||<!--|<\/?(?:details|summary)\b)/i;
const NEXT_TOKEN = /\n|<!--|`+|<pre\b/gi;
const ICON_SIDE = 32;
/** An SVG is a badge or an icon. Its file name (`severity-high.svg`) is what is left when it has no alt text. */
const ICON_FILE = /([^/?#]*)\.svg(?:[?#]|$)/i;
const FOLDED_PLACES_SHOWN = 5;

/**
 * A review comment without what only a browser shows: hidden HTML comments, layout tags, icon markup, and the sections
 * of `FOLDED_SECTIONS`. Code (fences, inline spans, `<pre>`) is returned as written, a folded section is reported in
 * `folded`, and a comment with no HTML is returned as it is.
 *
 * `known` holds places the caller shows itself, such as the anchor of the thread.
 */
export function compactComment(body: string, options: { known?: readonly string[] } = {}): CompactComment {
    const source = body.replace(/\r\n?/g, "\n");

    if (!/<|&nbsp;/.test(source) || source.includes(MASK_OPEN)) {
        return { text: body.trim(), folded: [] };
    }

    const { text: masked, hidden, unmask } = maskCode(source);
    const left: Array<Omit<FoldedSection, "places"> & { raw: string }> = [];
    const kept = renderNodes({
        nodes: parseSections(iconsToText(masked)),
        depth: 1,
        fold: (section) => {
            const raw = unmask(section.raw);

            if (!section.isClosed || !isFoldedTitle(section.title) || holdsFinding(raw)) {
                return false;
            }

            left.push({ title: section.title, chars: raw.length, raw });
            return true;
        },
    });
    const text = unmask(tidyLines(kept)).trim();
    const shown = [...placesIn(text), ...(options.known ?? [])];
    const notShown = (raw: string): string[] => placesOutside(shown, raw);
    const folded = left.map(({ title, chars, raw }) => ({ title: unmask(title), chars, places: notShown(raw) }));

    return { text, folded: [...folded, ...hiddenFacts({ hidden, text, notShown })] };
}

/**
 * Some reviewers write the place or the severity of a finding only into an HTML comment, for their own next run. Such a
 * fact is reported when the kept text does not say it.
 */
function hiddenFacts(options: {
    hidden: string[];
    text: string;
    notShown: (raw: string) => string[];
}): FoldedSection[] {
    return options.hidden.flatMap((comment) => {
        const places = options.notShown(comment);
        const severity = comment.match(/\bseverity\s*[:=]\s*([a-z]+)\b/i)?.[1];
        const isNews = severity !== undefined && isSeverityLabel(severity) && !hasWord(options.text, severity);
        const title = isNews ? `hidden comment, severity ${severity}` : "hidden comment";
        return isNews || places.length > 0 ? [{ title, chars: comment.length, places }] : [];
    });
}

function hasWord(text: string, word: string): boolean {
    return new RegExp(`\\b${word}\\b`, "i").test(text);
}

/** One line that names what was folded: `[folded: Prompt for AI agents 0.9 KB (src/a.ts:12); Commits 0.1 KB]`. */
export function foldedLine(folded: readonly FoldedSection[]): string {
    const byTitle = Map.groupBy(folded, (section) => section.title);
    const parts = [...byTitle].map(([title, sections]) => {
        const size = (sections.reduce((sum, section) => sum + section.chars, 0) / 1024).toFixed(1);
        const places = [...new Set(sections.flatMap((section) => section.places))];
        const more = places.length > FOLDED_PLACES_SHOWN ? `, +${places.length - FOLDED_PLACES_SHOWN}` : "";
        const named = places.length > 0 ? ` (${places.slice(0, FOLDED_PLACES_SHOWN).join(", ")}${more})` : "";
        return `${title} ${size} KB${named}`;
    });

    return parts.length > 0 ? `[folded: ${parts.join("; ")}]` : "";
}

/** The compact text of a comment, with its folded line when something was folded. */
export function compactCommentText(body: string, options: { known?: readonly string[] } = {}): string {
    const { text, folded } = compactComment(body, options);
    return [text, foldedLine(folded)].filter((part) => part !== "").join("\n");
}

/** The text outside every section: a reviewer may put what it ran before the sentence that names the defect. */
function textOutsideSections(body: string): string {
    const { text, unmask } = maskCode(body.replace(/\r\n?/g, "\n"));
    return unmask(
        tidyLines(renderNodes({ nodes: parseSections(iconsToText(text)), depth: 1, fold: () => true }))
    ).trim();
}

/** The lines that say something: not a badge and not the header that declares a severity. */
function tellingLines(text: string): string[] {
    return text
        .split("\n")
        .map((line) => line.replace(/^[\s>#▸]+/, "").replace(/!\[[^\]]*\]\([^)]*\)/g, ""))
        .filter((line) => /[\p{L}\p{N}]/u.test(line) && !declaredReviewClass(line));
}

/** The first line that says something, from the text outside the sections when there is one. */
export function commentTitle(body: string): string | null {
    const line = tellingLines(textOutsideSections(body))[0] ?? tellingLines(compactComment(body).text)[0];
    return line?.replace(/\*\*|`/g, "").trim() || null;
}

/** The words of a comment on one line, cut at `max` with an ellipsis: a list row for a thread. */
export function commentExcerpt(body: string, max: number): string {
    const own = tellingLines(textOutsideSections(body));
    const words = (own.length > 0 ? own : tellingLines(compactComment(body).text))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

    return words.length > max ? `${words.slice(0, max - 1)}…` : words;
}

/**
 * The `path:line` places a text names: written out, as `src/a.ts` around lines 12-14, or as `12-14`: entries under a
 * section titled with a path.
 */
export function placesIn(text: string): string[] {
    const places = new Set<string>();
    let sectionFile: string | null = null;

    for (const line of text.split("\n")) {
        const words = line.split(/[\s`"'()[\],;*<>|]+/).filter((word) => word !== "" && !word.includes("://"));
        const files = words.flatMap(
            (word) => word.match(/^@?((?:.*[\\/])?[^\\/:]*\.[A-Za-z][\w-]{0,9})[.:]?$/)?.[1] ?? []
        );

        for (const word of words) {
            const place = word.match(/^@?(.*\.[A-Za-z][\w-]{0,9})(?::|#L)(\d+)(?:[-–]L?(\d+))?[.:]?$/);

            if (place) {
                places.add(placeOf({ file: place[1], from: place[2], to: place[3] }));
            }
        }

        if (/^[\s>]*(?:▸|<summary\b)/.test(line)) {
            sectionFile = files[0] ?? null;
        }

        const around = line.match(/\blines?\s+(\d+)(?:\s*(?:-|–|to)\s*(\d+))?/i);
        const entry = line.match(/^[\s>*_-]*`(\d+)(?:-(\d+))?`:/);

        if (around && files.length > 0) {
            places.add(placeOf({ file: files[0], from: around[1], to: around[2] }));
        } else if (entry && sectionFile) {
            places.add(placeOf({ file: sectionFile, from: entry[1], to: entry[2] }));
        }
    }

    return [...places];
}

/** The places a text names that are not among `known`. */
export function placesOutside(known: readonly string[], text: string): string[] {
    const shown = new Set(known.map(startOf));
    return placesIn(text).filter((place) => !shown.has(startOf(place)));
}

function placeOf({ file, from, to }: { file: string; from: string; to?: string }): string {
    return to && to !== from ? `${file}:${from}-${to}` : `${file}:${from}`;
}

/** Two reports of one finding often give another end line, so a place is compared by its first line. */
function startOf(place: string): string {
    return place.replace(/-\d+$/, "");
}

/** Reads the words of a title: without the icon before them and the count after them. */
function isFoldedTitle(title: string): boolean {
    const words = title.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s*(?::\s*\d+|\(\d+\))$/, "");
    return FOLDED_SECTIONS.some((row) => row.title.test(words));
}

/** A suggested change or a declared severity makes a section a finding, whatever its title says. */
function holdsFinding(raw: string): boolean {
    return raw.split("\n").some((line) => {
        const info = line.match(FENCE)?.[3].trim();
        return /^suggestion\b/.test(info ?? "") || declaredReviewClass(line.replace(LINE_PREFIX, "")) !== null;
    });
}

/** Replaces code by one-line placeholders and drops HTML comments, reading left to right so neither hides the other. */
function maskCode(source: string): { text: string; hidden: string[]; unmask: (text: string) => string } {
    const code: string[] = [];
    const hidden: string[] = [];
    const mask = (piece: string): string => `${MASK_OPEN}${code.push(piece) - 1}${MASK_CLOSE}`;
    let text = "";
    let at = 0;
    let isLineStart = true;

    while (at < source.length) {
        const fenceEnd = isLineStart ? fenceEndAt(source, at) : null;

        if (fenceEnd !== null) {
            text += mask(source.slice(at, fenceEnd));
            at = fenceEnd;
            isLineStart = false;
            continue;
        }

        NEXT_TOKEN.lastIndex = at;
        const next = NEXT_TOKEN.exec(source);

        if (!next) {
            text += source.slice(at);
            break;
        }

        const [token] = next;
        const afterToken = next.index + token.length;
        text += source.slice(at, next.index);
        isLineStart = token === "\n";
        at = afterToken;

        if (token === "<!--") {
            const end = source.indexOf("-->", afterToken);

            if (end === -1) {
                text += token;
            } else {
                hidden.push(source.slice(afterToken, end));
                at = end + 3;
            }
        } else if (token === "\n") {
            text += token;
        } else {
            const end = token.startsWith("`") ? spanEndAt(source, afterToken, token) : preEndAt(source, afterToken);
            text += end === null ? token : mask(source.slice(next.index, end));
            at = end ?? afterToken;
        }
    }

    return { text, hidden, unmask: (piece) => piece.replace(MASKED, (_, index: string) => code[Number(index)]) };
}

/** Where the fenced block that opens at `start` ends; null when no fence opens there. An open fence runs to the end. */
function fenceEndAt(source: string, start: number): number | null {
    const lineEnd = (from: number): number => {
        const end = source.indexOf("\n", from);
        return end === -1 ? source.length : end;
    };
    let end = lineEnd(start);
    const opener = source.slice(start, end).match(FENCE);

    if (!opener || (opener[2].startsWith("`") && opener[3].includes("`"))) {
        return null;
    }

    const quotes = opener[1].split(">").length - 1;
    const maxIndent = opener[1].slice(opener[1].lastIndexOf(">") + 1).length + 3;

    while (end < source.length) {
        const next = lineEnd(end + 1);
        const line = source.slice(end + 1, next);
        const unquoted = quotes === 0 ? line : line.replace(new RegExp(`^(?:[ \\t]*>){${quotes}}`), "");

        if (quotes > 0 && unquoted === line) {
            // The quote ended, and its open fence with it.
            return end;
        }

        const run = unquoted.trim();
        const indent = unquoted.search(/\S|$/);

        // A closing fence is indented by at most three spaces more than its opener; a deeper one is code.
        if (indent <= maxIndent && run.length >= opener[2].length && run === opener[2][0].repeat(run.length)) {
            return next;
        }

        end = next;
    }

    return source.length;
}

/** Where the inline code span ends whose opening run of backticks is `run`; null for a run with no partner in its paragraph. */
function spanEndAt(source: string, from: number, run: string): number | null {
    const depth = quoteDepth(source.slice(source.lastIndexOf("\n", from - 1) + 1, from));
    let start = from;

    while (start <= source.length) {
        const newline = source.indexOf("\n", start);
        const line = source.slice(start, newline === -1 ? source.length : newline);

        if (start !== from) {
            const words = line.replace(/^[\s>]+/, "");

            if (words === "" || quoteDepth(line) > depth || BLOCK_START.test(words)) {
                return null;
            }
        }

        const close = [...line.matchAll(/`+/g)].find((match) => match[0].length === run.length);

        if (close) {
            return start + close.index + run.length;
        }

        if (newline === -1) {
            break;
        }

        start = newline + 1;
    }

    return null;
}

function quoteDepth(line: string): number {
    return line.match(/^(?:[ \t]*>)*/)?.[0].replace(/[ \t]/g, "").length ?? 0;
}

function preEndAt(source: string, from: number): number | null {
    const close = /<\/pre\s*>/gi;
    close.lastIndex = from;
    return close.exec(source) ? close.lastIndex : null;
}

function attribute(tag: string, name: string): string | null {
    const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    return match ? decodeEntities(match[1] ?? match[2] ?? match[3]) : null;
}

/** An icon becomes its alt text, which can be the only place that says "High". A picture with content keeps its link. */
function iconsToText(text: string): string {
    return text.replace(
        /<picture\b[^>]*>([\s\S]*?)<\/picture>( ?)|<img\b[^>]*>( ?)/gi,
        (whole, inner?: string, ...rest) => {
            const tag = inner === undefined ? whole : (inner.match(/<img\b[^>]*>/i)?.[0] ?? "");
            const src = attribute(tag, "src") ?? "";
            const alt = attribute(tag, "alt")?.trim();
            const sides = [attribute(tag, "width"), attribute(tag, "height")].map((side) =>
                Number.parseInt(side ?? "", 10)
            );
            const isIcon =
                inner !== undefined || alt === "" || ICON_FILE.test(src) || sides.some((side) => side <= ICON_SIDE);
            const said = isIcon ? (alt ?? src.match(ICON_FILE)?.[1] ?? "") : `![${alt ?? ""}](${src})`;
            const space = rest[0] ?? rest[1] ?? "";

            // "<icon> Major" is "Major", with no space left at its start.
            return said === "" ? "" : `${said}${space}`;
        }
    );
}

function parseSections(text: string): Node[] {
    const root: Node[] = [];
    const open: Array<{ section: Section; start: number }> = [];
    const tag = /<details\b[^>]*>|<\/details\s*>|<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/gi;
    let at = 0;

    for (const match of text.matchAll(tag)) {
        const nodes = open.at(-1)?.section.nodes ?? root;
        nodes.push(text.slice(at, match.index));
        at = match.index + match[0].length;

        if (/^<details/i.test(match[0])) {
            const section: Section = { title: "", nodes: [], raw: "", isClosed: false };
            nodes.push(section);
            open.push({ section, start: match.index });
        } else if (/^<summary/i.test(match[0])) {
            const current = open.at(-1);
            const title = plainLine(match[1]);

            if (current && current.section.title === "") {
                current.section.title = title;
            } else {
                nodes.push(title);
            }
        } else {
            const closed = open.pop();

            if (closed) {
                closed.section.isClosed = true;
                closed.section.raw = text.slice(closed.start, at);
            }
        }
    }

    (open.at(-1)?.section.nodes ?? root).push(text.slice(at));
    return root;
}

function renderNodes(options: { nodes: Node[]; depth: number; fold: (section: Section) => boolean }): string {
    const { nodes, depth, fold } = options;

    return nodes
        .map((node) => {
            if (typeof node === "string") {
                return unwrapLayout(node);
            }

            if (fold(node)) {
                return "\n";
            }

            const content = renderNodes({ nodes: node.nodes, depth: depth + 1, fold });
            const isEmptied = /^[\s>]*$/.test(content) && node.nodes.some((child) => typeof child !== "string");
            return isEmptied ? "\n" : `\n\n${"▸".repeat(depth)} ${node.title || "Details"}\n${content}\n\n`;
        })
        .join("");
}

const BLOCK_TAGS = "p|div|center|blockquote|ul|ol|dl|dd|dt|table|thead|tbody|tfoot|tr|hr|section|article";
const INLINE_TAGS = "span|strong|b|em|i|u|small|font|kbd|ins|mark|picture|source|details|summary|li|td|th|sub|sup|a";

/** Turns the layout tags GitHub and GitLab render into the markdown or the line break that says the same. */
function unwrapLayout(text: string): string {
    return (
        text
            .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_, attributes: string, inner: string) => {
                const label = plainLine(inner);
                const href = attribute(` ${attributes}`, "href");
                return label && href ? `[${label}](${href})` : label;
            })
            // An anchor nobody closed still names its page.
            .replace(/<a\b[^>]*>/gi, (tag) => `${attribute(tag, "href") ?? ""} `)
            .replace(/<code\b[^>]*>([^<\n`]*)<\/code\s*>/gi, (_, code: string) => `\`${decodeEntities(code)}\``)
            .replace(/<br\s*\/?>/gi, (_, offset: number, all: string) => {
                const line = all.slice(all.lastIndexOf("\n", offset - 1) + 1, offset);
                return /^[\s>]*\|/.test(line) ? " " : "\n";
            })
            .replace(/<h([1-6])\b[^>]*>\s*/gi, (_, level: string) => `\n${"#".repeat(Number(level))} `)
            .replace(/<\/h[1-6]\s*>/gi, "\n")
            .replace(/<li\b[^>]*>/gi, "\n- ")
            .replace(/<\/t[dh]\s*>\s*(?=<\/tr)/gi, "")
            .replace(/<\/t[dh]\s*>\s*/gi, " | ")
            .replace(/<\/?(?:del|s|strike)\s*>/gi, "~~")
            .replace(/(?<=\w)<sup\b[^>]*>(?=\w)/gi, "^")
            .replace(/(?<=\w)<sub\b[^>]*>(?=\w)/gi, "_")
            // Text after a list or a paragraph is not part of its last line.
            .replace(/<\/(?:ul|ol|p|blockquote|table)\s*>/gi, "\n\n")
            .replace(new RegExp(`</?(?:${BLOCK_TAGS})(?:\\s[^<>]*)?/?>`, "gi"), "\n")
            .replace(new RegExp(`</?(?:${INLINE_TAGS})(?:\\s[^<>]*)?/?>`, "gi"), "")
            .replace(/&nbsp;/gi, " ")
    );
}

function plainLine(html: string): string {
    return unwrapLayout(html)
        .replace(/\s+/g, " ")
        .replace(/^[#\s]+/, "")
        .trim();
}

/** Trims line ends and keeps one of several blank lines; a line of quote marks alone is blank. */
function tidyLines(text: string): string {
    return text
        .split("\n")
        .map((line) => (/^[\s>]*$/.test(line) ? "" : line.trimEnd()))
        .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
        .join("\n");
}

const ENTITIES: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', "#39": "'", nbsp: " " };

function decodeEntities(text: string): string {
    return text.replace(/&(lt|gt|amp|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name]);
}
