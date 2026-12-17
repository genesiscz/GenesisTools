import { Lexer, type Token, type Tokens } from "marked";

export interface MarkdownHeading {
    depth: number;
    text: string;
    /** 1-based line of the heading in the text without its frontmatter. */
    line: number;
}

export interface SectionCut {
    /** Keep only the body under this heading, up to the next heading of the same or a higher level. */
    section?: string;
    /** Drop each of these headings with its body. */
    excludeSections?: string[];
}

export class SectionNotFoundError extends Error {
    constructor(
        readonly heading: string,
        readonly available: MarkdownHeading[]
    ) {
        super(`No heading "${heading}" in the markdown`);
        this.name = "SectionNotFoundError";
    }
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

export function stripFrontmatter(markdown: string): string {
    return markdown.replace(FRONTMATTER_RE, "");
}

export function listHeadings(markdown: string): MarkdownHeading[] {
    const headings: MarkdownHeading[] = [];
    let line = 1;

    for (const token of lex(markdown)) {
        if (isHeading(token)) {
            headings.push({ depth: token.depth, text: token.text, line });
        }

        line += countNewlines(token.raw);
    }

    return headings;
}

/** The markdown without its frontmatter, cut to one section and without the excluded ones. */
export function cutSections(markdown: string, cut: SectionCut = {}): string {
    const all = lex(markdown);
    let tokens = all;

    if (cut.section) {
        const at = findHeading(tokens, cut.section, markdown);
        tokens = tokens.slice(at + 1, sectionEnd(tokens, at));
    }

    for (const heading of cut.excludeSections ?? []) {
        const at = findHeading(tokens, heading, markdown);
        tokens = [...tokens.slice(0, at), ...tokens.slice(sectionEnd(tokens, at))];
    }

    // Only blank lines go at the edges: the first line's indent can make it a code block.
    const body = tokens
        .map((token) => token.raw)
        .join("")
        .replace(/^(?:[ \t]*\r?\n)+/, "")
        .trimEnd();
    // A reference link or image resolves through a definition anywhere in the document, so the ones the kept text
    // uses come along, after it.
    const definitions = all.filter(
        (token) => isDefinition(token) && !tokens.includes(token) && mentions(body, token.tag)
    );

    if (definitions.length === 0) {
        return `${body}\n`;
    }

    return `${body}\n\n${definitions.map((token) => token.raw.trim()).join("\n")}\n`;
}

function isDefinition(token: Token): token is Tokens.Def {
    return token.type === "def";
}

/** Whether markdown names a reference label as `[label]`, matched as marked matches labels: case and spacing aside. */
function mentions(markdown: string, label: string): boolean {
    const normal = (text: string) => text.toLowerCase().replace(/\s+/g, " ");
    return normal(markdown).includes(`[${normal(label)}]`);
}

function lex(markdown: string): Token[] {
    return Lexer.lex(stripFrontmatter(markdown), { gfm: true });
}

function isHeading(token: Token): token is Tokens.Heading {
    return token.type === "heading";
}

function findHeading(tokens: Token[], wanted: string, markdown: string): number {
    const key = headingKey(wanted);
    const at = tokens.findIndex((token) => isHeading(token) && headingKey(token.text) === key);

    if (at === -1) {
        throw new SectionNotFoundError(wanted, listHeadings(markdown));
    }

    return at;
}

/** The index of the first token after the section that starts at `at`. */
function sectionEnd(tokens: Token[], at: number): number {
    const start = tokens[at];
    const depth = start && isHeading(start) ? start.depth : 0;

    for (let i = at + 1; i < tokens.length; i++) {
        const token = tokens[i];

        if (token && isHeading(token) && token.depth <= depth) {
            return i;
        }
    }

    return tokens.length;
}

/** Headings match without markdown emphasis, case and extra spaces: `~~4. Free~~` matches "4. free". */
function headingKey(text: string): string {
    return text
        .replace(/[*_~`]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

function countNewlines(text: string): number {
    return text.split("\n").length - 1;
}
