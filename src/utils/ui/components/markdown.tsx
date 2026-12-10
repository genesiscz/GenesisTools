import { Marked, type Tokens } from "marked";
import { memo, useMemo } from "react";

/**
 * Safe GFM markdown → HTML for LLM-generated content (same hardening as the
 * dev-dashboard board renderer): raw HTML in the source is escaped, never
 * injected; only http/https/mailto and relative/anchor hrefs survive; links
 * open in a new tab except in-page anchors (consumers intercept those, e.g.
 * `#cite-N` → player seek).
 */
const marked = new Marked({
    gfm: true,
    breaks: true,
});

function escapeHtml(html: string): string {
    return html.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Attribute-context escape: escapeHtml plus the double-quote that would break out of href="…". */
function escapeAttr(value: string): string {
    return escapeHtml(value).replace(/"/g, "&quot;");
}

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Allow http/https/mailto and relative/anchor URLs; reject javascript:/data:/vbscript: etc. */
function isSafeHref(href: string): boolean {
    try {
        return SAFE_LINK_PROTOCOLS.has(new URL(href, "https://relative.invalid/").protocol);
    } catch {
        return false;
    }
}

marked.use({
    renderer: {
        html({ text }: { text: string }) {
            return escapeHtml(text);
        },
        // Regular function so `this.parser` binds to the renderer; the label is
        // rendered from its tokens (marked escapes it) rather than interpolating
        // raw text.
        link(token: Tokens.Link) {
            const label = this.parser.parseInline(token.tokens);

            if (!isSafeHref(token.href)) {
                return label;
            }

            const external = !token.href.startsWith("#");
            const targetAttrs = external ? ` target="_blank" rel="noreferrer noopener"` : "";
            return `<a href="${escapeAttr(token.href)}"${targetAttrs}>${label}</a>`;
        },
        image(token: Tokens.Image) {
            if (!isSafeHref(token.href)) {
                return escapeHtml(token.text);
            }

            const titleAttr = token.title ? ` title="${escapeAttr(token.title)}"` : "";
            return `<img src="${escapeAttr(token.href)}" alt="${escapeAttr(token.text)}"${titleAttr}>`;
        },
    },
});

export interface RenderMarkdownOptions {
    /**
     * Moves every heading this many levels down, at most to h6: with 2, a "#" heading renders as an h3. A host whose
     * own headings frame the text (a page title in an h1, its parts in h2) passes it, so the text's headings sit below
     * them in the outline a screen reader walks.
     */
    headingOffset?: number;
}

/** A heading tag as marked writes it; raw HTML in the source is escaped above, so no other heading tag reaches here. */
const HEADING_TAG = /<(\/?)h([1-6])>/g;

export function renderMarkdown(md: string, options: RenderMarkdownOptions = {}): string {
    const html = marked.parse(md, { async: false });
    const offset = options.headingOffset ?? 0;

    if (offset === 0) {
        return html;
    }

    return html.replace(
        HEADING_TAG,
        (_tag: string, close: string, level: string) => `<${close}h${Math.min(6, Number(level) + offset)}>`
    );
}

export interface MarkdownProps {
    md: string;
    /** Styling hook — the component ships no styles; theme via a prose class (e.g. `yt-md`). */
    className?: string;
    onClick?: React.MouseEventHandler<HTMLDivElement>;
    /** See {@link RenderMarkdownOptions.headingOffset}. */
    headingOffset?: number;
}

export const Markdown = memo(function Markdown({ md, className, onClick, headingOffset }: MarkdownProps) {
    const html = useMemo(() => renderMarkdown(md, { headingOffset }), [md, headingOffset]);
    // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized above — raw HTML escaped, hrefs protocol-filtered
    return <div className={className} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});
