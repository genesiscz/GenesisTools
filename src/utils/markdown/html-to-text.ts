import { UNREAD_FORMULA, UNREAD_SPLIT } from "@genesiscz/utils/text/unread";
import { mathText } from "./html-math";
import { shifted } from "./html-shifted";

/** Elements that stand inside a sentence. Every other tag ends a word. */
const INLINE = new Set(
    "a abbr acronym b bdi bdo big cite code data dfn em font i ins kbd label mark output q ruby s samp small span strong sub sup time tt u var wbr del strike nobr".split(
        " "
    )
);
/** What a reader does not read: programs, drawings, and words that the page itself crossed out. */
const UNSEEN = new Set(["script", "style", "noscript", "template", "svg", "del", "s", "strike"]);
/** Their content is no markup, so it is left as a whole. */
const RAW = new Set(["script", "style", "noscript", "template", "svg"]);
const EMPTY = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));

/** Pairs of a name and its character, one after the other. */
const pairsOf = (text: string) =>
    [...text.matchAll(/(\w+) (\S+)/g)].map(([, name, sign]): [string, string] => [name, sign]);
const GREEK = pairsOf(
    "alpha α beta β gamma γ delta δ epsilon ε zeta ζ eta η theta θ iota ι kappa κ lambda λ mu μ nu ν xi ξ omicron ο pi π " +
        "rho ρ sigma σ tau τ upsilon υ phi φ chi χ psi ψ omega ω"
);
/** The names of HTML that are no letter with an accent. A name tells large from small letters. */
const NAMED: Readonly<Record<string, string>> = Object.fromEntries([
    ...pairsOf('amp & AMP & lt < LT < gt > GT > quot " QUOT " apos \' copy © COPY © reg ® REG ® trade ™'),
    ...pairsOf("ndash – mdash — lsquo ‘ rsquo ’ sbquo ‚ ldquo “ rdquo ” bdquo „ laquo « raquo » lsaquo ‹ rsaquo ›"),
    ...pairsOf("hellip … middot · bull • dagger † Dagger ‡ permil ‰ prime ′ Prime ″ sect § para ¶ iexcl ¡ iquest ¿"),
    ...pairsOf("deg ° times × divide ÷ minus − plusmn ± frac12 ½ frac14 ¼ frac34 ¾ sup1 ¹ sup2 ² sup3 ³ micro µ"),
    ...pairsOf("le ≤ ge ≥ ne ≠ asymp ≈ infin ∞ radic √ sum ∑ prod ∏ larr ← uarr ↑ rarr → darr ↓ harr ↔ not ¬"),
    ...pairsOf("euro € pound £ yen ¥ cent ¢ curren ¤ fnof ƒ ordf ª ordm º brvbar ¦ acute ´ uml ¨ cedil ¸ macr ¯"),
    ...pairsOf("szlig ß aelig æ AElig Æ oelig œ OElig Œ oslash ø Oslash Ø eth ð ETH Ð thorn þ THORN Þ"),
    ...pairsOf("lstrok ł Lstrok Ł dstrok đ Dstrok Đ inodot ı sigmaf ς"),
    ...GREEK,
    ...GREEK.map(([name, sign]) => [name[0].toUpperCase() + name.slice(1), sign.toUpperCase()]),
]);
/** Spaces that the words are joined with, as with any other space. */
const SPACES = new Set(["nbsp", "ensp", "emsp", "thinsp"]);
/** A letter and its accent, as "eacute" and "Ccaron" name them; the two together are one character. */
const ACCENTED = /^([A-Za-z])(acute|grave|circ|uml|tilde|cedil|caron|ring|ogon|breve|macr|dblac|dot)$/;
const ACCENTS: Readonly<Record<string, string>> = {
    ...{ acute: "\u0301", grave: "\u0300", circ: "\u0302", uml: "\u0308", tilde: "\u0303", cedil: "\u0327" },
    ...{
        caron: "\u030c",
        ring: "\u030a",
        ogon: "\u0328",
        breve: "\u0306",
        macr: "\u0304",
        dblac: "\u030b",
        dot: "\u0307",
    },
};

/** The character that a name of HTML stands for; an unknown name stays as it is written. */
function namedCharacter(name: string): string {
    if (SPACES.has(name)) {
        return " ";
    }

    const [, letter, accent] = name.match(ACCENTED) ?? [];

    if (letter && accent) {
        const joined = `${letter}${ACCENTS[accent]}`.normalize("NFC");
        // "gacute" is a letter, "bacute" is none: only what is one character is a name.
        return joined.length === 1 ? joined : `&${name};`;
    }

    return Object.hasOwn(NAMED, name) ? NAMED[name] : `&${name};`;
}

function characterOf(entity: string): string {
    const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));

    if (entity.startsWith("#")) {
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    }

    return namedCharacter(entity);
}

