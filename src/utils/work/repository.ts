/**
 * The git repository an item's work happened in, read from the actors of its changes (each change keeps the caller's
 * repo root), and the forge pages of that repository, so a reader can link a commit to its page.
 */
import type { Database } from "bun:sqlite";
import { checkoutsAt } from "@genesiscz/utils/git/local-checkouts";
import { classifyOriginUrl } from "@genesiscz/utils/git/origins/detector";
import { FORGE_FACTS } from "@genesiscz/utils/git/origins/facts";
import { originWebBase } from "@genesiscz/utils/git/origins/web";

export interface ItemRepository {
    /** The checkout the newest change with a repo root came from. */
    root: string;
    /** Its origin remote as git has it. */
    remote: string;
    /** The project's page on the forge; absent for a remote with no web page (a local path). */
    web?: string;
    /** The commit pages start with this, then `/<sha>`; only on GitHub and GitLab. */
    commitBase?: string;
}

/** The forge pages of a remote URL: its project page, and the commit page prefix on a known forge. */
export function forgeOf(remote: string): Pick<ItemRepository, "web" | "commitBase"> {
    const web = originWebBase(remote);

    if (web === null) {
        return {};
    }

    const { kind } = classifyOriginUrl(remote);
    return kind === null ? { web } : { web, commitBase: `${web}/${FORGE_FACTS[kind].web.commit}` };
}

// A checkout's remote rarely changes while a server runs; a detail read must not read git config each time.
const remotes = new Map<string, string | null>();

function remoteOf(root: string): string | null {
    if (!remotes.has(root)) {
        remotes.set(root, checkoutsAt(root)[0]?.remoteUrl ?? null);
    }

    return remotes.get(root) ?? null;
}

/**
 * The repository of an item: the repo root of its newest change that has one, else of the newest change in its
 * project. Undefined when no change names a checkout with a remote.
 */
export function repositoryOf(db: Database, item: { id: string; project: string }): ItemRepository | undefined {
    const roots = db
        .query<{ root: string }, [string, string]>(
            `SELECT root FROM (
                 SELECT json_extract(actor, '$.repoRoot') AS root, 0 AS rank, seq FROM changes
                  WHERE item = ?1 AND json_extract(actor, '$.repoRoot') IS NOT NULL
                 UNION ALL
                 SELECT json_extract(c.actor, '$.repoRoot') AS root, 1 AS rank, c.seq FROM changes c
                  JOIN items i ON i.id = c.item
                  WHERE i.project = ?2 AND json_extract(c.actor, '$.repoRoot') IS NOT NULL
             ) GROUP BY root ORDER BY MIN(rank), MAX(seq) DESC LIMIT 5`
        )
        .all(item.id, item.project);

    for (const { root } of roots) {
        const remote = remoteOf(root);

        if (remote !== null) {
            return { root, remote, ...forgeOf(remote) };
        }
    }

    return undefined;
}
