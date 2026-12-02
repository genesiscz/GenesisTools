#!/usr/bin/env bun
/**
 * Refuses a push that rewrites a branch while an open pull request is stacked on it and still carries the old commits.
 *
 *   <pre-push stdin> | bun scripts/git/stack-children-guard.ts <remote name>
 *
 * Observed 2026-11-19: a merge train rebuilt three stacked branches on master by hand (cherry-picks and
 * `push --force-with-lease`) and never looked for pull requests based on the last of them. The child PR kept the old
 * copies of every parent commit, and GitHub showed it as 133 commits and 368 files instead of 8 commits.
 * `tools github merge --rebase` and `tools git rebase-cascade` move children; a hand-made rebuild does not.
 *
 * A child counts as handled when the same push also moves its branch onto the new parent head (`git push origin
 * parent child`), or when its branch holds no commit of the old parent that the new parent lacks. That covers a child
 * cut from an older parent commit too: it lacks the old head but still carries the commits under it.
 * GT_ALLOW_ORPHANED_CHILD_PRS=1 skips the guard for one push. Without `gh`, or when GitHub does not answer, the guard warns and lets the push go.
 */

import { env } from "@genesiscz/utils/env";
import { isJsonObject, SafeJSON } from "@genesiscz/utils/json";
import { captureSync } from "@genesiscz/utils/process/capture";

const ZERO = "0000000000000000000000000000000000000000";
/** `gh pr list` stops at 30 PRs unless asked for more; a branch with this many open children is reported as unchecked. */
const PR_LIST_LIMIT = 1000;
/** Every command of the guard has this long: a stalled `gh` or `git fetch` ends as the warn-and-continue path, never a hung push. */
const COMMAND_TIMEOUT_MS = 20_000;

export interface RefUpdate {
    localSha: string;
    remoteRef: string;
    remoteSha: string;
}

export interface ChildPr {
    number: number;
    title: string;
    headRefName: string;
    headSha: string;
}

export interface OrphanedChild {
    parent: string;
    child: ChildPr;
}

export function parsePrePushLines(text: string): RefUpdate[] {
    return text
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter((parts) => parts.length === 4)
        .map(([, localSha, remoteRef, remoteSha]) => ({ localSha, remoteRef, remoteSha }));
}

/**
 * The open PRs out of `gh pr list --json number,title,headRefName,headRefOid`, or null when the answer is not such a
 * list. The lookup is best effort: a broken answer means the children were not checked, never a failed push.
 */
export function parsePrList(text: string): ChildPr[] | null {
    let parsed: unknown;
    try {
        parsed = SafeJSON.parse(text, { strict: true });
    } catch {
        return null;
    }

    if (!Array.isArray(parsed)) {
        return null;
    }

    const list: ChildPr[] = [];
    for (const row of parsed) {
        if (!isJsonObject(row)) {
            return null;
        }

        const { number, title, headRefName, headRefOid } = row;
        if (
            typeof number !== "number" ||
            typeof title !== "string" ||
            typeof headRefName !== "string" ||
            typeof headRefOid !== "string"
        ) {
            return null;
        }

        list.push({ number, title, headRefName, headSha: headRefOid });
    }

    return list;
}

export function branchOf(remoteRef: string): string | null {
    return remoteRef.startsWith("refs/heads/") ? remoteRef.slice("refs/heads/".length) : null;
}

/** The two history questions the guard asks. Both answer "no" (false, empty) for a commit this clone does not have. */
export interface CommitGraph {
    /** Whether commit `ancestor` is in the history of `descendant`. */
    isAncestor(ancestor: string, descendant: string): boolean;
    /** The best common ancestors of two commits, as `git merge-base --all` prints them. */
    mergeBases(a: string, b: string): string[];
}

/**
 * The children that keep old commits of a rewritten parent. The commits a child shares with the old parent head are
 * the merge bases of the two and everything under them, so a merge base that the new parent head does not contain is
 * an old parent commit the child still carries.
 */
export function findOrphanedChildren(
    updates: RefUpdate[],
    childrenOf: (branch: string) => ChildPr[],
    graph: CommitGraph
): OrphanedChild[] {
    const pushed = new Map<string, RefUpdate>();
    for (const update of updates) {
        const branch = branchOf(update.remoteRef);
        if (branch) {
            pushed.set(branch, update);
        }
    }

    const orphaned: OrphanedChild[] = [];
    for (const [parent, update] of pushed) {
        if (update.localSha === ZERO || update.remoteSha === ZERO) {
            continue;
        }

        if (graph.isAncestor(update.remoteSha, update.localSha)) {
            continue;
        }

        for (const child of childrenOf(parent)) {
            const moved = pushed.get(child.headRefName);
            const head = moved && moved.localSha !== ZERO ? moved.localSha : child.headSha;
            const carriesOld = graph
                .mergeBases(update.remoteSha, head)
                .some((base) => !graph.isAncestor(base, update.localSha));
            if (carriesOld) {
                orphaned.push({ parent, child });
            }
        }
    }

    return orphaned;
}

