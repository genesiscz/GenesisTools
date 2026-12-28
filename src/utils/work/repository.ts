/**
 * The git repository an item's work happened in, read from the actors of its changes (each change keeps the caller's
 * repo root), and the forge pages of that repository, so a reader can link a commit to its page.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { checkoutsAt, projectRefFromUrl } from "@genesiscz/utils/git/local-checkouts";
import { classifyOriginUrl } from "@genesiscz/utils/git/origins/detector";
import { FORGE_FACTS } from "@genesiscz/utils/git/origins/facts";
import type { OriginKind } from "@genesiscz/utils/git/origins/types";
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

/** A repository the texts of an item may name: its forge, and its project's name there ("shop-web" of "group/shop-web"). */
export interface NamedRepository extends ItemRepository {
    /** The last part of its project path on the forge, lower case. */
    name: string;
    /** Its whole project path on the forge, lower case. */
    path: string;
    kind: OriginKind | null;
}

/** The checkouts an item's changes came from: its own newest first, then the newest ones of its project; at most 5. */
function rootsOf(db: Database, item: { id: string; project: string }): string[] {
    return db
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
        .all(item.id, item.project)
        .map((row) => row.root);
}

/**
 * The main checkout of each project on this Mac, by project: the newest repo root of its changes that is a folder of the
 * project's own name (a project is named after its main checkout; a worktree has another name).
 */
export function projectCheckouts(db: Database): Record<string, string> {
    const rows = db
        .query<{ project: string; root: string }, []>(
            `SELECT i.project AS project, json_extract(c.actor, '$.repoRoot') AS root
               FROM changes c JOIN items i ON i.id = c.item
              WHERE json_extract(c.actor, '$.repoRoot') IS NOT NULL
              GROUP BY i.project, root ORDER BY MAX(c.seq) DESC`
        )
        .all();
    // No inherited keys: a project may be named `constructor` or `toString`.
    const checkouts: Record<string, string> = Object.create(null);

    for (const { project, root } of rows) {
        if (checkouts[project] === undefined && basename(root) === project && existsSync(root)) {
            checkouts[project] = root;
        }
    }

    return checkouts;
}

/**
 * The repository of an item: the repo root of its newest change that has one, else of the newest change in its
 * project. Undefined when no change names a checkout with a remote.
 */
export function repositoryOf(db: Database, item: { id: string; project: string }): ItemRepository | undefined {
    for (const root of rootsOf(db, item)) {
        const remote = remoteOf(root);

        if (remote !== null) {
            return { root, remote, ...forgeOf(remote) };
        }
    }

    return undefined;
}

/** Every repository of an item with a forge project, in the order of {@link repositoryOf}: its own first. */
export function repositoriesOf(db: Database, item: { id: string; project: string }): NamedRepository[] {
    return rootsOf(db, item).flatMap((root) => {
        const remote = remoteOf(root);
        const project = remote === null ? null : projectRefFromUrl(remote);

        if (remote === null || project === null) {
            return [];
        }

        const path = project.path.toLowerCase();
        const name = path.split("/").at(-1) ?? path;
        return [{ root, remote, ...forgeOf(remote), name, path, kind: classifyOriginUrl(remote).kind }];
    });
}
