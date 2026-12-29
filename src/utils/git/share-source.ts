import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { copyFile, type FileHandle, lstat, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { CLONE_ONLY } from "@genesiscz/utils/fs/clone";
import { restoreFileTimes } from "@genesiscz/utils/fs/file-times";
import { getCloneId, getPrivateSize } from "@genesiscz/utils/macos/apfs";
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

/** What one side of a compare holds: whole files of 128 MiB in 24 jobs held 6 GiB. */
const COMPARE_CHUNK_BYTES = 64 * 1024;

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
 * A replaced file keeps the modification time it had, because build tools compare it; only its inode is new. A file that
 * changes while it is compared is left alone, so an idle worktree with finished work can be shared too.
 *
 * 🛑 Not for a worktree somebody works in: a program that has a file open for writing keeps writing into the old one,
 * and a watcher (a dev server) sees every file replaced. Throws on a volume that cannot clone. After any failure every file has the content git wrote.
 */
export async function shareTrackedFiles({
    from,
    to,
    onCompared,
}: {
    from: string;
    to: string;
    /** For a test: runs when a file was found equal, before the clone takes its place. */
    onCompared?: (path: string) => void;
}): Promise<ShareTrackedResult> {
    const checkout = checkoutKindSync(to);

    if (checkout.kind !== "linked-worktree") {
        throw new Error(`${to} is not a linked worktree`);
    }

    const { executor } = createGit({ cwd: to });
    const paths = nulSeparated(
        (await executor.execOrThrow(["ls-files", "-z"], "git ls-files failed", { timeout: LISTS })).stdout
    );

    try {
        return await sharePaths({ from, to, paths, tempDir: checkout.gitDir, onCompared });
    } finally {
        // Only saves the next `git status` from reading the renamed files, so its exit code does not matter.
        await executor.exec(["update-index", "-q", "--refresh"], {
            timeout: { ms: 600_000, reason: "it reads every replaced file of the worktree once" },
        });
    }
}

/** Folders a package manager fills. Composer copies every file; Bun clones from its cache, npm and pnpm often do not. */
const DEPENDENCY_FOLDERS = new Set(["node_modules", "vendor"]);
/** `apps/web/packages/x/node_modules`: deeper ones belong to a package inside a dependency folder. */
const DEPENDENCY_DEPTH = 4;

/**
 * The same for the installed packages of a worktree, with the same rules. It looks only at files whose blocks are
 * nobody else's (macOS), because a clone from a package cache has nothing left to give back.
 */
export async function shareDependencyFiles({ from, to }: { from: string; to: string }): Promise<ShareTrackedResult> {
    const checkout = checkoutKindSync(to);

    if (checkout.kind !== "linked-worktree") {
        throw new Error(`${to} is not a linked worktree`);
    }

    const paths: string[] = [];
    const collect = (folder: string, inside: boolean, depth: number): void => {
        for (const entry of readdirSync(join(to, folder), { withFileTypes: true })) {
            const path = folder ? join(folder, entry.name) : entry.name;

            if (entry.isDirectory() && entry.name !== ".git") {
                const dependency = inside || DEPENDENCY_FOLDERS.has(entry.name);

                if (dependency || depth < DEPENDENCY_DEPTH) {
                    collect(path, dependency, depth + 1);
                }
            } else if (inside && entry.isFile() && getPrivateSize(join(to, path)) !== 0) {
                paths.push(path);
            }
        }
    };
    collect("", false, 1);
    return sharePaths({ from, to, paths, tempDir: checkout.gitDir });
}

async function sharePaths({
    from,
    to,
    paths,
    tempDir,
    onCompared,
}: {
    from: string;
    to: string;
    paths: string[];
    /** The worktree's own git folder, so a killed run leaves no untracked file in the checkout. */
    tempDir: string;
    onCompared?: (path: string) => void;
}): Promise<ShareTrackedResult> {
    const sizes = new Map<string, number>();
    await mapPool({
        items: paths,
        jobs: JOBS,
        task: async (path, index) => {
            const size = await replaceWithClone({
                source: join(from, path),
                target: join(to, path),
                temp: join(tempDir, `share-source-${process.pid}-${index}.tmp`),
                onCompared: () => onCompared?.(path),
            });

            if (size !== null) {
                sizes.set(path, size);
            }
        },
    });
    const bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    return { shared: sizes.size, bytes, kept: paths.length - sizes.size };
}

function nulSeparated(text: string): string[] {
    return text.split("\0").filter(Boolean);
}

/** The size of the file it replaced, or null when the other checkout has no such file with the same content. */
async function replaceWithClone({
    source,
    target,
    temp,
    onCompared,
}: {
    source: string;
    target: string;
    temp: string;
    onCompared: () => void;
}): Promise<number | null> {
    const [own, other] = await Promise.all([lstatOrNull(target), lstatOrNull(source)]);

    if (
        !own?.isFile() ||
        !other?.isFile() ||
        own.size === 0n ||
        own.size !== other.size ||
        own.mode !== other.mode ||
        // Another name of the same file would keep the old content alive and stop following this one.
        own.nlink > 1n
    ) {
        return null;
    }

    const cloneId = getCloneId(target);

    if (cloneId !== null && cloneId === getCloneId(source)) {
        return Number(own.size);
    }

    try {
        await copyFile(source, temp, CLONE_ONLY);
        if (!(await sameBytes(temp, target))) {
            unlinkSync(temp);
            return null;
        }

        onCompared();
        restoreFileTimes(target, temp);
        const now = await lstatOrNull(target);

        if (now?.ino !== own.ino || now.ctimeNs !== own.ctimeNs || now.size !== own.size) {
            unlinkSync(temp);
            return null;
        }

        await rename(temp, target);
        return Number(own.size);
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

/** Whether two files hold the same bytes, compared in fixed-size chunks. */
export async function sameBytes(left: string, right: string, chunkBytes = COMPARE_CHUNK_BYTES): Promise<boolean> {
    await using a = await open(left);
    await using b = await open(right);
    const first = Buffer.alloc(chunkBytes);
    const second = Buffer.alloc(chunkBytes);

    for (;;) {
        const [read, other] = await Promise.all([fill(a, first), fill(b, second)]);

        if (read !== other || !first.subarray(0, read).equals(second.subarray(0, other))) {
            return false;
        }

        if (read === 0) {
            return true;
        }
    }
}

/** Reads until the buffer is full or the file ends, and returns how much it read. */
async function fill(file: FileHandle, buffer: Buffer): Promise<number> {
    let filled = 0;

    while (filled < buffer.length) {
        const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, null);

        if (bytesRead === 0) {
            break;
        }

        filled += bytesRead;
    }

    return filled;
}

async function lstatOrNull(path: string) {
    try {
        return await lstat(path, { bigint: true });
    } catch (err) {
        if (isMissingFileError(err)) {
            return null;
        }

        throw err;
    }
}
