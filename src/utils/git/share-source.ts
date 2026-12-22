import { existsSync, unlinkSync } from "node:fs";
import { copyFile, lstat, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { CLONE_ONLY } from "@genesiscz/utils/fs/clone";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { createGit } from "./core";
import { checkoutKindSync } from "./worktree";

export interface ShareTrackedResult {
    /** Files that are now a clone of the other checkout's file. */
    shared: number;
    /** Size of those files: what the worktree does not hold a second time. */
    bytes: number;
    /** Files that stay as git wrote them: missing in the other checkout, or with other content there. */
    kept: number;
}

/** File calls in flight. 14,458 files took 14.9 s with 1, 4.8 s with 8 and 2.4 s with 24 (load 100, 2026-12-22). */
const JOBS = 24;

/** A list of the tracked files reads the index. */
const LISTS = { ms: 120_000, reason: "it lists every tracked file of the worktree" };

/**
 * Replaces the tracked files of a new worktree with clones of the same files in another checkout, so both share their
 * blocks on disk. Git writes every file of a worktree in full: 180 MB per GenesisTools worktree, and 95% of that was
 * the same files again across 30 worktrees (measured 2026-12-22). A clone is copy-on-write, so a later edit on either
 * side stays there.
 *
 * The other checkout is not trusted, because its file may hold uncommitted work. So each clone is compared byte for
 * byte with the file git wrote, and takes its place only when they match. Git's index is not asked: with
 * `core.ignoreStat` a new worktree's files are marked assume-unchanged, and git then reads none of them.
 *
 * 🛑 Only for a worktree nobody works in yet: an edit made between the compare and the rename would be lost.
 * Throws on a volume that cannot clone. After any failure every file has the content git wrote.
 */
export async function shareTrackedFiles({ from, to }: { from: string; to: string }): Promise<ShareTrackedResult> {
    const checkout = checkoutKindSync(to);

    if (checkout.kind !== "linked-worktree") {
        throw new Error(`${to} is not a linked worktree`);
    }

    const { gitDir } = checkout;
    const { executor } = createGit({ cwd: to });
    const paths = nulSeparated(
        (await executor.execOrThrow(["ls-files", "-z"], "git ls-files failed", { timeout: LISTS })).stdout
    );
    const sizes = new Map<string, number>();

    try {
        await mapPool({
            items: paths,
            jobs: JOBS,
            task: async (path, index) => {
                // In the worktree's own git folder, so a killed run leaves no untracked file in the checkout.
                const temp = join(gitDir, `share-source-${process.pid}-${index}.tmp`);
                const size = await replaceWithClone({ source: join(from, path), target: join(to, path), temp });

                if (size !== null) {
                    sizes.set(path, size);
                }
            },
        });
    } finally {
        if (sizes.size > 0) {
            // Only saves the next `git status` from reading the renamed files, so its exit code does not matter.
            await executor.exec(["update-index", "-q", "--refresh"], {
                timeout: { ms: 600_000, reason: "it reads every replaced file of the worktree once" },
            });
        }
    }

    const bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    return { shared: sizes.size, bytes, kept: paths.length - sizes.size };
}

function nulSeparated(text: string): string[] {
    return text.split("\0").filter(Boolean);
}

/** The size of the file it replaced, or null when the other checkout has no such file with the same content. */
async function replaceWithClone({ source, target, temp }: { source: string; target: string; temp: string }) {
    const [own, other] = await Promise.all([lstatOrNull(target), lstatOrNull(source)]);

    if (!own?.isFile() || !other?.isFile() || own.size === 0 || own.size !== other.size || own.mode !== other.mode) {
        return null;
    }

    try {
        await copyFile(source, temp, CLONE_ONLY);
        const [clone, written] = await Promise.all([readFile(temp), readFile(target)]);

        if (!clone.equals(written)) {
            unlinkSync(temp);
            return null;
        }

        await rename(temp, target);
        return own.size;
    } catch (err) {
        if (existsSync(temp)) {
            unlinkSync(temp);
        }

        if (isMissingFileError(err)) {
            return null;
        }

        throw err;
    }
}

async function lstatOrNull(path: string) {
    try {
        return await lstat(path);
    } catch (err) {
        if (isMissingFileError(err)) {
            return null;
        }

        throw err;
    }
}