function run(args: string[]): { ok: boolean; out: string; err: string } {
    const [command, ...rest] = args;
    const result = captureSync(command, rest, { timeoutMs: COMMAND_TIMEOUT_MS });
    return { ok: result.status === 0, out: result.stdout, err: result.stderr.trim() };
}

/**
 * `--repo HOST/OWNER/REPO` for the remote a push goes to. Without it `gh` picks the repository itself, and in a checkout
 * with both a fork and an upstream that can be another one than the one receiving the push.
 */
export async function ghRepoArgs(remoteUrl: string): Promise<string[]> {
    const { projectRefFromRemote } = await import("@genesiscz/utils/git/origins/prs");
    const project = projectRefFromRemote(remoteUrl);

    return project?.kind === "github" ? ["--repo", `${project.host}/${project.path}`] : [];
}

function hasCommit(sha: string): boolean {
    return run(["git", "cat-file", "-e", `${sha}^{commit}`]).ok;
}

async function main(): Promise<number> {
    if (env.isFlag("GT_ALLOW_ORPHANED_CHILD_PRS")) {
        return 0;
    }

    const remote = process.argv[2] ?? "origin";
    const updates = parsePrePushLines(await Bun.stdin.text());
    const rewritten = updates.filter((u) => {
        const branch = branchOf(u.remoteRef);

        if (!branch || u.localSha === ZERO || u.remoteSha === ZERO) {
            return false;
        }

        if (!hasCommit(u.remoteSha)) {
            process.stderr.write(
                `⚠ stack guard: this clone does not have the old tip of ${branch} (${u.remoteSha.slice(0, 9)}); a rewrite of it was not checked for stacked pull requests\n`
            );
            return false;
        }

        return !run(["git", "merge-base", "--is-ancestor", u.remoteSha, u.localSha]).ok;
    });
    if (rewritten.length === 0) {
        return 0;
    }

    const pushUrl = run(["git", "remote", "get-url", "--push", remote]);
    const repoArgs = await ghRepoArgs(pushUrl.ok && pushUrl.out.trim() ? pushUrl.out.trim() : remote);
    const children = new Map<string, ChildPr[]>();
    for (const update of rewritten) {
        const parent = branchOf(update.remoteRef);
        if (!parent) {
            continue;
        }

        const listed = run([
            "gh",
            "pr",
            "list",
            ...repoArgs,
            "--state",
            "open",
            "--base",
            parent,
            "--limit",
            String(PR_LIST_LIMIT),
            "--json",
            "number,title,headRefName,headRefOid",
        ]);
        if (!listed.ok) {
            process.stderr.write(
                `⚠ stack guard: could not list the PRs based on ${parent}; children were not checked${listed.err ? ` (${listed.err})` : ""}\n`
            );
            continue;
        }

        const list = parsePrList(listed.out);
        if (!list) {
            process.stderr.write(
                `⚠ stack guard: gh did not answer with a PR list for ${parent}; children were not checked\n`
            );
            continue;
        }

        if (list.length >= PR_LIST_LIMIT) {
            process.stderr.write(
                `⚠ stack guard: ${parent} has ${PR_LIST_LIMIT} or more open PRs; only the first ${PR_LIST_LIMIT} were checked\n`
            );
        }

        for (const child of list) {
            if (!hasCommit(child.headSha)) {
                run(["git", "fetch", "--quiet", remote, child.headSha]);
            }

            if (!hasCommit(child.headSha)) {
                process.stderr.write(
                    `⚠ stack guard: could not fetch the head of #${child.number} (${child.headRefName}); it was not checked\n`
                );
            }
        }
        children.set(parent, list);
    }

    const graph: CommitGraph = {
        isAncestor: (a, b) => hasCommit(a) && hasCommit(b) && run(["git", "merge-base", "--is-ancestor", a, b]).ok,
        mergeBases: (a, b) => {
            if (!hasCommit(a) || !hasCommit(b)) {
                return [];
            }

            const bases = run(["git", "merge-base", "--all", a, b]);
            return bases.ok ? bases.out.split("\n").filter(Boolean) : [];
        },
    };
    const orphaned = findOrphanedChildren(updates, (b) => children.get(b) ?? [], graph);
    if (orphaned.length === 0) {
        return 0;
    }

    const lines = [
        "✗ This push rewrites a branch that open pull requests are stacked on, and they still carry its old commits.",
        "  GitHub would show each of them with every old parent commit as its own (2026-11-19: 133 commits instead of 8).",
        ...orphaned.map(
            ({ parent, child }) =>
                `  - #${child.number} (${child.title}) on ${parent}: its branch ${child.headRefName} still holds old parent commits`
        ),
        "  Rebuild each child on the new parent head and push it in the same command:",
        "    git push --force-with-lease origin <parent> <child>   (or: tools git rebase-cascade <parent>)",
        "  A child rebuilt and pushed before the parent also passes. GT_ALLOW_ORPHANED_CHILD_PRS=1 skips this check once.",
    ];
    process.stderr.write(`${lines.join("\n")}\n`);
    return 1;
}

if (import.meta.main) {
    process.exit(await main());
}
