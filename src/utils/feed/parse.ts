/** One item of an RSS 2.0 or Atom feed, with the few fields a reader needs. */
export interface ParsedFeedItem {
    guid: string;
    title: string;
    link: string | null;
    summary: string | null;
    publishedAt: string | null;
}

const MAX_ITEMS = 50;
/** The longest feed text read: the first MAX_ITEMS items of a real feed sit far inside it, and the masked copy stays bounded. */
const MAX_FEED_CHARS = 4_000_000;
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

/**
 * The text with each CDATA body and each comment blanked to spaces of the same length, so a tag-shaped string inside
 * them is not found as an element, while every index still points at the same place in the original text.
 */
function markupOnly(text: string): string {
    return text
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, body: string) => `<![CDATA[${" ".repeat(body.length)}]]>`)
        .replace(/<!--[\s\S]*?-->/g, (match) => " ".repeat(match.length));
}

/** The content of the first child element called name; markup inside CDATA or a comment is never taken for it. */
function tag(block: string, name: string): string | null {
    const match = new RegExp(`<${name}(?:\\s[^>]*)?>${CONTENT}</${name}>`, "id").exec(markupOnly(block));
    const span = match?.indices?.[1];

    return span ? block.slice(span[0], span[1]).trim() : null;
}

/** One opening tag: its lower-case name, the text of its attributes, and where it starts and ends. */
export interface OpenTag {
    name: string;
    attributes: string;
    start: number;
    end: number;
}

/** An opening tag. A quoted attribute value may hold ">" (a JSON value in an attribute does). */
const OPEN_TAG = /<([a-z][\w:.-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/gi;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Every opening tag of a text, in order. Comments and CDATA are not blanked here: a caller that needs it does so first. */
export function* openTags(text: string): Generator<OpenTag> {
    for (const match of text.matchAll(OPEN_TAG)) {
        const start = match.index ?? 0;
        yield { name: match[1].toLowerCase(), attributes: match[2], start, end: start + match[0].length };
    }
}

/**
 * The attributes of one opening tag by lower-case name, values as written (not entity-decoded). An attribute without
 * a value maps to "", and a repeated name keeps its first value, as HTML does. Spaces around "=" are allowed, as in XML.
 */
export function tagAttributes(attributes: string): Map<string, string> {
    const out = new Map<string, string>();

    for (const match of attributes.matchAll(ATTRIBUTE)) {
        const name = match[1].toLowerCase();

        if (!out.has(name)) {
            out.set(name, match[2] ?? match[3] ?? match[4] ?? "");
        }
    }

    return out;
}

/** The attribute of the first element called name that carries it, entity-decoded: an href writes "&" as "&amp;". */
function attr(block: string, name: string, attribute: string): string | null {
    for (const open of openTags(markupOnly(block))) {
        const value = open.name === name ? tagAttributes(open.attributes).get(attribute) : undefined;

        if (value) {
            return decodeEntities(value);
        }
    }

    return null;
}

/** The Atom link a reader opens: rel="alternate" or no rel. A self, edit or enclosure link is never the item's page. */
function atomLink(block: string): string | null {
    for (const open of openTags(markupOnly(block))) {
        if (open.name !== "link") {
            continue;
        }

        const attributes = tagAttributes(open.attributes);
        const rel = attributes.get("rel")?.trim().toLowerCase();
        const href = attributes.get("href");

        if (href && (!rel || rel === "alternate")) {
            return decodeEntities(href);
        }
    }

    return null;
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
export function parseFeed(input: string): { title: string | null; items: ParsedFeedItem[] } {
    const xml = input.length > MAX_FEED_CHARS ? input.slice(0, MAX_FEED_CHARS) : input;
    const markup = markupOnly(xml);
    const isAtom = /<feed[\s>]/i.test(markup) && !/<rss[\s>]/i.test(markup);
    const itemTag = isAtom ? "entry" : "item";
    // Comments and CDATA are blanked in markup, so an element-shaped string there is no item and ends none.
    const blocks = markup.matchAll(new RegExp(`<${itemTag}(?:\\s[^>]*)?>${CONTENT}</${itemTag}>`, "gid"));
    // `search` answers -1 when the item tag is absent, and -1 is truthy: a
    // `|| xml.length` fallback there sliced the last byte off the document
    // instead of reading all of it.
    const itemAt = markup.search(new RegExp(`<${itemTag}[\\s>]`, "i"));
    const head = itemAt === -1 ? xml : xml.slice(0, itemAt);
    const title = tag(head, "title");
    const items: ParsedFeedItem[] = [];
    let read = 0;

    // The matches are read lazily up to MAX_ITEMS; the masking above reads the whole text, at most MAX_FEED_CHARS.
    for (const match of blocks) {
        const span = match.indices?.[1];

        if (!span) {
            continue;
        }

        if (read === MAX_ITEMS) {
            break;
        }

        read++;
        const block = xml.slice(span[0], span[1]);
        const itemTitle = stripTags(tag(block, "title") ?? "");
        const link = isAtom
            ? (atomLink(block) ?? stripTags(tag(block, "link") ?? ""))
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
