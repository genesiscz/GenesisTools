/** One item of an RSS 2.0 or Atom feed, with the few fields a reader needs. */
export interface ParsedFeedItem {
    guid: string;
    title: string;
    link: string | null;
    summary: string | null;
    publishedAt: string | null;
}

const MAX_ITEMS = 50;
const MAX_CODE_POINT = 0x10_ff_ff;
/**
 * An element's content up to its closing tag, where a CDATA section is one unit: a literal "</item>" inside CDATA is
 * text, not the end of the element. The two branches cannot match the same text, so a failed match stays linear.
 */
const CONTENT = String.raw`((?:<!\[CDATA\[[\s\S]*?\]\]>|[^<]+(?=<)|<(?!!\[CDATA\[))*?)`;

/** Out-of-range numeric entities stay as written; `String.fromCodePoint` would throw on them. */
function fromCodePoint(code: number, original: string): string {
    return Number.isFinite(code) && code >= 0 && code <= MAX_CODE_POINT ? String.fromCodePoint(code) : original;
}

/** Decodes the XML and HTML entities a feed or an attribute value uses, and unwraps CDATA sections. */
export function decodeEntities(value: string): string {
    return value
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&nbsp;/g, " ")
        .replace(/&#(\d+);/g, (match, code: string) => fromCodePoint(Number(code), match))
        .replace(/&#x([0-9a-f]+);/gi, (match, code: string) => fromCodePoint(Number.parseInt(code, 16), match))
        .replace(/&amp;/g, "&");
}

function stripTags(value: string): string {
    return decodeEntities(value)
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function tag(block: string, name: string): string | null {
    const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>${CONTENT}</${name}>`, "i"));

    return match ? match[1].trim() : null;
}

/** An attribute value, entity-decoded: an Atom href writes "&" in a query as "&amp;". */
function attr(block: string, name: string, attribute: string): string | null {
    const match = block.match(new RegExp(`<${name}\\b[^>]*\\b${attribute}=(?:"([^"]+)"|'([^']+)')[^>]*/?>`, "i"));
    const value = match?.[1] ?? match?.[2];

    return value ? decodeEntities(value) : null;
}

function toIso(value: string | null): string | null {
    if (!value) {
        return null;
    }

    const parsed = new Date(stripTags(value));

    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Tolerant RSS 2.0 / Atom reader for the handful of fields a watcher needs. A
 * regex pass is enough here: feeds are small, we only read text, and it keeps
 * the daemon free of an XML dependency.
 */
export function parseFeed(xml: string): { title: string | null; items: ParsedFeedItem[] } {
    const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
    const itemTag = isAtom ? "entry" : "item";
    const blocks = xml.matchAll(new RegExp(`<${itemTag}(?:\\s[^>]*)?>${CONTENT}</${itemTag}>`, "gi"));
    // `search` answers -1 when the item tag is absent, and -1 is truthy: a
    // `|| xml.length` fallback there sliced the last byte off the document
    // instead of reading all of it.
    const itemAt = xml.search(new RegExp(`<${itemTag}[\\s>]`, "i"));
    const head = itemAt === -1 ? xml : xml.slice(0, itemAt);
    const title = tag(head, "title");
    const items: ParsedFeedItem[] = [];
    let read = 0;

    // The matches are read lazily, so a long feed is scanned only up to its first MAX_ITEMS items.
    for (const [, block] of blocks) {
        if (read === MAX_ITEMS) {
            break;
        }

        read++;
        const itemTitle = stripTags(tag(block, "title") ?? "");
        const link = isAtom
            ? (attr(block, "link", "href") ?? stripTags(tag(block, "link") ?? ""))
            : stripTags(tag(block, "link") ?? "") || attr(block, "link", "href");
        const guid = stripTags(tag(block, isAtom ? "id" : "guid") ?? "") || link || itemTitle;

        if (!guid) {
            continue;
        }

        const summaryRaw = isAtom
            ? (tag(block, "summary") ?? tag(block, "content"))
            : (tag(block, "description") ?? tag(block, "content:encoded"));
        const summary = summaryRaw ? stripTags(summaryRaw).slice(0, 500) : null;
        const publishedAt = toIso(
            isAtom
                ? (tag(block, "published") ?? tag(block, "updated"))
                : (tag(block, "pubDate") ?? tag(block, "dc:date"))
        );

        items.push({ guid, title: itemTitle || guid, link: link || null, summary, publishedAt });
    }

    return { title: title ? stripTags(title) : null, items };
}
