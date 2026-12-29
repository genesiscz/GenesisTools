import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { createGit } from "@genesiscz/utils/git";
import { getCloneId } from "@genesiscz/utils/macos/apfs";

export interface ShareCheck {
    files: number;
    /** Files that are the same clone in the main checkout, and their size: what this worktree does not hold itself. */
    shared: number;
    sharedBytes: number;
    /** Tracked files whose content or executable bit is not what git's index has: an edit, or damage. */
    different: string[];
    missing: string[];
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
    const listed = await executor.execOrThrow(["ls-files", "-s", "-z"], "git ls-files failed", { timeout: LISTS });
    const check: ShareCheck = { files: 0, shared: 0, sharedBytes: 0, different: [], missing: [], unchecked: [] };
    const expected: Array<{ path: string; oid: string }> = [];

    for (const line of listed.stdout.split("\0")) {
        const [, mode, oid, path] = line.match(/^(100644|100755) (\S+) \d\t([\s\S]+)$/) ?? [];

        if (!mode || !oid || !path) {
            continue;
        }

        check.files++;
        const file = join(worktree, path);

        if (!existsSync(file)) {
            check.missing.push(path);
            continue;
        }

        const stat = lstatSync(file);
        const cloneId = getCloneId(file);

        if (cloneId !== null && stat.size > 0 && cloneId === getCloneId(join(main, path))) {
            check.shared++;
            check.sharedBytes += stat.size;
        }

        if (!stat.isFile() || ((stat.mode & 0o100) !== 0) !== (mode === "100755")) {
            check.different.push(path);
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
            check.different.push(path);
        }
    }

    return check;
}
