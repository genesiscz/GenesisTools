import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The repository a path sits in (the nearest folder at or above it that holds a `.git`), or null. No git process. */
export function repoRootOf(path: string): string | null {
    let current = resolve(path);

    while (true) {
        if (existsSync(join(current, ".git"))) {
            return current;
        }

        const parent = dirname(current);

        if (parent === current) {
            return null;
        }

        current = parent;
    }
}

/**
 * The main checkout of the repository a path sits in: the repository root itself, or, for a linked worktree (its
 * `.git` is a file `gitdir: <main>/.git/worktrees/<name>`), that worktree's main checkout. Null outside a repository.
 * No git process. A `.git` file in another layout (a submodule) answers the worktree root.
 */
export function mainCheckoutOf(path: string): string | null {
    const root = repoRootOf(path);

    if (root === null) {
        return null;
    }

    let text: string;

    try {
        text = readFileSync(join(root, ".git"), "utf8");
    } catch {
        // `.git` is the repository folder itself (EISDIR): the root is a main checkout.
        return root;
    }

    const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
    const linked = gitdir ? /^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+[/\\]?$/.exec(resolve(root, gitdir)) : null;

    return linked ? linked[1] : root;
}
