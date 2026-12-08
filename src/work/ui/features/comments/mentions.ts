/**
 * Mentions in a comment: `#` names an item (the comment holds its ref, `w_…`), `@` names a person (the owner, the
 * item's "for", a worker or someone who wrote on it). Both are plain words in the stored text, so the CLI and an agent
 * read them as they are; the dashboard draws them as links.
 */

export type MentionTrigger = "#" | "@";

export interface MentionQuery {
    trigger: MentionTrigger;
    /** The words typed after the trigger. */
    query: string;
    /** Characters to replace, the trigger included. */
    length: number;
}

const QUERY_AT_END = /(?:^|[\s([{])([#@])([\p{L}\p{N}_.:-]{0,40})$/u;
const ITEM_REF = /(^|[^\w/[(-])(w_[a-z0-9]{8})\b(?![\]])/g;
const PERSON = /(^|[\s(])@([\p{L}\p{N}_][\p{L}\p{N}_.-]*[\p{L}\p{N}_]|[\p{L}\p{N}_])/gu;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;
const FENCE = /^\s*(`{3,}|~{3,})/;

/** The words that name the owner in a mention. */
export const OWNER_NAMES: readonly string[] = ["owner", "me"];

/** The mention the caret stands in: the text before the caret ends with "#word" or "@word". */
export function mentionAt(before: string): MentionQuery | null {
    const found = QUERY_AT_END.exec(before);

    if (found === null) {
        return null;
    }

    const trigger = found[1] === "#" ? "#" : "@";
    return { trigger, query: found[2], length: found[1].length + found[2].length };
}

/** A person's name as a mention can hold it: one word, no spaces. */
export function mentionName(name: string): string {
    return name
        .trim()
        .replace(/[^\p{L}\p{N}_.]+/gu, "-")
        .replace(/^-+|-+$/g, "");
}

/** Runs `replace` on the parts of a markdown text that are not code. */
function outsideCode(markdown: string, replace: (text: string) => string): string {
    let fence: string | null = null;

    return markdown
        .split("\n")
        .map((line) => {
            const opened = FENCE.exec(line);

            if (opened !== null) {
                const mark = opened[1].slice(0, 3);
                fence = fence === null ? mark : fence === mark ? null : fence;
                return line;
            }

            if (fence !== null) {
                return line;
            }

            let out = "";
            let from = 0;

            for (const code of line.matchAll(INLINE_CODE)) {
                out += replace(line.slice(from, code.index)) + code[0];
                from = code.index + code[0].length;
            }

            return out + replace(line.slice(from));
        })
        .join("\n");
}

/** The address a person mention links to: the owner's own work, or the workers page. */
export function personHref(name: string): string {
    return OWNER_NAMES.includes(name.toLowerCase()) ? "/me" : "/workers";
}

/** The text with every item ref and person mention as a markdown link, code left as it is. */
export function linkMentions(markdown: string): string {
    return outsideCode(markdown, (text) =>
        text
            .replace(ITEM_REF, (_whole, lead: string, ref: string) => `${lead}[${ref}](/item/${ref})`)
            .replace(PERSON, (_whole, lead: string, name: string) => `${lead}[@${name}](${personHref(name)})`)
    );
}

/** The people a text mentions, lower case, each once. */
export function mentionsOf(markdown: string): string[] {
    const names = new Set<string>();

    outsideCode(markdown, (text) => {
        for (const found of text.matchAll(PERSON)) {
            names.add(found[2].toLowerCase());
        }

        return text;
    });

    return [...names];
}

export function mentionsOwner(markdown: string): boolean {
    return mentionsOf(markdown).some((name) => OWNER_NAMES.includes(name));
}

/** The item refs a text names, each once, in order. */
export function itemRefsOf(markdown: string): string[] {
    const refs = new Set<string>();

    outsideCode(markdown, (text) => {
        for (const found of text.matchAll(ITEM_REF)) {
            refs.add(found[2]);
        }

        return text;
    });

    return [...refs];
}

/** The people to offer after "@": the owner first, then the given names, each once, filtered by the typed words. */
export function peopleMatching(names: readonly string[], query: string, limit = 8): string[] {
    const seen = new Set<string>();
    const needle = query.toLowerCase();
    const out: string[] = [];

    for (const raw of ["owner", ...names]) {
        const name = mentionName(raw);
        const key = name.toLowerCase();

        if (name.length === 0 || seen.has(key)) {
            continue;
        }

        seen.add(key);

        if (needle === "" || key.includes(needle)) {
            out.push(name);
        }
    }

    return out.slice(0, limit);
}

/** A reply: the start of the comment quoted, and its writer named. */
export function replyText(text: string, writer: string | undefined): string {
    const lines = text.trim().split("\n").slice(0, 3);
    const quoted = lines.map((line) => `> ${line}`.trimEnd()).join("\n");
    const name = writer !== undefined ? mentionName(writer) : "";
    return `${quoted}\n\n${name.length > 0 ? `@${name} ` : ""}`;
}