const decoded = (text: string) =>
    text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (_, entity: string) => characterOf(entity));

interface Open {
    tag: string;
    is: "plain" | "unseen" | "raised" | "lowered";
    /** Where its words begin in the text. */
    from: number;
    isNote: boolean;
}

const classOf = (attributes: string) => /\bclass\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.exec(attributes)?.[1] ?? "";
const styleOf = (attributes: string) => /\bstyle\s*=\s*("[^"]*"|'[^']*')/i.exec(attributes)?.[1] ?? "";
const RAISED_CLASS = /(^|[\s"'_-])(sup|super|superscript|exponent)($|[\s"'_-])/i;
const LOWERED_CLASS = /(^|[\s"'_-])(sub|subscript)($|[\s"'_-])/i;
const NOTE_LINK = /\bhref\s*=\s*["']?(?:#|[^"'\s>]*#(?:cite|fn|note|ref|endnote|footnote))/i;
const NOTE_NAME =
    /\b(?:class|id|role|rel|epub:type)\s*=\s*["']?[^"'>]*(?:reference|footnote|noteref|cite|endnote|\bfn)/i;
const FORMULA_PICTURE =
    /(?:class|src|alt)\s*=\s*["']?[^"'>]*(?:math|tex\b|latex|equation|formula|codecogs|displaystyle)/i;

/** Hidden, crossed out, or the second copy that a formula has for the eye. */
function isUnseen(tag: string, attributes: string): boolean {
    const style = styleOf(attributes);
    const bare = attributes.replace(/"[^"]*"|'[^']*'/g, "");
    // Wikipedia hides the formula itself and shows its picture.
    const isHidden =
        (/display\s*:\s*none/i.test(style) || /(^|\s)hidden(\s|=|\/|$)/i.test(bare)) && !/mwe-math/.test(attributes);
    return UNSEEN.has(tag) || isHidden || /line-through/i.test(style) || /katex-html/.test(classOf(attributes));
}

function kindOf(tag: string, attributes: string): Open["is"] {
    const [names, style] = [classOf(attributes), styleOf(attributes)];

    if (isUnseen(tag, attributes)) {
        return "unseen";
    }

    if (tag === "sup" || (INLINE.has(tag) && (RAISED_CLASS.test(names) || /vertical-align\s*:\s*super/i.test(style)))) {
        return "raised";
    }

    return tag === "sub" || (INLINE.has(tag) && (LOWERED_CLASS.test(names) || /vertical-align\s*:\s*sub/i.test(style)))
        ? "lowered"
        : "plain";
}

const TOKEN =
    /<!--[\s\S]*?-->|<(\/?)([a-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|<(\/?)([a-z][\w:-]*)[^>]*>|<![^>]*>|[^<]+|</gi;

/** Goes through a page and keeps what a reader sees, with the meaning of what stands higher, lower or crossed out. */
class Reader {
    /** The blocks that are read, and the one of now. */
    private readonly blocks: string[] = [];
    private text = "";
    /** The open tags inside a line. */
    private open: Open[] = [];
    /** Everything up to the end of this tag is not seen. */
    private unseen: { tag: string; depth: number; toBlock: boolean } | null = null;
    /** A tag stands between the last letter and the next one. */
    private isSplit = false;
    /** How long the block was after the last formula: its picture stands right behind it. */
    private formulaEnds = -1;
    private readonly lastEnds = new Map<string, number>();

    constructor(private readonly html: string) {}

    read(): string {
        const token = new RegExp(TOKEN);

        for (let match = token.exec(this.html); match; match = token.exec(this.html)) {
            const [whole, end = match[4], name = match[5], attributes = ""] = match;

            if (name !== undefined) {
                token.lastIndex = this.tag(name.toLowerCase(), attributes, end === "/", token.lastIndex);
            } else if (!whole.startsWith("<!")) {
                this.words(decoded(whole).replaceAll(UNREAD_SPLIT, ""));
            }
        }

        this.endBlock();
        return this.blocks.join(" ").replace(/\s+/g, " ").trim();
    }

    private words(words: string): void {
        if (this.unseen) {
            return;
        }

        const isInside = this.open.some(({ is, from }) => is !== "plain" && from === this.text.length);
        // Nobody can see here whether the page puts these digits higher, or only a little apart.
        const isUnread = this.isSplit && !isInside && /\d$/.test(this.text) && /^[-−–+]?\d/.test(words);
        this.text += (isUnread ? UNREAD_SPLIT : "") + words;
        this.isSplit = false;
    }

    private formula(text: string): void {
        this.words(text);
        this.formulaEnds = this.text.length;
        this.isSplit = true;
    }

    private endBlock(): void {
        this.closeFrom(0);
        this.blocks.push(this.text);
        this.text = "";
        this.formulaEnds = -1;

        if (this.unseen?.toBlock) {
            this.unseen = null;
        }
    }

    /** Answers where to go on reading. */
    private tag(tag: string, attributes: string, isEnd: boolean, next: number): number {
        const isInline = INLINE.has(tag) || tag === "math" || tag === "img";

        if (!isInline && (!this.unseen || this.unseen.toBlock)) {
            this.endBlock();
        }

        if (RAW.has(tag) || tag === "math") {
            // A drawing that closes itself holds nothing.
            return isEnd || (tag === "svg" && attributes.endsWith("/")) ? next : this.raw(tag, attributes, next);
        }

        if (this.unseen) {
            this.unseen.depth += tag !== this.unseen.tag || EMPTY.has(tag) ? 0 : isEnd ? -1 : 1;
            this.unseen = this.unseen.depth === 0 ? null : this.unseen;
            return next;
        }

        this.isSplit ||= tag !== "wbr";

        if (isEnd) {
            const at = this.open.findLastIndex((item) => item.tag === tag);
            this.closeFrom(at < 0 ? this.open.length : at);
        } else if (tag === "img" && FORMULA_PICTURE.test(attributes) && this.text.length !== this.formulaEnds) {
            this.formula(` ${UNREAD_FORMULA} `);
        } else if (!EMPTY.has(tag) && !attributes.endsWith("/")) {
            this.enter(tag, attributes, next);
        }

        return next;
    }

    /** A program, a drawing or a formula, as a whole. */
    private raw(tag: string, attributes: string, next: number): number {
        const end = this.closeOf(tag, next);

        if (end && !this.unseen && tag === "math") {
            this.formula(mathText(this.html.slice(next, end.index), decoded));
        } else if (end && !this.unseen && tag === "script" && /math\/(?:tex|mml|asciimath)/i.test(attributes)) {
            this.formula(` ${UNREAD_FORMULA} `);
        }

        if (end) {
            return end.index + end[0].length;
        }

        // A program or a sheet of rules with no end runs to the end of the page, as a browser takes it.
        const isOpenToEnd = (tag === "script" || tag === "style") && !attributes.endsWith("/");
        return isOpenToEnd ? this.html.length : next;
    }

    /** The end tag of an element whose content is left as a whole. A drawing and a template can hold their own kind. */
    private closeOf(tag: string, next: number): RegExpExecArray | null {
        const nests = tag === "svg" || tag === "template";
        const marks = new RegExp(`<(/?)${tag}(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, "gi");
        marks.lastIndex = next;
        let depth = 1;

        for (let mark = marks.exec(this.html); mark; mark = marks.exec(this.html)) {
            if (mark[1]) {
                depth--;
            } else if (nests && !(tag === "svg" && mark[0].endsWith("/>"))) {
                depth++;
            }

            if (depth === 0) {
                return mark;
            }
        }

        return null;
    }

    /** Where this tag ends for the last time on the page. */
    private lastEnd(tag: string): number {
        const known = this.lastEnds.get(tag);
        const at = known ?? [...this.html.matchAll(new RegExp(`</${tag}\\s*>`, "gi"))].at(-1)?.index ?? -1;
        this.lastEnds.set(tag, at);
        return at;
    }

    private enter(tag: string, attributes: string, next: number): void {
        const is = kindOf(tag, attributes);

        if (is === "unseen") {
            // Without an end it ends with its block, as a browser takes it at the latest.
            this.unseen = { tag, depth: 1, toBlock: this.lastEnd(tag) < next };
            return;
        }

        if (!INLINE.has(tag)) {
            return;
        }

        const isLink = tag === "a" && NOTE_LINK.test(attributes);

        if (isLink) {
            for (const item of this.open.filter((one) => one.is === "raised")) {
                item.isNote = true;
            }
        }

        const from = this.text.length;
        // "<a href="#note"><sup>2</sup></a>" is a note, and a link that begins with other words is none.
        const isInLink = this.open.some((one) => one.tag === "a" && one.isNote && one.from === from);
        const isNote = isLink || (is === "raised" && (NOTE_NAME.test(attributes) || isInLink));
        this.open.push({ tag, is, from, isNote });
    }

    private closeFrom(at: number): void {
        for (const { is, from, isNote } of this.open.splice(at).reverse()) {
            if (is === "raised" || is === "lowered") {
                const before = this.text.slice(0, from);
                const text = this.text.slice(from).replaceAll(UNREAD_SPLIT, "");
                this.text = before + shifted({ before: before.slice(-40), text, is, note: isNote });
            }
        }
    }
}

/** The words of a page as a reader sees them, on one line: no markup, no scripts, no styles, nothing crossed out. */
export const htmlToText = (html: string): string => new Reader(html).read();

/** What the page calls itself, or null. */
export function titleOfHtml(html: string): string | null {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
    return title ? htmlToText(title) || null : null;
}
