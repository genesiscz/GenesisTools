/**
 * The pages of the bare references an item's proofs and comments name (`linkify.ts`). A merge or pull request links to
 * the forge of the repository written in front of it, else of the item's own repository, and only by that forge's own
 * mark ("!12" on GitLab, "#12" on GitHub). A commit links when a repository of the item holds it (git answers), or when
 * it is one of the item's commit pointers. A file with a line links when the item's checkout tracks exactly one such
 * file: its target is the whole path with the line, which the reader opens in the app of its choice. Everything else
 * stays text: a wrong link is an invented fact.
 */
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { FORGE_FACTS, prWebUrl } from "@genesiscz/utils/git/origins/facts";
import { spawnRunner } from "@genesiscz/utils/git/origins/runner";
import type { CommandRunner } from "@genesiscz/utils/git/origins/types";
import { logger } from "@genesiscz/utils/logger";
import { type TextRef, textRefsOf } from "./linkify";
import type { Change } from "./model/change";
import { foldComments, foldProofs, type ShowResult } from "./read";
import { type NamedRepository, repositoriesOf } from "./repository";

const GIT_TIMEOUT_MS = 5_000;
/** A read resolves at most this many references, so a long thread costs a bounded number of git calls. */
const MAX_REFS = 40;
const MAX_FILES = 10;
/** A commit git did not know may arrive with the next fetch: ask again after this long. */
const MISS_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 2_000;

/** What git answered, per checkout and asked name: the full SHA or the tracked path, or null with when it was asked. */
const answers = new Map<string, { value: string | null; at: number }>();

export interface TextLinkOptions {
    /** The markdown texts to read: the proofs, the reasons of the closes and the comments. */
    texts: readonly string[];
    /** The item's repositories, its own first (`repositoriesOf`). */
    repositories: readonly NamedRepository[];
    /** The full SHAs of the item's commit pointers. */
    commits?: readonly string[];
    runner?: CommandRunner;
    /** The target of a file at a line, or undefined when it has none. Default: the whole path and "#L<line>". */
    fileLink?: (path: string, line: number) => string | undefined;
    now?: number;
}

/**
 * A file at a line as a target of its own: the whole path and "#L<line>". The reader opens it with the opener of its
 * own choice (`tools work openers`; the dashboard's BackendLink), so the store names the file and no app.
 */
export function pathFileLink(path: string, line: number): string {
    // A drive path ("C:\\a") would read as a link of the scheme "c:", which markdown drops: it goes as the path part of
    // a file URL ("/C:/a"), which `pathTarget` reads back to the drive path.
    const written = /^[a-z]:[/\\]/i.test(path) ? `/${path.replaceAll("\\", "/")}` : path;
    return `${written}#L${line}`;
}

async function cached(key: string, now: number, ask: () => Promise<string | null>): Promise<string | null> {
    const hit = answers.get(key);

    if (hit !== undefined && (hit.value !== null || now - hit.at < MISS_TTL_MS)) {
        return hit.value;
    }

    const value = await ask();

    if (answers.size >= CACHE_LIMIT) {
        answers.clear();
    }

    answers.set(key, { value, at: now });
    return value;
}

/** The page of "!12" or "#12" on a repository's forge, when the mark is that forge's own mark for a PR or an MR. */
function forgeHref(repo: NamedRepository | undefined, ref: TextRef): string | undefined {
    if (
        repo === undefined ||
        repo.kind === null ||
        repo.web === undefined ||
        ref.mark !== FORGE_FACTS[repo.kind].mark
    ) {
        return undefined;
    }

    return ref.number === undefined ? undefined : prWebUrl(repo.kind, repo.web, ref.number);
}

/** "#12" also names an issue on GitLab, so it links only to the item's own repository; "!12" is a merge request wherever it is written. */
const OWN_ONLY_MARKS: ReadonlySet<string> = new Set(["#"]);

/**
 * The repository a bare "!12" or "#12" names: the item's own, else (for a mark its forge does not write, X-04) the first
 * of the item's repositories whose forge writes it. An item whose newest change came from a GitHub checkout still
 * links "!17" to its GitLab project, and never to a GitHub page.
 */
function markRepository(repositories: readonly NamedRepository[], ref: TextRef): NamedRepository | undefined {
    const own = repositories[0];

    if (
        own === undefined ||
        (own.kind !== null && FORGE_FACTS[own.kind].mark === ref.mark) ||
        OWN_ONLY_MARKS.has(ref.mark ?? "")
    ) {
        return own;
    }

    return repositories.find(
        (repo) => repo.kind !== null && repo.web !== undefined && FORGE_FACTS[repo.kind].mark === ref.mark
    );
}

