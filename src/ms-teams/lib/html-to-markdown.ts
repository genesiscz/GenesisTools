import { htmlToMarkdown } from "@genesiscz/utils/markdown/html-to-md";
import { decodeTeamsString } from "./decode";
import { parseAmsObjectId } from "./disk-cache";
import { sanitizeHtml } from "./export/html";
import type { Attachment } from "./types";

/**
 * Convert a Teams RichText/Html body to markdown, keeping headings, lists, links,
 * emphasis, tables and code. Reply quotes are dropped (export already has replyTo).
 * AMS images with a local file become inline markdown images; unresolved AMS tags are dropped.
 */
export function teamsHtmlToMarkdown(html: unknown, attachments: Attachment[] = []): string {
    const raw = decodeTeamsString(html);

    if (!raw) {
        return "";
    }

    let prepared = stripReplyQuotes(raw);
    prepared = prepared.replace(/&nbsp;/gi, " ").replace(/\u00a0/g, " ");
    prepared = markMentions(prepared);
    prepared = paragraphsAsLines(prepared);
    prepared = hoistOrphanNestedLists(prepared);
    prepared = rewriteImages(prepared, attachments);
    prepared = sanitizeHtml(prepared);

    return tidyMarkdown(htmlToMarkdown(prepared));
}

