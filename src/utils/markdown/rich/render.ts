import { mapOutsideCode } from "@genesiscz/utils/markdown/outside-code";
import { Marked, type RendererObject, type Token, type Tokens } from "marked";
import type { RichProfile, RichStyledTag } from "./profiles";

const HTML_ESCAPES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

const COMMENT_RE = /<!--[\s\S]*?-->/g;
const CALLOUT_RE = /^(\s*(?:>\s*)+)\[!([A-Za-z-]+)\][+-]?(\s*)(.*?)(\s*)$/;
const STYLED_TABLE_TAG_RE = /<(table|th|td)(\s[^>]*)?>/g;

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * An Obsidian callout (`> [!note] Title`) becomes a plain quote that starts with its title in bold on a line of its
 * own, because no paste target knows the callout syntax. A callout without a title shows its kind.
 */
export function calloutsAsQuotes(markdown: string): string {
    return mapOutsideCode(markdown, (prose, { endsLine }) =>
        prose.replace(CALLOUT_RE, (_match, quote: string, kind: string, _gap: string, title: string, tail: string) => {
            const label = title || kind.charAt(0).toUpperCase() + kind.slice(1);

            // A title fragment that stops before inline code keeps that code on its line; one that ends the line
            // (trailing spaces included) gets the body on a line of its own.
            return endsLine ? `${quote}**${label}**\n${quote.trimEnd()}` : `${quote}**${label}**${tail}`;
        })
    );
}

/** Renders markdown as HTML that survives a paste into the profile's target. */
export function renderRichHtml(markdown: string, profile: RichProfile): string {
    const marked = new Marked({ gfm: true, breaks: false });
    marked.use({ renderer: richRenderer(profile) });

    const html = marked.parse(calloutsAsQuotes(markdown), { async: false });

    return styleTables(html, profile);
}

function styleAttribute(profile: RichProfile, tag: RichStyledTag): string {
    const css = profile.inlineStyles?.[tag];

    return css ? ` style="${escapeHtml(css)}"` : "";
}

function styleTables(html: string, profile: RichProfile): string {
    if (!profile.inlineStyles?.table && !profile.inlineStyles?.th && !profile.inlineStyles?.td) {
        return html;
    }

    return html.replace(STYLED_TABLE_TAG_RE, (_match, tag: "table" | "th" | "td", attributes = "") => {
        return `<${tag}${attributes}${styleAttribute(profile, tag)}>`;
    });
}

function isInlineBlock(token: Token): token is Tokens.Text | Tokens.Paragraph {
    return token.type === "text" || token.type === "paragraph";
}

function isList(token: Token): token is Tokens.List {
    return token.type === "list";
}

/**
 * Splits a list item's blocks at its first code block, also one inside a nested list, so the code can leave every
 * list around it. The blocks before stay in the item (a nested list keeps the items before the code); the code and
 * everything after it come out in order, the rest of a nested list as a list of its own.
 */
function splitAtCode(tokens: Token[]): { inside: Token[]; after: Token[] } {
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.type === "code") {
            return { inside: tokens.slice(0, index), after: tokens.slice(index) };
        }

        if (!isList(token)) {
            continue;
        }

        for (let at = 0; at < token.items.length; at++) {
            const split = splitAtCode(token.items[at].tokens);

            if (split.after.length === 0) {
                continue;
            }

            const head = [
                ...token.items.slice(0, at),
                ...(split.inside.length > 0 ? [{ ...token.items[at], tokens: split.inside }] : []),
            ];
            const rest = token.items.slice(at + 1);
            const first = token.start === "" ? 1 : token.start;
            const tail: Tokens.List = { ...token, items: rest, start: token.ordered ? first + at + 1 : token.start };

            return {
                inside: [...tokens.slice(0, index), ...(head.length > 0 ? [{ ...token, items: head }] : [])],
                after: [...split.after, ...(rest.length > 0 ? [tail] : []), ...tokens.slice(index + 1)],
            };
        }
    }

    return { inside: tokens, after: [] };
}

function richRenderer(profile: RichProfile): RendererObject {
    const { rewrites } = profile;

    return {
        html({ text }) {
            return text.replace(COMMENT_RE, "");
        },
        heading({ tokens }) {
            if (!rewrites.headingsAsBold) {
                return false;
            }

            return `<p><strong>${this.parser.parseInline(tokens)}</strong></p>\n`;
        },
        code({ text, lang }) {
            const language = (lang ?? "").trim().split(/\s+/)[0] ?? "";
            const cls = !rewrites.plainCode && language ? ` class="language-${escapeHtml(language)}"` : "";

            return `<pre${styleAttribute(profile, "pre")}><code${cls}>${escapeHtml(text)}</code></pre>\n`;
        },
        codespan({ text }) {
            if (!profile.inlineStyles?.code) {
                return false;
            }

            return `<code${styleAttribute(profile, "code")}>${escapeHtml(text)}</code>`;
        },
        blockquote({ tokens }) {
            if (!profile.inlineStyles?.blockquote) {
                return false;
            }

            return `<blockquote${styleAttribute(profile, "blockquote")}>\n${this.parser.parse(tokens)}</blockquote>\n`;
        },
        list(token) {
            const numbersAsText = rewrites.numbersAsText && token.ordered;

            if (!numbersAsText && !rewrites.codeOutOfLists) {
                return false;
            }

            const inline = (block: Tokens.Text | Tokens.Paragraph): string =>
                block.tokens ? this.parser.parseInline(block.tokens) : escapeHtml(block.text);
            // Blocks that leave the list stand on their own, so a tight item's bare text becomes a paragraph.
            const blocks = (tokens: Token[]): string =>
                tokens
                    .map((block) =>
                        block.type === "text" && isInlineBlock(block)
                            ? `<p>${inline(block)}</p>\n`
                            : this.parser.parse([block])
                    )
                    .join("");
            const first = token.start === "" ? 1 : token.start;
            const tag = token.ordered ? "ol" : "ul";
            let html = "";
            let open = false;

            token.items.forEach((item, index) => {
                const { inside, after } = rewrites.codeOutOfLists
                    ? splitAtCode(item.tokens)
                    : { inside: item.tokens, after: [] };

                if (numbersAsText) {
                    const content = inside.filter((block) => block.type !== "checkbox" && block.type !== "space");
                    const lead = content[0];
                    const box = item.task ? (item.checked ? "☑ " : "☐ ") : "";

                    if (lead && isInlineBlock(lead)) {
                        // A loose task item keeps its checkbox inside its first paragraph; the box above replaces it.
                        const text = lead.tokens
                            ? { ...lead, tokens: lead.tokens.filter((inner) => inner.type !== "checkbox") }
                            : lead;
                        html += `<p>${first + index}. ${box}${inline(text)}</p>\n${blocks(content.slice(1))}`;
                    } else {
                        html += `<p>${first + index}. ${box}</p>\n${blocks(content)}`;
                    }
                } else {
                    if (!open) {
                        const number = first + index;
                        const start = token.ordered && number !== 1 ? ` start="${number}"` : "";
                        html += `<${tag}${start}>\n`;
                        open = true;
                    }

                    html += `<li>${this.parser.parse(inside)}</li>\n`;

                    if (after.length > 0) {
                        html += `</${tag}>\n`;
                        open = false;
                    }
                }

                html += blocks(after);
            });

            if (open) {
                html += `</${tag}>\n`;
            }

            return html;
        },
    };
}
