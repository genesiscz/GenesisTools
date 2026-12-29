import { UNREAD_FORMULA } from "@genesiscz/utils/text/unread";
import { shifted } from "./html-shifted";

/** A formula of a page (MathML) as text on one line, as long as it is a simple one: 10⁹, 1.5 × 10⁹, m/s, E = mc². */

interface Node {
    tag: string;
    text: string;
    children: Node[];
}

const PART = /<(\/?)([a-z][\w:]*)[^>]*?(\/?)>|([^<]+)/gi;
/** Signs that nobody sees: "2x" is written with an invisible times. */
const INVISIBLE = /[\u2061-\u2064]/g;
const ROWS = new Set(["math", "mrow", "mstyle", "mpadded", "semantics", "mfenced", "merror"]);
/** They say the formula once more in another language, or nothing. */
const SILENT = new Set(["annotation", "annotation-xml", "mspace", "mphantom", "none", "mprescripts"]);

function treeOf(markup: string): Node {
    const root: Node = { tag: "mrow", text: "", children: [] };
    const open = [root];

    for (const [, end, tag, isEmpty, text] of markup.matchAll(PART)) {
        const parent = open.at(-1) ?? root;

        if (text !== undefined) {
            parent.text += text;
            continue;
        }

        if (end) {
            const at = open.findLastIndex((node) => node.tag === tag?.toLowerCase());
            open.length = at > 0 ? at : open.length;
            continue;
        }

        const node: Node = { tag: (tag ?? "").toLowerCase(), text: "", children: [] };
        parent.children.push(node);

        if (!isEmpty) {
            open.push(node);
        }
    }

    return root;
}

/** Null: this formula has a part that does not go into one line. */
function lineOf(node: Node, decode: (text: string) => string): string | null {
    const { tag, children } = node;

    if (SILENT.has(tag)) {
        return "";
    }

    if (children.length === 0) {
        const text = decode(node.text).replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
        return tag === "mtext" ? ` ${text} ` : tag === "mo" && /^[=<>≤≥≈+−×·⋅*]$/.test(text) ? ` ${text} ` : text;
    }

    const parts = children.map((child) => lineOf(child, decode));
    const lines = parts.filter((part) => part !== null);

    if (lines.length < parts.length) {
        return null;
    }

    const [first = "", second = ""] = lines;

    if (ROWS.has(tag)) {
        // Two numbers side by side are no number of this page.
        const isSplit = lines.some((line, index) => /\d$/.test(line) && /^\d/.test(lines[index + 1] ?? ""));
        return isSplit ? null : lines.join("");
    }

    if (tag === "msup" || tag === "msub") {
        const base = /^[\d.,]+$|^\p{L}+$|^\(.*\)$/u.test(first.trim()) ? first.trim() : `(${first.trim()})`;
        return base + shifted({ before: "", text: second, is: tag === "msup" ? "raised" : "lowered" });
    }

    return tag === "mfrac" && lines.every((line) => /^\s*[\d\p{L}]+\s*$/u.test(line))
        ? `${first.trim()}/${second.trim()}`
        : null;
}

/** The formula between <math> and </math>. One that is no simple line is named as a formula that nobody read. */
export function mathText(markup: string, decode: (text: string) => string): string {
    const line = lineOf(treeOf(markup), decode)?.replace(/\s+/g, " ").trim();
    return line ? line : ` ${UNREAD_FORMULA} `;
}