const REPLY_ITEMTYPE = /itemtype=["']http:\/\/schema\.skype\.com\/Reply["']/i;

/** Index just past the `</blockquote>` closing the tag that opened before `from`. */
function endOfBlockquote(html: string, from: number): number {
    const tag = /<blockquote\b[^>]*>|<\/blockquote\s*>/gi;
    tag.lastIndex = from;
    let depth = 1;

    for (let m = tag.exec(html); m !== null; m = tag.exec(html)) {
        depth += m[0].startsWith("</") ? -1 : 1;

        if (depth === 0) {
            return tag.lastIndex;
        }
    }

    // Unbalanced markup: drop the rest rather than leave half a quote behind.
    return html.length;
}

/**
 * A Reply quote may contain another blockquote (a reply to a reply), so the
 * first `</blockquote>` is not necessarily the one that closes it. Matching
 * lazily left the outer quoted text in the export.
 */
function stripReplyQuotes(html: string): string {
    const open = /<blockquote\b[^>]*>/gi;
    let out = "";
    let cursor = 0;

    for (let m = open.exec(html); m !== null; m = open.exec(html)) {
        if (!REPLY_ITEMTYPE.test(m[0])) {
            continue;
        }

        const end = endOfBlockquote(html, open.lastIndex);
        out += html.slice(cursor, m.index);
        cursor = end;
        open.lastIndex = end;
    }

    return out + html.slice(cursor);
}

const MENTION = /<span\b[^>]*itemtype=["']http:\/\/schema\.skype\.com\/Mention["'][^>]*>([^<]*)<\/span>/gi;

/** Teams draws a mention as a coloured name; in markdown it is a bold "@name", so it does not read as plain text. */
function markMentions(html: string): string {
    return html.replace(MENTION, (_match, name: string) => {
        const trimmed = name.trim();

        return trimmed ? `<strong>@${trimmed}</strong>` : "";
    });
}

const LINE_BREAK = "<br data-teams-line>";

/**
 * In Teams every <p> is one line and an empty <p> is the blank line between two blocks. Converted paragraph
 * by paragraph, each line became its own markdown paragraph and the indent of a typed list or of code was lost.
 */
function paragraphsAsLines(html: string): string {
    return html
        .replace(/<pre\b[\s\S]*?<\/pre>/gi, (block) => block.replace(/<br\s*\/?>(?:\r?\n)?/gi, "\n"))
        .replace(/<br\s*\/?>\r?\n?/gi, LINE_BREAK)
        .replace(/<\/p>\s*<p\b[^>]*>/gi, LINE_BREAK)
        .replace(/(?:<br data-teams-line>\s*){2,}/gi, "</p><p>")
        .replace(/(<p\b[^>]*>|<br data-teams-line>)( {2,})/gi, (_match, open: string, indent: string) => {
            return open + "\u00a0".repeat(indent.length);
        });
}

/**
 * Teams often stores an indent as an empty <li> wrapping a nested list.
 * Fold that into the previous item so markdown keeps a real nested list.
 */
function hoistOrphanNestedLists(html: string): string {
    return html.replace(/<\/li>\s*<li>\s*<(ul|ol)\b/gi, "<$1");
}

function rewriteImages(html: string, attachments: Attachment[]): string {
    return html.replace(/<img\b[^>]*>/gi, (tag) => {
        if (/schema\.skype\.com\/(Emoji|CustomEmoji)/i.test(tag)) {
            const alt = htmlAttr(tag, "alt");

            return alt ? ` ${alt} ` : " ";
        }

        const src = htmlAttr(tag, "src") ?? "";
        const itemId = htmlAttr(tag, "itemid") ?? parseAmsObjectId(src);
        const attachment = findImageAttachment(attachments, src, itemId);

        if (attachment?.localPath) {
            return `<img src="${escapeAttr(attachment.localPath)}" alt="${escapeAttr(attachment.name)}" />`;
        }

        if (/schema\.skype\.com\/AMSImage/i.test(tag) || /asm\.skype\.com/i.test(src)) {
            return " ";
        }

        return tag;
    });
}

function findImageAttachment(attachments: Attachment[], src: string, itemId: string | null): Attachment | undefined {
    return attachments.find((attachment) => {
        if (src && attachment.url === src) {
            return true;
        }

        if (src && attachment.localPath === src) {
            return true;
        }

        if (itemId && attachment.itemId === itemId) {
            return true;
        }

        if (itemId && parseAmsObjectId(attachment.url) === itemId) {
            return true;
        }

        return false;
    });
}

/**
 * A fenced block (from its fence, so a list marker before it is still tidied) or an inline code span. A fence closes
 * only at the quote depth it opened in: a "> ```" line inside a top-level block is code.
 */
const MARKDOWN_CODE =
    /(?<=^((?:[ \t]*>)*)[ \t]*(?:(?:[-*+]|\d+\.)[ \t]+)?)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*\2[ \t]*$|(?<![\\`])(`+)(?!`)[^\n]*?(?<!`)\3(?!`)/gm;

/** A private-use character the text does not hold, so a placeholder is never confused with message text. */
function unusedMark(text: string): string {
    let code = 0xe000;

    while (text.includes(String.fromCharCode(code))) {
        code += 1;
    }

    return String.fromCharCode(code);
}

/** Tidies the prose only: code goes out as Turndown wrote it, with its backslashes and blank lines. */
function tidyMarkdown(markdown: string): string {
    const code: string[] = [];
    const codeMark = unusedMark(markdown);
    const breakMark = unusedMark(markdown + codeMark);
    const prose = markdown.replace(MARKDOWN_CODE, (block) => `${codeMark}${code.push(block) - 1}${codeMark}`);

    return (
        prose
            .replace(/\\([#[\]_\\-])/g, "$1")
            .replace(/\u00a0/g, " ")
            .replace(/^(\s*)\\\*(?= )/gm, "$1*")
            .replace(/^(\s*)-(\s{2,})/gm, "$1- ")
            .replace(/^(\s*)(\d+)\.(\s{2,})/gm, "$1$2. ")
            // Two trailing spaces before another line of text are a hard break: without them both lines render as one.
            .replace(/(?<![ \t\n])[ \t]{2,}\n(?![ \t]*\n)/g, breakMark)
            .replace(/[ \t]+\n/g, "\n")
            .replaceAll(breakMark, "  \n")
            .replace(/\n{3,}/g, "\n\n")
            .trim()
            .replace(new RegExp(`${codeMark}(\\d+)${codeMark}`, "g"), (_match, index: string) => code[Number(index)])
    );
}

function htmlAttr(tag: string, name: string): string | null {
    const match = tag.match(new RegExp(`\\b${name}=["']([^"']*)["']`, "i"));

    return match?.[1] ?? null;
}

function escapeAttr(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}
