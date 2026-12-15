/**
 * Mentions in a comment: `#` names an item (the comment holds its ref, `w_…`), `@` names a person (the owner, the
 * item's "for", a worker or someone who wrote on it). Both are plain words in the stored text, so the CLI and an agent
 * read them as they are; the dashboard draws them as links.
 */

import { ITEM_REF, mentionName, OWNER_NAMES, outsideCode, PERSON } from "@genesiscz/utils/work/mentions";

/** The parsing lives with the store, which keeps the people a comment names as data. */
export {
    itemRefsOf,
    mentionName,
    mentionsIn,
    mentionsOf,
    mentionsOwner,
    OWNER_NAMES,
    WORKER_NAME,
} from "@genesiscz/utils/work/mentions";

export type MentionTrigger = "#" | "@";

export interface MentionQuery {
    trigger: MentionTrigger;
    /** The words typed after the trigger. */
    query: string;
    /** Characters to replace, the trigger included. */
    length: number;
}

const QUERY_AT_END = /(?:^|[\s([{])([#@])([\p{L}\p{N}_.:-]{0,40})$/u;

/** The mention the caret stands in: the text before the caret ends with "#word" or "@word". */
export function mentionAt(before: string): MentionQuery | null {
    const found = QUERY_AT_END.exec(before);

    if (found === null) {
        return null;
    }

    const trigger = found[1] === "#" ? "#" : "@";
    return { trigger, query: found[2], length: found[1].length + found[2].length };
}

/** A mention of a session, as the @ list writes it: the harness word and the session's short id ("claude-code-3f4e9da4"). */
const SESSION_MENTION = /^\S+?-([0-9a-f]{8})$/i;

/**
 * The address a person mention links to (W-10): the owner's own work; a session's card on the Workers page, filtered to
 * its short id; anyone else's items on every project, by the list's about filter (w_o3zg6wel): given to them, for them,
 * waiting for them, or named in a text or a comment. The page shows the filter as a chip "About dana".
 */
export function personHref(name: string): string {
    if (OWNER_NAMES.includes(name.toLowerCase())) {
        return "/me";
    }

    const session = SESSION_MENTION.exec(name);
    return session !== null ? `/workers?q=${encodeURIComponent(session[1])}` : `/all?about=${encodeURIComponent(name)}`;
}

/** True for an address that personHref gives: the link stays in this tab and reads as a mention. */
export function isPersonHref(href: string): boolean {
    return href === "/me" || href.startsWith("/workers?q=") || href.startsWith("/all?about=");
}

/** The text with every item ref and person mention as a markdown link, code left as it is. */
export function linkMentions(markdown: string): string {
    return outsideCode(markdown, (text) =>
        text
            .replace(ITEM_REF, (_whole, lead: string, ref: string) => `${lead}[${ref}](/item/${ref})`)
            .replace(PERSON, (_whole, lead: string, name: string) => `${lead}[@${name}](${personHref(name)})`)
    );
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
