import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";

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

/** A checkout's git folders: its own, and the one every worktree of its repository shares. */
export interface GitDirs {
    /** The checkout: the nearest folder at or above the path that holds a `.git`. */
    root: string;
    /** The checkout's own git folder. */
    gitDir: string;
    /** The git folder every worktree of the repository shares; a main checkout's own. */
    commonDir: string;
    /** A linked worktree (`git worktree add`), not the repository's main checkout. */
    linked: boolean;
}

/**
 * The git folders of the checkout a path sits in, from the files git keeps; null outside a repository. No git process.
 * A main checkout's `.git` is its git folder, or a file `gitdir: <folder>` when the folder is kept apart
 * (`--separate-git-dir`). A linked worktree's `.git` is a file `gitdir: <shared>/worktrees/<name>`, and that folder's
 * `commondir` names the shared one. A `.git` file of another layout (a submodule) answers a main checkout.
 */
export function gitDirsOf(path: string): GitDirs | null {
    const root = repoRootOf(path);

    if (root === null) {
        return null;
    }

    const marker = join(root, ".git");
    const main = { root, gitDir: marker, commonDir: marker, linked: false };
    let text: string;

    try {
        text = readFileSync(marker, "utf8");
    } catch (err) {
        // `.git` is the repository folder itself (EISDIR): the root is a main checkout. Any other failure is reported.
        if (!(err instanceof Error && "code" in err && err.code === "EISDIR")) {
            logger.debug(
                { err, marker },
                "repo-root: the .git marker is not readable; the root counts as a main checkout"
            );
        }

        return main;
    }

    const named = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();

    if (!named) {
        return main;
    }

    const gitDir = resolve(root, named);
    let common: string | undefined;

    try {
        common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    } catch (err) {
        // A main checkout's separate git folder has no `commondir`; any other failure is reported.
        if (!isMissingFileError(err)) {
            logger.debug({ err, gitDir }, "repo-root: a worktree's commondir is not readable");
        }
    }

    if (common) {
        return { root, gitDir, commonDir: resolve(gitDir, common), linked: true };
    }

    // Without `commondir`, the folder's own shape still says `<main>/.git/worktrees/<name>`.
    const shaped = /^(.*[/\\]\.git)[/\\]worktrees[/\\][^/\\]+[/\\]?$/.exec(gitDir)?.[1];

    return shaped === undefined
        ? { root, gitDir, commonDir: gitDir, linked: false }
        : { root, gitDir, commonDir: shaped, linked: true };
}

/**
 * The main checkout of the repository a path sits in: the repository root itself, or, for a linked worktree, the
 * checkout its shared git folder belongs to (`<main>/.git`). Null outside a repository. A shared folder kept apart
 * (`--separate-git-dir`) does not name its checkout, so such a worktree answers itself: compare `gitDirsOf` there.
 */
export function mainCheckoutOf(path: string): string | null {
    const dirs = gitDirsOf(path);

    if (dirs === null) {
        return null;
    }

    if (!dirs.linked) {
        return dirs.root;
    }

    return basename(dirs.commonDir) === ".git" ? dirname(dirs.commonDir) : dirs.root;
}
