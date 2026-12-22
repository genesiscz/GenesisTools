import { existsSync, unlinkSync } from "node:fs";
import { copyFile, lstat, rename } from "node:fs/promises";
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

/** A list of the tracked files reads the index, and `diff-files` can hash a file again. */
const LISTS = { ms: 120_000, reason: "it lists every tracked file of the worktree" };

/** Makes git compare a replaced file by its content: every shortcut that could call it unchanged is off. */
const COMPARE_CONTENT = ["-c", "core.fsmonitor=false", "-c", "core.trustctime=true", "-c", "core.checkStat=default"];

/**
 * Replaces the tracked files of a new worktree with clones of the same files in another checkout, so both share their
 * blocks on disk. Git writes every file of a worktree in full: 180 MB per GenesisTools worktree, and 95% of that was
 * the same files again across 30 worktrees (measured 2026-12-22). A clone is copy-on-write, so a later edit on either
 * side stays there.
 *
 * The other checkout is not trusted, because its file may hold uncommitted work. So git hashes every replaced file
 * against the worktree's index afterwards, and rewrites each one that differs.
 *
 * 🛑 Only for a worktree nobody works in yet: a file that differs from the index is written again, edits included.
 * Throws on a volume that cannot clone; the files are then as git wrote them.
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
            for (const path of await restoreDifferent(executor)) {
                sizes.delete(path);
            }
        }
    }

    const bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    return { shared: sizes.size, bytes, kept: paths.length - sizes.size };
}

function nulSeparated(text: string): string[] {
    return text.split("\0").filter(Boolean);
}

/** Has git write every file again whose content is not the index's, and returns their paths. */
async function restoreDifferent(executor: ReturnType<typeof createGit>["executor"]): Promise<string[]> {
    // The refresh reads every replaced file. It exits 1 when one differs, which the next call lists.
    await executor.exec([...COMPARE_CONTENT, "update-index", "-q", "--refresh"], {
        timeout: { ms: 600_000, reason: "it reads every tracked file of the worktree once" },
    });
    const listed = await executor.execOrThrow(
        [...COMPARE_CONTENT, "diff-files", "--name-only", "-z"],
        "git diff-files failed",
        { timeout: LISTS }
    );
    const different = nulSeparated(listed.stdout);

    if (different.length > 0) {
        // `-a` skips the files the refresh found unchanged, so the clones stay clones.
        await executor.execOrThrow(
            [...COMPARE_CONTENT, "checkout-index", "-f", "-u", "-a", "-q"],
            "git checkout-index failed",
            { timeout: { ms: 600_000, reason: "it can write every tracked file of the worktree again" } }
        );
    }

    return different;
}

/** The size of the file it replaced, or null when the other checkout has no such file. */
async function replaceWithClone({ source, target, temp }: { source: string; target: string; temp: string }) {
    const [own, other] = await Promise.all([lstatOrNull(target), lstatOrNull(source)]);

    if (!own?.isFile() || !other?.isFile() || own.size === 0 || own.size !== other.size || own.mode !== other.mode) {
        return null;
    }

    try {
        await copyFile(source, temp, CLONE_ONLY);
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
