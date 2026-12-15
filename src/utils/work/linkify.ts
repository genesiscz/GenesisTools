/**
 * Bare references in a proof or a comment: a merge or pull request ("!12", "#12", "app!12", "admin-be !12"), a commit
 * SHA of 7 to 40 characters, and a file with a line ("File.java:123", "src/a.ts:12"). The store keeps the text as it was
 * written. The server resolves each reference it can (`text-links.ts`), and a reader draws only those as links. One
 * tokenizer serves both sides, so the key the server answered is the key the reader looks up. Code and links stay as
 * they are.
 */
import { outsideCode } from "./mentions";

export type TextRefKind = "forge" | "commit" | "file";

export interface TextRef {
    kind: TextRefKind;
    /** The key of the whole reference in the server's answer. */
    key: string;
    /**
     * A forge reference whose word in front may be an ordinary word ("see #12"): the key of the mark and the number
     * alone, which the item's own repository answers. Absent when the word names a repository by its shape.
     */
    bareKey?: string;
    /** The repository written in front of a forge reference, lower case. */
    repo?: string;
    mark?: "!" | "#";
    number?: number;
    /** A file reference: the path as written, without a leading "./". */
    path?: string;
    line?: number;
}

/** Links, autolinks and web addresses: a reference inside one is part of it, never a link of its own. */
const LINKED = /!?\[[^\]\n]*\]\([^)\n]*\)|<[a-z][\w+.-]*:[^>\s]*>|\b(?:https?|ftp):\/\/[^\s<>]+|\bwww\.[^\s<>]+/gi;

const REF = new RegExp(
    [
        // A forge reference: an optional repository in front, joined or one space apart, then the mark and the number.
        String.raw`(?<![\w/.&!#-])(?:(?<repo>[A-Za-z0-9][\w.-]*(?:\/[\w.-]+)*)(?<gap> ?))?(?<mark>[!#])(?<number>\d{1,7})(?![\w-])`,
        // A file with a line, and an optional column.
        String.raw`(?<![\w/.-])(?<path>(?:\.\/)?(?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,9}):(?<line>\d{1,6})(?::\d{1,4})?(?![\w.])`,
        // A commit SHA, lower case.
        String.raw`(?<![\w/.:#!-])(?<sha>[0-9a-f]{7,40})(?![\w-])`,
    ].join("|"),
    "g"
);

/** A repository name by its shape: an ordinary word holds none of these. */
const REPO_SHAPE = /[-_./]/;

/** A SHA candidate has a digit and a letter: a plain number or a word made of a to f is not one. */
function shaLike(text: string): boolean {
    return /\d/.test(text) && /[a-f]/.test(text);
}

function refOf(groups: Partial<Record<string, string>>): TextRef | null {
    if (groups.mark !== undefined) {
        const mark = groups.mark === "!" ? "!" : "#";
        const number = Number(groups.number);
        const bare = `${mark}${number}`;

        if (groups.repo === undefined) {
            return { kind: "forge", key: bare, mark, number };
        }

        const repo = groups.repo.toLowerCase();
        const named = groups.gap === "" || REPO_SHAPE.test(repo);
        return { kind: "forge", key: `${repo}${bare}`, repo, mark, number, ...(named ? {} : { bareKey: bare }) };
    }

    if (groups.path !== undefined) {
        const path = groups.path.replace(/^\.\//, "");

        if (path.split("/").includes("..")) {
            return null;
        }

        const line = Number(groups.line);
        return { kind: "file", key: `${path}:${line}`, path, line };
    }

    if (groups.sha !== undefined && shaLike(groups.sha)) {
        return { kind: "commit", key: groups.sha };
    }

    return null;
}

/** Runs `replace` on the parts of a text outside its links and web addresses. */
function outsideLinks(text: string, replace: (plain: string) => string): string {
    let out = "";
    let from = 0;

    for (const found of text.matchAll(LINKED)) {
        out += replace(text.slice(from, found.index)) + found[0];
        from = found.index + found[0].length;
    }

    return out + replace(text.slice(from));
}

/** Runs `replace` on the plain text of a markdown text: not code, not a link. */
function eachPlain(markdown: string, replace: (plain: string) => string): string {
    return outsideCode(markdown, (text) => outsideLinks(text, replace));
}

/** The bare references a markdown text names, in order; code and links name none. */
export function textRefsOf(markdown: string): TextRef[] {
    const refs: TextRef[] = [];

    eachPlain(markdown, (plain) => {
        for (const match of plain.matchAll(REF)) {
            const ref = refOf(match.groups ?? {});

            if (ref !== null) {
                refs.push(ref);
            }
        }

        return plain;
    });

    return refs;
}

/**
 * The text with each bare reference that `links` answers drawn as a markdown link. A reference with a repository in
 * front links whole when that repository answered; else only its mark and number, and only when the word in front can
 * be an ordinary word. Everything else stays as it was written.
 */
export function linkifyRefs(markdown: string, links: Readonly<Record<string, string>>): string {
    if (Object.keys(links).length === 0) {
        return markdown;
    }

    return eachPlain(markdown, (plain) => {
        let out = "";
        let from = 0;

        for (const match of plain.matchAll(REF)) {
            out += plain.slice(from, match.index) + linkOf(match[0], refOf(match.groups ?? {}), links);
            from = match.index + match[0].length;
        }

        return out + plain.slice(from);
    });
}

/** One reference as written, drawn as a link when `links` answers it. */
function linkOf(whole: string, ref: TextRef | null, links: Readonly<Record<string, string>>): string {
    if (ref === null) {
        return whole;
    }

    const href = links[ref.key];

    if (href !== undefined) {
        return `[${whole}](<${href}>)`;
    }

    const bare = ref.bareKey === undefined ? undefined : links[ref.bareKey];

    if (bare === undefined || ref.bareKey === undefined) {
        return whole;
    }

    return `${whole.slice(0, whole.length - ref.bareKey.length)}[${ref.bareKey}](<${bare}>)`;
}