/** The links of the references in `texts` that resolve, by `linkify.ts` key. */
export async function resolveTextLinks(options: TextLinkOptions): Promise<Record<string, string>> {
    const refs = options.texts.flatMap((text) => textRefsOf(text)).slice(0, MAX_REFS);
    const links: Record<string, string> = {};

    if (refs.length === 0) {
        return links;
    }

    const runner = options.runner ?? spawnRunner;
    const fileLink = options.fileLink ?? pathFileLink;
    const now = options.now ?? Date.now();
    const own = options.repositories[0];
    const byName = new Map<string, NamedRepository>();

    for (const repo of options.repositories) {
        for (const name of [repo.name, repo.path]) {
            if (!byName.has(name)) {
                byName.set(name, repo);
            }
        }
    }

    const git = async (root: string, args: string[]): Promise<string | null> => {
        const res = await runner(["git", "-C", root, ...args], { cwd: root, timeoutMs: GIT_TIMEOUT_MS });
        return res.code === 0 ? res.stdout.trim() : null;
    };
    const commitOf = async (sha: string): Promise<string | undefined> => {
        for (const repo of options.repositories) {
            if (repo.commitBase === undefined) {
                continue;
            }

            const full = await cached(`commit\0${repo.root}\0${sha}`, now, () =>
                git(repo.root, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`])
            );

            if (full !== null && full.length > 0) {
                return `${repo.commitBase}/${full}`;
            }
        }

        // A commit pointer of the item: the commit list of its proof links it the same way (`commitHref`).
        const pointed = (options.commits ?? []).find((full) => full.toLowerCase().startsWith(sha));
        return pointed !== undefined && own?.commitBase !== undefined ? `${own.commitBase}/${pointed}` : undefined;
    };
    const fileOf = async (path: string, line: number): Promise<string | undefined> => {
        if (own === undefined) {
            return undefined;
        }

        const tracked = await cached(`file\0${own.root}\0${path}`, now, async () => {
            const listed = await git(own.root, ["ls-files", "-z", "--", `:(glob)**/${path}`]);
            const found = (listed ?? "").split("\0").filter((entry) => entry.length > 0);
            return found.length === 1 ? found[0] : null;
        });
        return tracked === null ? undefined : fileLink(join(own.root, tracked), line);
    };
    const asks: Promise<void>[] = [];
    let files = 0;

    for (const ref of refs) {
        if (ref.key in links) {
            continue;
        }

        if (ref.kind === "forge") {
            const href = forgeHref(
                ref.repo === undefined ? markRepository(options.repositories, ref) : byName.get(ref.repo),
                ref
            );

            if (href !== undefined) {
                links[ref.key] = href;
            }

            const bare =
                ref.bareKey === undefined ? undefined : forgeHref(markRepository(options.repositories, ref), ref);

            if (ref.bareKey !== undefined && bare !== undefined) {
                links[ref.bareKey] = bare;
            }

            continue;
        }

        if (ref.kind === "commit") {
            asks.push(
                commitOf(ref.key).then((href) => {
                    if (href !== undefined) {
                        links[ref.key] = href;
                    }
                })
            );
            continue;
        }

        if (ref.path !== undefined && ref.line !== undefined && files < MAX_FILES) {
            files++;
            asks.push(
                fileOf(ref.path, ref.line).then((href) => {
                    if (href !== undefined) {
                        links[ref.key] = href;
                    }
                })
            );
        }
    }

    await Promise.all(asks);
    return links;
}

/**
 * The texts of a log that a reader sees as notes: the newest text of each comment that stands, and the newest proof,
 * the reason and the confirm note of each move. The log is folded first (a folded one folds to itself), so an edited
 * text counts as it reads now and a deleted comment not at all.
 */
export function noteTexts(log: readonly Change[]): string[] {
    return foldProofs(foldComments([...log])).flatMap((change) => {
        const payload = change.payload !== null && typeof change.payload === "object" ? change.payload : {};

        if (change.kind === "commented") {
            const text = Reflect.get(payload, "text");
            return typeof text === "string" ? [text] : [];
        }

        if (change.kind !== "moved") {
            return [];
        }

        const why = Reflect.get(payload, "why");
        const note = Reflect.get(payload, "note");
        const proof = Reflect.get(payload, "proof");
        const said = proof !== null && typeof proof === "object" ? Reflect.get(proof, "text") : undefined;
        return [why, said, note].filter((text): text is string => typeof text === "string");
    });
}

/** The links of an item's bare references, for `show`; undefined when none resolves. A failure links nothing. */
export async function textLinksOf(db: Database, shown: ShowResult): Promise<Record<string, string> | undefined> {
    const texts = noteTexts(shown.log);

    if (!texts.some((text) => textRefsOf(text).length > 0)) {
        return undefined;
    }

    try {
        const links = await resolveTextLinks({
            texts,
            repositories: repositoriesOf(db, shown.item),
            commits: shown.pointers.filter((pointer) => pointer.kind === "commit").map((pointer) => pointer.target),
        });
        return Object.keys(links).length > 0 ? links : undefined;
    } catch (err) {
        // A link is a help to the reader: the read answers without it rather than fail.
        logger.debug({ err, item: shown.item.id }, "work: the bare references of an item did not resolve");
        return undefined;
    }
}
