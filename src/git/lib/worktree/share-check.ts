import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { createGit } from "@genesiscz/utils/git";
import { getCloneId } from "@genesiscz/utils/macos/apfs";

export interface ShareCheck {
    files: number;
    /** Files that are the same clone in the main checkout, and their size: what this worktree does not hold itself. */
    shared: number;
    sharedBytes: number;
    /** Edited or deleted files that `git status` shows too: normal work. */
    edited: string[];
    /** Files that are not what git's index has although `git status` shows nothing: a hidden edit, or damage. */
    hidden: string[];
    /** Files of a merge that is not finished; git has no single content for them. */
    unmerged: string[];
    /** Files a sparse checkout leaves out on purpose. */
    sparse: number;
    /** Names with a line break, which git cannot take in a list. */
    unchecked: string[];
}

const LISTS = { ms: 300_000, reason: "it reads every tracked file of the worktree" };

/**
 * Reads every tracked file and compares it with git's own hash of it. `git status` is not enough here: it trusts the
 * file times in its index, and with `core.ignoreStat` it reads nothing at all.
 */
export async function checkSharedSource(worktree: string, main: string): Promise<ShareCheck> {
    const { executor } = createGit({ cwd: worktree });
    const [listed, changed, fileMode] = await Promise.all([
        executor.execOrThrow(["ls-files", "-t", "-s", "-z"], "git ls-files failed", { timeout: LISTS }),
        executor.execOrThrow(["--no-optional-locks", "diff-files", "--name-only", "-z"], "git diff-files failed", {
            timeout: LISTS,
        }),
        executor.exec(["config", "--type=bool", "core.fileMode"], {
            timeout: { ms: 10_000, reason: "it reads one value of the git config" },
        }),
    ]);
    const visible = new Set(changed.stdout.split("\0"));
    const modeCounts = fileMode.stdout.trim() !== "false";
    const check: ShareCheck = {
        files: 0,
        shared: 0,
        sharedBytes: 0,
        edited: [],
        hidden: [],
        unmerged: [],
        sparse: 0,
        unchecked: [],
    };
    const expected: Array<{ path: string; oid: string }> = [];
    const unmerged = new Set<string>();
    const differs = (path: string) => (visible.has(path) ? check.edited : check.hidden).push(path);

    for (const line of listed.stdout.split("\0")) {
        const [, tag, mode, oid, stage, path] = line.match(/^(\S) (100644|100755) (\S+) (\d)\t([\s\S]+)$/) ?? [];

        if (!mode || !oid || !path) {
            continue;
        }

        if (stage !== "0") {
            unmerged.add(path);
            continue;
        }

        check.files++;
        const file = join(worktree, path);

        if (!existsSync(file)) {
            // `S`: git knows that the file is not there.
            if (tag === "S") {
                check.sparse++;
            } else {
                differs(path);
            }

            continue;
        }

        const stat = lstatSync(file);
        const cloneId = getCloneId(file);

        if (cloneId !== null && stat.size > 0 && cloneId === getCloneId(join(main, path))) {
            check.shared++;
            check.sharedBytes += stat.size;
        }

        if (!stat.isFile() || (modeCounts && ((stat.mode & 0o100) !== 0) !== (mode === "100755"))) {
            differs(path);
        } else if (path.includes("\n")) {
            check.unchecked.push(path);
        } else {
            expected.push({ path, oid });
        }
    }

    const hash = Bun.spawn(["git", "hash-object", "--stdin-paths"], {
        cwd: worktree,
        stdin: new Blob([expected.map(({ path }) => `${path}\n`).join("")]),
        stdout: "pipe",
        stderr: "pipe",
    });
    const [oids, stderr, exitCode] = await Promise.all([
        new Response(hash.stdout).text(),
        new Response(hash.stderr).text(),
        hash.exited,
    ]);

    if (exitCode !== 0) {
        throw new Error(`git hash-object failed in ${worktree}: ${stderr.trim()}`);
    }

    const actual = oids.trimEnd().split("\n");

    for (const [index, { path, oid }] of expected.entries()) {
        if (actual[index] !== oid) {
            differs(path);
        }
    }

    check.unmerged = [...unmerged];

    return check;
}
