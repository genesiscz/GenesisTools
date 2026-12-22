/**
 * The search page (M2-20, M3-34): which words matched, a part of the body around the first match, and the chains of
 * references (recheck of, follow-up of, duplicate of) of each result.
 */
import type { OutlineNode } from "@genesiscz/utils/work/tree";

export interface TextPart {
    text: string;
    hit: boolean;
}

/** The words of a query, lower case, each once; operators such as tag:x are not words of the text. */
export function queryWords(query: string): string[] {
    const words = query
        .toLowerCase()
        .split(/\s+/)
        .filter((word) => word.length > 0 && !/^-?[a-z]+:/.test(word));
    return [...new Set(words)];
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The text cut into matched and plain parts, in order; no word gives one plain part. */
export function highlightParts(text: string, words: readonly string[]): TextPart[] {
    if (words.length === 0 || text.length === 0) {
        return [{ text, hit: false }];
    }

    const pattern = new RegExp(
        `(${[...words]
            .sort((a, b) => b.length - a.length)
            .map(escapeRegExp)
            .join("|")})`,
        "gi"
    );
    const parts: TextPart[] = [];
    let at = 0;

    for (const match of text.matchAll(pattern)) {
        const index = match.index ?? 0;

        if (index > at) {
            parts.push({ text: text.slice(at, index), hit: false });
        }

        parts.push({ text: match[0], hit: true });
        at = index + match[0].length;
    }

    if (at < text.length) {
        parts.push({ text: text.slice(at), hit: false });
    }

    return parts;
}

/** Markdown as one line of plain words: no fences, heading marks, emphasis or link targets. */
export function plainText(markdown: string): string {
    return markdown
        .replace(/```[\s\S]*?```/g, (block) => block.replace(/```\w*/g, " "))
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^\s{0,3}(#{1,6}|[-*+]|>|\d+\.)\s+/gm, "")
        .replace(/[*_`~]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * About twice the radius of text around the first matched word, cut at word ends, with an ellipsis where it was cut.
 * No matched word: the start of the text, so a ref or title match still shows what the item is about.
 */
export function snippetOf(body: string, words: readonly string[], radius = 90): { text: string; hit: boolean } {
    const plain = plainText(body);
    const lower = plain.toLowerCase();
    const at = words.map((word) => lower.indexOf(word)).filter((index) => index >= 0);

    if (at.length === 0) {
        const cut = plain.length > radius * 2 ? `${plain.slice(0, radius * 2).replace(/\s+\S*$/, "")}…` : plain;
        return { text: cut, hit: false };
    }

    const first = Math.min(...at);
    let from = Math.max(0, first - radius);
    let to = Math.min(plain.length, first + radius);

    if (from > 0) {
        const space = plain.indexOf(" ", from);
        from = space >= 0 && space < first ? space + 1 : from;
    }

    if (to < plain.length) {
        const space = plain.lastIndexOf(" ", to);
        to = space > first ? space : to;
    }

    return { text: `${from > 0 ? "…" : ""}${plain.slice(from, to)}${to < plain.length ? "…" : ""}`, hit: true };
}

/** The reference kinds that tie attempts and copies together, in the order a chain reads. */
export const CHAIN_KINDS = ["recheck-of", "follow-up-of", "duplicate-of", "blocks", "related"] as const;
export type ChainKind = (typeof CHAIN_KINDS)[number];

export interface ChainLink {
    kind: ChainKind;
    /** out: this item points at the other; in: the other points here. */
    direction: "out" | "in";
    ref: string;
}

interface RefLike {
    from: string;
    kind: string;
    to: string;
}

export function isChainKind(kind: string): kind is ChainKind {
    return CHAIN_KINDS.some((chain) => chain === kind);
}

export function chainLinks(refs: { out: readonly RefLike[]; in: readonly RefLike[] }): ChainLink[] {
    const links: ChainLink[] = [];

    for (const ref of refs.out) {
        if (isChainKind(ref.kind)) {
            links.push({ kind: ref.kind, direction: "out", ref: ref.to });
        }
    }

    for (const ref of refs.in) {
        if (isChainKind(ref.kind)) {
            links.push({ kind: ref.kind, direction: "in", ref: ref.from });
        }
    }

    return links.sort((a, b) => CHAIN_KINDS.indexOf(a.kind) - CHAIN_KINDS.indexOf(b.kind));
}

const CHAIN_WORDS: Record<ChainKind, { out: string; in: string }> = {
    "recheck-of": { out: "recheck of", in: "rechecked by" },
    "follow-up-of": { out: "follow-up of", in: "followed up by" },
    "duplicate-of": { out: "duplicate of", in: "duplicated by" },
    blocks: { out: "blocks", in: "blocked by" },
    related: { out: "related to", in: "related to" },
};

export function chainWords(link: ChainLink): string {
    return CHAIN_WORDS[link.kind][link.direction];
}

export interface ProjectResults {
    project: string;
    nodes: OutlineNode[];
}

/** The matched items of an outline read across projects, by project in the read's order. */
export function resultsByProject(nodes: readonly OutlineNode[]): ProjectResults[] {
    const groups = new Map<string, OutlineNode[]>();

    for (const node of nodes) {
        if (node.type === "project" || !node.match) {
            continue;
        }

        const group = groups.get(node.project);

        if (group === undefined) {
            groups.set(node.project, [node]);
        } else {
            group.push(node);
        }
    }

    return [...groups].map(([project, list]) => ({ project, nodes: list }));
}
