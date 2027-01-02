import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import { isJsonObject, SafeJSON } from "@genesiscz/utils/json";
import { shellCommandLine } from "@genesiscz/utils/shell/quote";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { gitOut } from "./git";
import { hookDiag } from "./log";

/** A linked worktree of this session that needs no more work, as far as git can tell. */
export interface DoneWorktree {
    root: string;
    branch: string;
    head: string;
    /** Where its commits are: a remote branch, or the main checkout. */
    landedOn: string;
}

/** The folder where the worktree-lock hook (plugin `genesis-tools`) records the worktrees a session holds. */
function lockRecordFiles(sessionId: string): string[] {
    const legacy = toolDataDir("claude-code", "worktree-locks", `${sessionId}.json`);
    const folder = `${legacy}.d`;
    const shards = existsSync(folder)
        ? readdirSync(folder)
              .filter((name) => name.endsWith(".json"))
              .map((name) => join(folder, name))
        : [];

    return existsSync(legacy) ? [legacy, ...shards] : shards;
}

/** Every worktree root the lock hook recorded for the session, the merely named ones included. */
export function recordedWorktrees(sessionId: string): string[] {
    const roots = new Set<string>();

    for (const path of lockRecordFiles(sessionId)) {
        try {
            const record: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

            for (const lock of isJsonObject(record) && Array.isArray(record.locks) ? record.locks : []) {
                if (isJsonObject(lock) && typeof lock.root === "string") {
                    roots.add(lock.root);
                }
            }
        } catch (err) {
            hookDiag("Could not read a worktree lock record; that worktree is not named for clean-up", { err, path });
        }
    }

    return [...roots];
}

/** Git's own data on a worktree, behind one seam for the tests. */
export interface WorktreeGit {
    head(root: string): { branch: string; oid: string } | null;
    /** Uncommitted or untracked files. An answer git could not give counts as dirty. */
    clean(root: string): boolean;
    /** A remote branch that holds the commit, or null. */
    remoteWith(root: string, oid: string): string | null;
    /** Whether every commit of the worktree is in `target`, as itself or as the same change picked onto it. */
    landedIn(root: string, target: string): boolean;
}

export const worktreeGit: WorktreeGit = {
    head: (root) => {
        const [oid, branch] = gitOut(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], { quiet: true })
            .trim()
            .split("\n");
        return oid && branch ? { oid, branch } : null;
    },
    clean: (root) => {
        // A marker line proves that git answered: gitOut gives "" for a git that failed, too.
        const status = gitOut(root, ["status", "--porcelain=v2", "--branch"], { quiet: true });
        return status.startsWith("# branch.oid") && status.split("\n").every((line) => !line || line.startsWith("#"));
    },
    remoteWith: (root, oid) =>
        gitOut(root, ["for-each-ref", "--count=1", "--format=%(refname:short)", `--contains=${oid}`, "refs/remotes"], {
            quiet: true,
        }).trim() || null,
    landedIn: (root, target) => {
        // A count is proof that git answered: gitOut gives "" for a git that failed, too.
        const missing = gitOut(root, ["rev-list", "--count", `${target}..HEAD`], { quiet: true }).trim();

        if (missing === "" || missing === "0") {
            return missing === "0";
        }

        // `git cherry` marks a commit whose change was picked onto the target with "-". It leaves merges out, so a
        // branch with a merge of its own never has a line per commit and counts as not landed.
        const picks = gitOut(root, ["cherry", target, "HEAD"], { quiet: true }).split("\n").filter(Boolean);
        return picks.length === Number(missing) && picks.every((line) => line.startsWith("-"));
    },
};

/**
 * The session's own worktrees that are done and were not named at this commit yet. "Own": under a folder named with
 * the session id (its scratch), or a root this session's calls worked in (`workedIn`). The lock hook also records
 * worktrees a command only named, and those belong to someone else.
 */
export function doneWorktrees(options: {
    sessionId: string;
    recorded: readonly string[];
    workedIn: readonly string[];
    /** The commit each worktree was last named at. */
    told: Readonly<Record<string, string>>;
    git?: WorktreeGit;
    mainOf?: (root: string) => string | null;
}): DoneWorktree[] {
    const { sessionId, recorded, workedIn, told, git = worktreeGit, mainOf = mainCheckoutOf } = options;
    const own = [...new Set([...recorded, ...workedIn])].filter(
        (root) => root.split(/[/\\]/).includes(sessionId) || (recorded.includes(root) && workedIn.includes(root))
    );

    return own.flatMap((root) => {
        const main = existsSync(root) ? mainOf(root) : null;

        // A main checkout is its own main checkout, and is never named.
        if (!main || main === root) {
            return [];
        }

        const head = git.head(root);

        // The cheap test first: a worktree that was named at this commit costs one git call per turn.
        if (!head || told[root] === head.oid || !git.clean(root)) {
            return [];
        }

        const mainHead = git.head(main);
        const landedOn =
            git.remoteWith(root, head.oid) ??
            (mainHead && git.landedIn(root, mainHead.oid) ? `${mainHead.branch} of ${basename(main)}` : null);

        return landedOn ? [{ root, branch: head.branch, head: head.oid, landedOn }] : [];
    });
}

/** What the agent reads. It decides: git cannot know whether more work is planned. */
export function cleanupNote(
    worktrees: readonly DoneWorktree[],
    options: { release: string; sessionId: string }
): string {
    const lines = worktrees.map(
        ({ root, branch, landedOn }) =>
            `- ${root} (${branch}, its commits are on ${landedOn}): ${shellCommandLine(["bun", options.release, "release", root, "--session", options.sessionId])}`
    );

    return [
        `[worktree-cleanup] ${worktrees.length === 1 ? "A worktree" : "Worktrees"} of this session ${worktrees.length === 1 ? "is" : "are"} clean, and nothing in ${worktrees.length === 1 ? "it" : "them"} would be lost:`,
        ...lines,
        "Remove each one that you and your agents will not work in again, with its command. Keep one that still has work ahead: a pull request that waits for a review keeps its worktree until the review fixes are in.",
        "This note asks for no review, push or question to the user. Then end the turn with one short line: what you removed, or what you kept and why. Do not repeat your last reply.",
    ].join("\n");
}
