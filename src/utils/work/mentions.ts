/**
 * Mentions in a comment: `@name` names a person (the owner, the item's "for", a worker or someone who wrote on it), a
 * ref (`w_…`) names an item. Both stay plain words in the stored text, so the CLI and an agent read them as they are;
 * the store also keeps the people as `mentions` on the comment change, and the dashboard draws both as links. Code
 * spans and fenced code never mention anybody.
 */
import type { WorkerStamp } from "./model/item";

export const ITEM_REF = /(^|[^\w/[(-])(w_[a-z0-9]{8})\b(?![\]])/g;
export const PERSON = /(^|[\s(])@([\p{L}\p{N}_][\p{L}\p{N}_.-]*[\p{L}\p{N}_]|[\p{L}\p{N}_])/gu;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;
const FENCE = /^\s*(`{3,}|~{3,})/;

/** The words that name the owner in a mention. */
export const OWNER_NAMES: readonly string[] = ["owner", "me"];

/** The key of a mention's delivery starts with this; a reopen's starts with "work-reopen:". */
export const MENTION_KEY_PREFIX = "work-mention:";

/** The word that names whoever holds the item now, whatever its session is called. */
export const WORKER_NAME = "worker";

/** A person's name as a mention can hold it: one word, no spaces. */
export function mentionName(name: string): string {
    return name
        .trim()
        .replace(/[^\p{L}\p{N}_.]+/gu, "-")
        .replace(/^-+|-+$/g, "");
}

/** Runs `replace` on the parts of a markdown text that are not code. */
export function outsideCode(markdown: string, replace: (text: string) => string): string {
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

/** The text mentions the reader by one of its names (identityOf(...).names); the owner's words when none are given. */
export function mentionsOwner(markdown: string, names: readonly string[] = OWNER_NAMES): boolean {
    return mentionsOf(markdown).some((name) => names.includes(name));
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

/** The people a comment mentions: the ones its text names and the ones the caller adds, lower case, each once. */
export function mentionsIn(text: string, extra: readonly string[] = []): string[] {
    const names = new Set(mentionsOf(text));

    for (const name of extra) {
        const word = mentionName(name.replace(/^@/, "")).toLowerCase();

        if (word.length > 0) {
            names.add(word);
        }
    }

    return [...names];
}

/** Whether the mentions name this worker: its session title or id as a mention holds it, or the word "worker". */
export function namesWorker(mentions: readonly string[], worker: WorkerStamp): boolean {
    const names = new Set(
        [WORKER_NAME, worker.sessionTitle, worker.sessionId]
            .filter((name): name is string => typeof name === "string" && name.length > 0)
            .map((name) => mentionName(name).toLowerCase())
    );
    return mentions.some((name) => names.has(name));
}
