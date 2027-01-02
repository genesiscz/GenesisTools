// Safe PR merge with stack-aware base retargeting (+ stack-safe rebase).
//
// GitHub only auto-retargets dependents when the parent branch is deleted via
// the web UI "Delete branch" button. CLI/API deletes close child PRs instead
// (cli/cli#1168). Native stacks also reject REST PATCH {base} ("Cannot change
// the base branch because the pull request is part of a stack."); we unstack
// via POST /stacks/{n}/unstack and retry PATCH, never close-and-reopen.
// This module never relies on the broken delete-branch path:
//   1. merge without deleting the head branch
//      - merge / squash → GitHub pulls.merge API
//      - rebase → stack-safe path (local restack + FF) unless --no-restack
//      - ff-only → update base ref to head SHA (force=false) so SHAs stay intact
//   2. find open PRs whose base is the merged head
//   3. retarget each dependent onto the merged PR's base (metadata only)
//   4. only with restackChildren: rebase and force-push each dependent with git rebase --onto
//   5. only then optionally delete the remote head branch
//
// By default a merge pushes no branch but the merged PR's own head. From 360d43c53 (2026-07-17, PR #271) to
// 2026-10-13 step 4 always ran, "so the next PR is FF-able". It rewrote branches outside the merge (another session's
// #495 under #490) and left their children on commits that no longer existed (#496 showed 635 files instead of 62).
// A child is now rebased at its own merge, from the tip its base had before the parent's force push
// (`listBaseForcePushTips`), which GitHub records on the child itself.

import {
    createGitStackRestack,
    createNoopStackRestack,
    type RestackBranchResult,
    type StackRestackOps,
} from "@app/github/lib/stack-restack";
import { getOctokitForWrite } from "@genesiscz/utils/github/octokit";
import { withRetry } from "@genesiscz/utils/github/rate-limit";
import {
    formatNativeStackRecovery,
    isNativeStackBaseError,
    NATIVE_STACK_BASE_ERROR,
    parsePullStackNumber,
    posixShellSingleQuote,
} from "./native-stack";
import {
    buildSquashMessage,
    collectPullCommits,
    commitSubjectOf,
    type PullCommitSubject,
    type SquashMessage,
} from "./squash-message";

/** GitHub API merge methods plus local-ref fast-forward. */
export type MergeMethod = "merge" | "rebase" | "squash" | "ff-only";

export interface PullRef {
    number: number;
    title: string;
    state: string;
    merged: boolean;
    draft: boolean;
    mergeable: boolean | null;
    headRef: string;
    baseRef: string;
    /** Tip SHA of the head branch (required for ff-only). */
    headSha: string;
    /** Tip SHA of the base branch at PR resolution time. */
    baseSha: string;
    /** Number of commits on the PR as GitHub counts them. */
    commitCount: number;
    htmlUrl: string;
    /** GitHub native stack number, or null when the PR is not stacked. */
    stackNumber?: number | null;
}

export interface DependentPull {
    number: number;
    title: string;
    headRef: string;
    baseRef: string;
    htmlUrl: string;
    state: string;
    /** Tip SHA of the dependent head (when available from list/get). */
    headSha?: string;
    /** GitHub native stack number, or null when the PR is not stacked. */
    stackNumber?: number | null;
}

/** Methods accepted by GitHub's pulls.merge API (not ff-only). */
export type GithubApiMergeMethod = Exclude<MergeMethod, "ff-only">;

export interface MergePullOptions {
    method: GithubApiMergeMethod;
    commitTitle?: string;
    commitMessage?: string;
    /**
     * Head SHA the PR must still be at for the merge to go through. A squash
     * body lists the commits read BEFORE the merge, so a push in between must
     * fail the merge instead of landing under a message that omits it.
     */
    expectedHeadSha?: string;
}

export interface MergePullResult {
    sha: string;
    merged: boolean;
    message: string;
}

export interface PageRange {
    baseTip: string;
    pageCommits: string[];
    baseCommits: string[];
}

export function decidePageSafety(input: {
    recordedBase: string;
    baseTip: string;
    head: string;
    observedHead: string;
    pageCommits: string[];
    baseCommits: string[];
    canWait: boolean;
}): { decision: "ok" | "wait" | "refuse"; foreignCount: number; pageCount: number } {
    const landed = new Set(input.baseCommits);
    const foreignCount = input.pageCommits.filter((sha) => landed.has(sha)).length;
    const unsafe = input.head !== input.observedHead || foreignCount > 0;
    return {
        decision: unsafe ? (input.canWait ? "wait" : "refuse") : "ok",
        foreignCount,
        pageCount: input.pageCommits.length,
    };
}

/** Injectable GitHub surface — real octokit wrapper or test mock. */
export interface MergeGitHubClient {
    getPull(owner: string, repo: string, number: number): Promise<PullRef>;
    inspectPageRange(owner: string, repo: string, pr: PullRef, headSha: string): Promise<PageRange>;
    listOpenPullsByBase(owner: string, repo: string, base: string): Promise<DependentPull[]>;
    /** Every commit on the PR, oldest first. Throws rather than return a partial list. */
    listPullCommits(
        owner: string,
        repo: string,
        pr: PullRef,
        log?: (message: string) => void
    ): Promise<PullCommitSubject[]>;
    mergePull(owner: string, repo: string, number: number, options: MergePullOptions): Promise<MergePullResult>;
    /**
     * True fast-forward: move `baseRef` to `headSha` only if base is an ancestor
     * of head (Git ref update with force=false). Does not rewrite commits.
     */
    fastForwardBase(
        owner: string,
        repo: string,
        baseRef: string,
        headSha: string,
        expectedBaseSha?: string
    ): Promise<MergePullResult>;
    updatePullBase(owner: string, repo: string, number: number, base: string): Promise<DependentPull>;
    /**
     * Native stack number for a PR, or null if it is not in a stack.
     * Used when REST PATCH base returns the stacked-PR 422.
     */
    getPullStackNumber(owner: string, repo: string, number: number): Promise<number | null>;
    /**
     * POST /repos/{owner}/{repo}/stacks/{stack_number}/unstack
     * Removes unmerged PRs from the stack so REST can change their base.
     * Does not close PRs and does not delete branches.
     */
    unstack(owner: string, repo: string, stackNumber: number): Promise<void>;
    deleteBranch(owner: string, repo: string, branch: string): Promise<void>;
    /**
     * The tips the PR's base branch had before each force push, newest first (`BaseRefForcePushedEvent`). A PR whose
     * base a merge restacked still sits on one of them, not on the base's current tip.
     */
    listBaseForcePushTips?(owner: string, repo: string, number: number): Promise<string[]>;
}

const BASE_FORCE_PUSHES_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      timelineItems(last: 100, itemTypes: [BASE_REF_FORCE_PUSHED_EVENT]) {
        nodes { ... on BaseRefForcePushedEvent { beforeCommit { oid } } }
      }
    }
  }
}`;

export interface ForcePushesResponse {
    repository: {
        pullRequest: { timelineItems: { nodes: Array<{ beforeCommit?: { oid: string } | null } | null> } } | null;
    } | null;
}

/** The tips each force push replaced, newest first, once each. */
export function forcePushBeforeTips(response: ForcePushesResponse): string[] {
    const nodes = response.repository?.pullRequest?.timelineItems.nodes ?? [];
    const shas = nodes.flatMap((node) => (node?.beforeCommit?.oid ? [node.beforeCommit.oid] : [])).reverse();
    return [...new Set(shas)];
}

export interface SafeMergeOptions {
    owner: string;
    repo: string;
    number: number;
    method: MergeMethod;
    /** After retargeting dependents, delete the merged PR's head branch. */
    deleteBranch?: boolean;
    /**
     * For --rebase: skip local restack + FF; call GitHub merge_method=rebase
     * directly (breaks cascading stacks after parent rewrite). Default false.
     */
    noRestack?: boolean;
    /**
     * For stack-safe --rebase: also rebase and force-push each direct child onto the new base right away (always on
     * before 2026-10-13). Off by default: it rewrites branches outside the merge and strands their own children.
     */
    restackChildren?: boolean;
    commitTitle?: string;
    commitMessage?: string;
    /**
     * Resolve the PR and derive the squash message, then stop before any write
     * (no merge, no retarget, no branch delete).
     */
    dryRun?: boolean;
    allowStalePage?: boolean;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    /** Progress / decision logs (caller routes to stdout). */
    log?: (message: string) => void;
    client?: MergeGitHubClient;
    /** Injectable restack (default: temp-clone git restack). */
    restack?: StackRestackOps;
}

export interface RetargetResult {
    number: number;
    title: string;
    fromBase: string;
    toBase: string;
    ok: boolean;
    state: string;
    error?: string;
    /** Native stack number observed while retargeting (for recovery commands). */
    stackNumber?: number | null;
}

export interface DependentRestackResult {
    number: number;
    title: string;
    headRef: string;
    ok: boolean;
    rebased: boolean;
    headSha?: string;
    error?: string;
}

export interface SafeMergeResult {
    owner: string;
    repo: string;
    number: number;
    title: string;
    method: MergeMethod;
    headRef: string;
    baseRef: string;
    mergeSha: string;
    /** How the merge was applied when method=rebase (stack-safe path). */
    rebaseMode?: "stack-safe-ff" | "api-rewrite";
    /** The squash commit message that was (or, on dry run, would be) sent. */
    squashMessage?: SquashMessage;
    /** True when nothing was written: the run stopped before the merge call. */
    dryRun?: boolean;
    headRestack?: RestackBranchResult;
    dependentsFound: DependentPull[];
    retargeted: RetargetResult[];
    dependentsRestacked: DependentRestackResult[];
    branchDeleted: boolean;
    branchDeleteError?: string;
    /**
     * Non-empty when the parent merge already landed but retarget/restack left
     * work. Callers must print this and may set a non-zero exit code; they must
     * not present the merge as if it never happened.
     */
    remainingWork: string[];
}

function logLine(log: ((message: string) => void) | undefined, message: string): void {
    if (log) {
        log(message);
    }
}

function retargetRow(input: {
    dep: DependentPull;
    toBase: string;
    ok: boolean;
    state: string;
    error?: string;
    stackNumber?: number | null;
}): RetargetResult {
    const row: RetargetResult = {
        number: input.dep.number,
        title: input.dep.title,
        fromBase: input.dep.baseRef,
        toBase: input.toBase,
        ok: input.ok,
        state: input.state,
    };

    if (input.error) {
        row.error = input.error;
    }

    if (input.stackNumber != null) {
        row.stackNumber = input.stackNumber;
    }

    return row;
}

/**
 * The PR's earlier base tips (`listBaseForcePushTips`), or null when the client has no such call or the query fails,
 * so a restack that needs a rebase stops instead of falling back to the merge-base and replaying its parents' commits.
 */
async function earlierBaseTips({
    client,
    owner,
    repo,
    number,
    log,
}: {
    client: MergeGitHubClient;
    owner: string;
    repo: string;
    number: number;
    log?: (message: string) => void;
}): Promise<string[] | null> {
    if (!client.listBaseForcePushTips) {
        logLine(log, `  this client cannot read the earlier base tips of #${number}; a rebase of it stops`);
        return null;
    }

    try {
        return await client.listBaseForcePushTips(owner, repo, number);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logLine(log, `  could not read the earlier base tips of #${number}: ${message}; a rebase of it stops`);
        return null;
    }
}

/**
 * Create the default Octokit-backed client.
 */

export function createOctokitMergeClient(): MergeGitHubClient {
    // Write path: prefer gh OAuth over limited env PATs (merge needs contents:write).
    const octokit = getOctokitForWrite();

    const client: MergeGitHubClient = {
        async getPull(owner, repo, number) {
            const { data } = await withRetry(
                () =>
                    octokit.rest.pulls.get({
                        owner,
                        repo,
                        pull_number: number,
                    }),
                { label: `GET /repos/${owner}/${repo}/pulls/${number}` }
            );

            return {
                number: data.number,
                title: data.title,
                state: data.state,
                merged: Boolean(data.merged),
                draft: Boolean(data.draft),
                mergeable: data.mergeable ?? null,
                headRef: data.head.ref,
                baseRef: data.base.ref,
                headSha: data.head.sha,
                baseSha: data.base.sha,
                commitCount: data.commits,
                htmlUrl: data.html_url,
                stackNumber: parsePullStackNumber(data),
            };
        },

        async inspectPageRange(owner, repo, pr, headSha) {
            const { data: ref } = await withRetry(
                () => octokit.rest.git.getRef({ owner, repo, ref: `heads/${pr.baseRef}` }),
                { label: `GET /repos/${owner}/${repo}/git/ref/heads/${pr.baseRef}` }
            );
            const baseTip = ref.object.sha;
            const { data: linear } = await withRetry(
                () =>
                    octokit.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${baseTip}...${headSha}` }),
                { label: `Compare base tip to PR head` }
            );
            if (linear.status !== "ahead" && linear.status !== "identical") {
                throw new Error(`Cannot fast-forward ${pr.baseRef}: head is ${linear.status} relative to the base tip`);
            }

            if (pr.baseSha === baseTip) {
                return { baseTip, pageCommits: [], baseCommits: [] };
            }

            const collect = async (tip: string): Promise<string[]> => {
                const commits: string[] = [];
                let page = 1;
                while (true) {
                    const { data } = await withRetry(
                        () =>
                            octokit.rest.repos.compareCommitsWithBasehead({
                                owner,
                                repo,
                                basehead: `${pr.baseSha}...${tip}`,
                                per_page: 100,
                                page,
                            }),
                        { label: `Compare recorded PR base to ${tip.slice(0, 7)} (page ${page})` }
                    );
                    commits.push(...data.commits.map((commit) => commit.sha));
                    if (commits.length >= data.total_commits) {
                        return commits;
                    }
                    if (data.commits.length === 0) {
                        throw new Error(`Incomplete GitHub commit comparison for PR #${pr.number}`);
                    }
                    page++;
                }
            };
            const [pageCommits, baseCommits] = await Promise.all([collect(headSha), collect(baseTip)]);
            return { baseTip, pageCommits, baseCommits };
        },

        async listOpenPullsByBase(owner, repo, base) {
            const results: DependentPull[] = [];
            let page = 1;
            const perPage = 100;

            while (true) {
                const { data } = await withRetry(
                    () =>
                        octokit.rest.pulls.list({
                            owner,
                            repo,
                            state: "open",
                            base,
                            per_page: perPage,
                            page,
                        }),
                    { label: `GET /repos/${owner}/${repo}/pulls?state=open&base=${base} (page ${page})` }
                );

                for (const pr of data) {
                    results.push({
                        number: pr.number,
                        title: pr.title,
                        headRef: pr.head.ref,
                        baseRef: pr.base.ref,
                        htmlUrl: pr.html_url,
                        state: pr.state,
                        headSha: pr.head.sha,
                        stackNumber: parsePullStackNumber(pr),
                    });
                }

                if (data.length < perPage) {
                    break;
                }

                page++;
            }

            return results;
        },

        async listPullCommits(owner, repo, pr, log) {
            const basehead = `${pr.baseSha}...${pr.headSha}`;

            return collectPullCommits({
                expectedCount: pr.commitCount,
                log,
                async listPullCommitsPage(page, perPage) {
                    const { data } = await withRetry(
                        () =>
                            octokit.rest.pulls.listCommits({
                                owner,
                                repo,
                                pull_number: pr.number,
                                per_page: perPage,
                                page,
                            }),
                        { label: `GET /repos/${owner}/${repo}/pulls/${pr.number}/commits (page ${page})` }
                    );

                    return data.map((commit) => ({ sha: commit.sha, subject: commitSubjectOf(commit.commit.message) }));
                },
                async compareCommitsPage(page, perPage) {
                    const { data } = await withRetry(
                        () =>
                            octokit.rest.repos.compareCommitsWithBasehead({
                                owner,
                                repo,
                                basehead,
                                per_page: perPage,
                                page,
                            }),
                        { label: `GET /repos/${owner}/${repo}/compare/${basehead} (page ${page})` }
                    );

                    return data.commits.map((commit) => ({
                        sha: commit.sha,
                        subject: commitSubjectOf(commit.commit.message),
                    }));
                },
            });
        },

        async mergePull(owner, repo, number, options) {
            const { data } = await withRetry(
                () =>
                    octokit.rest.pulls.merge({
                        owner,
                        repo,
                        pull_number: number,
                        merge_method: options.method,
                        commit_title: options.commitTitle,
                        commit_message: options.commitMessage,
                        sha: options.expectedHeadSha,
                    }),
                { label: `PUT /repos/${owner}/${repo}/pulls/${number}/merge (${options.method})` }
            );

            return {
                sha: data.sha ?? "",
                merged: Boolean(data.merged),
                message: data.message ?? "merged",
            };
        },

        async fastForwardBase(owner, repo, baseRef, headSha, expectedBaseSha) {
            // Preflight: base must be an ancestor of head (or already identical).
            const { data: cmp } = await withRetry(
                () =>
                    octokit.rest.repos.compareCommitsWithBasehead({
                        owner,
                        repo,
                        basehead: `${baseRef}...${headSha}`,
                    }),
                { label: `GET /repos/${owner}/${repo}/compare/${baseRef}...${headSha.slice(0, 7)}` }
            );

            if (expectedBaseSha && cmp.base_commit.sha !== expectedBaseSha) {
                throw new Error(`Base ${baseRef} moved while checking the PR page; retry the merge`);
            }

            // ahead  = head is strictly ahead of base → FF ok
            // identical = already same tip → no-op ok
            // behind / diverged = cannot FF
            if (cmp.status === "diverged" || cmp.status === "behind") {
                throw new Error(
                    `Cannot fast-forward origin/${baseRef} to ${headSha.slice(0, 7)}: ` +
                        `compare status=${cmp.status} (ahead_by=${cmp.ahead_by}, behind_by=${cmp.behind_by}). ` +
                        `Rebase the PR onto ${baseRef} first, or use --rebase / --merge.`
                );
            }

            if (cmp.status === "identical") {
                return {
                    sha: headSha,
                    merged: true,
                    message: `origin/${baseRef} already at ${headSha.slice(0, 7)} (identical)`,
                };
            }

            // force: false → GitHub rejects non-FF updates (extra safety net).
            await withRetry(
                () =>
                    octokit.rest.git.updateRef({
                        owner,
                        repo,
                        ref: `heads/${baseRef}`,
                        sha: headSha,
                        force: false,
                    }),
                { label: `PATCH /repos/${owner}/${repo}/git/refs/heads/${baseRef} → ${headSha.slice(0, 7)} (ff)` }
            );

            return {
                sha: headSha,
                merged: true,
                message: `Fast-forwarded origin/${baseRef} to ${headSha.slice(0, 7)}`,
            };
        },

        async updatePullBase(owner, repo, number, base) {
            const { data } = await withRetry(
                () =>
                    octokit.rest.pulls.update({
                        owner,
                        repo,
                        pull_number: number,
                        base,
                    }),
                { label: `PATCH /repos/${owner}/${repo}/pulls/${number} base=${base}` }
            );

            return {
                number: data.number,
                title: data.title,
                headRef: data.head.ref,
                baseRef: data.base.ref,
                htmlUrl: data.html_url,
                state: data.state,
                headSha: data.head.sha,
                stackNumber: parsePullStackNumber(data),
            };
        },

        async getPullStackNumber(owner, repo, number) {
            const pull = await client.getPull(owner, repo, number);
            return pull.stackNumber ?? null;
        },

        async unstack(owner, repo, stackNumber) {
            // Preview REST route — octokit OpenAPI types do not list stacks yet.
            await withRetry(
                () =>
                    octokit.request({
                        method: "POST",
                        url: `/repos/${owner}/${repo}/stacks/${stackNumber}/unstack`,
                    }),
                { label: `POST /repos/${owner}/${repo}/stacks/${stackNumber}/unstack` }
            );
        },

        async deleteBranch(owner, repo, branch) {
            await withRetry(
                () =>
                    octokit.rest.git.deleteRef({
                        owner,
                        repo,
                        ref: `heads/${branch}`,
                    }),
                { label: `DELETE /repos/${owner}/${repo}/git/refs/heads/${branch}` }
            );
        },

        async listBaseForcePushTips(owner, repo, number) {
            const response = await withRetry(
                () => octokit.graphql<ForcePushesResponse>(BASE_FORCE_PUSHES_QUERY, { owner, repo, number }),
                { label: `graphql base force pushes of ${owner}/${repo}#${number}` }
            );
            return forcePushBeforeTips(response);
        },
    };

    return client;
}

async function guardPageBeforeFastForward(input: {
    client: MergeGitHubClient;
    owner: string;
    repo: string;
    pr: PullRef;
    head: string;
    pushed: boolean;
    allowStalePage: boolean;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    log?: (message: string) => void;
}): Promise<string> {
    const { client, owner, repo, pr, head, pushed, allowStalePage, sleep, now, log } = input;
    const deadline = now() + 30_000;
    while (true) {
        const current = await client.getPull(owner, repo, pr.number);
        if (
            current.baseRef !== pr.baseRef ||
            current.headRef !== pr.headRef ||
            current.state !== "open" ||
            current.merged
        ) {
            throw new Error(`PR #${pr.number} changed while preparing to fast-forward; retry`);
        }
        const range = await client.inspectPageRange(owner, repo, current, head);
        const canWait = pushed && now() < deadline;
        const result = decidePageSafety({
            recordedBase: current.baseSha,
            baseTip: range.baseTip,
            head,
            observedHead: current.headSha,
            pageCommits: range.pageCommits,
            baseCommits: range.baseCommits,
            canWait,
        });
        if (result.decision === "ok" || (allowStalePage && current.headSha === head)) {
            return range.baseTip;
        }
        if (result.decision === "wait") {
            logLine(log, `Waiting for GitHub to update PR #${pr.number} before checking its page again...`);
            await sleep(Math.min(5_000, Math.max(0, deadline - now())));
            continue;
        }
        if (current.headSha !== head) {
            throw new Error(`PR #${pr.number} still reports head ${current.headSha}, expected ${head}; retry`);
        }
        throw new Error(
            `PR #${pr.number} recorded base ${current.baseSha} would show ${result.foreignCount} foreign commits ` +
                `among ${result.pageCount} commits. Push this PR's head only after the base holds everything under it, ` +
                `or retarget it to the branch it sits on before the chain push. Use --allow-stale-page to merge anyway.`
        );
    }
}

/**
 * Merge a PR, retarget every open PR that based on its head, then optionally
 * delete the head branch. Never deletes before retargeting.
 *
 * For method=rebase (default stack-safe):
 *   restack head onto base if needed → force-with-lease → FF base → retarget dependents;
 *   with restackChildren also restack each dependent with rebase --onto.
 */
export async function safeMergePull(options: SafeMergeOptions): Promise<SafeMergeResult> {
    const {
        owner,
        repo,
        number,
        method,
        deleteBranch = false,
        noRestack = false,
        restackChildren = false,
        commitTitle,
        commitMessage,
        dryRun = false,
        allowStalePage = false,
        sleep = (ms) => Bun.sleep(ms),
        now = () => Date.now(),
        log,
    } = options;
    const client = options.client ?? createOctokitMergeClient();
    const stackSafeRebase = method === "rebase" && !noRestack;
    // Prefer injected restack; otherwise real git restack only for stack-safe rebase.
    // When tests pass a mock client without restack, use no-op so unit tests stay offline.
    const restack: StackRestackOps =
        options.restack ??
        (stackSafeRebase && !options.client ? createGitStackRestack({ log }) : createNoopStackRestack());

    logLine(log, `Resolving ${owner}/${repo}#${number}...`);
    const pr = await client.getPull(owner, repo, number);

    logLine(log, `PR #${pr.number}: ${pr.title}`);
    logLine(log, `  head=${pr.headRef}  base=${pr.baseRef}  state=${pr.state}  merged=${pr.merged}`);

    if (pr.merged) {
        throw new Error(`PR #${number} is already merged`);
    }

    if (pr.state !== "open") {
        throw new Error(`PR #${number} is not open (state=${pr.state})`);
    }

    if (pr.draft) {
        throw new Error(`PR #${number} is a draft — mark ready before merging`);
    }

    // Discover dependents BEFORE merge so we log intent and fail fast if listing fails.
    logLine(log, `Looking for open PRs with base="${pr.headRef}"...`);
    const dependents = await client.listOpenPullsByBase(owner, repo, pr.headRef);

    if (dependents.length === 0) {
        logLine(log, "  no dependent PRs");
    } else {
        for (const dep of dependents) {
            logLine(log, `  dependent #${dep.number} "${dep.title}" (${dep.headRef} → ${dep.baseRef})`);
        }
    }

    let squashMessage: SquashMessage | undefined;

    if (method === "squash") {
        // An explicit --body needs no commit list, so a failing collector can never block it.
        let commits: PullCommitSubject[] = [];

        if (commitMessage === undefined) {
            logLine(log, `Listing commits of #${number} for the squash message...`);
            commits = await client.listPullCommits(owner, repo, pr, log);
        }

        squashMessage = buildSquashMessage({
            number: pr.number,
            title: pr.title,
            commits,
            commitTitle,
            commitMessage,
        });
        const titleSource = squashMessage.titleGenerated ? "generated from PR title" : "--subject";
        const bodySource = squashMessage.bodyGenerated
            ? `generated from ${squashMessage.commitCount} commit subject(s)`
            : "--body";
        logLine(log, `  squash subject (${titleSource}): ${squashMessage.title}`);
        logLine(log, `  squash body (${bodySource}): ${squashMessage.commitCount} line(s)`);
    }

    if (dryRun) {
        if (stackSafeRebase && pr.headSha) {
            await restack.checkBranch({
                owner,
                repo,
                branch: pr.headRef,
                expectedHeadSha: pr.headSha,
                newBase: pr.baseRef,
                priorBaseShas: await earlierBaseTips({ client, owner, repo, number, log }),
            });
        }

        logLine(log, "Dry run: stopping before the merge call (nothing written)");
        return {
            owner,
            repo,
            number: pr.number,
            title: pr.title,
            method,
            headRef: pr.headRef,
            baseRef: pr.baseRef,
            mergeSha: "",
            squashMessage,
            dryRun: true,
            dependentsFound: dependents,
            retargeted: [],
            dependentsRestacked: [],
            branchDeleted: false,
            remainingWork: [],
        };
    }

    // Tip of the PR head before any rewrite — used as --onto oldBase for children.
    const preMergeHeadSha = pr.headSha;
    let effectiveHeadSha = pr.headSha;
    let headRestack: RestackBranchResult | undefined;
    let rebaseMode: SafeMergeResult["rebaseMode"];
    let mergeResult: MergePullResult;

    if (method === "ff-only") {
        if (commitTitle || commitMessage) {
            logLine(log, "  note: --subject/--body ignored for --ff-only (no merge commit)");
        }
        if (!pr.headSha) {
            throw new Error(`PR #${number} has no head SHA — cannot fast-forward`);
        }
        const baseTip = await guardPageBeforeFastForward({
            client,
            owner,
            repo,
            pr,
            head: pr.headSha,
            pushed: false,
            allowStalePage,
            sleep,
            now,
            log,
        });
        logLine(
            log,
            `Fast-forwarding origin/${pr.baseRef} → ${pr.headSha.slice(0, 7)} ` +
                `(head=${pr.headRef}; branch will NOT be deleted by the FF)...`
        );
        mergeResult = await client.fastForwardBase(owner, repo, pr.baseRef, pr.headSha, baseTip);
    } else if (stackSafeRebase) {
        rebaseMode = "stack-safe-ff";
        if (commitTitle || commitMessage) {
            logLine(log, "  note: --subject/--body ignored for stack-safe --rebase (FF merge, no rewrite commit)");
        }
        if (!pr.headSha) {
            throw new Error(`PR #${number} has no head SHA — cannot stack-safe rebase`);
        }

        logLine(
            log,
            `Stack-safe rebase for #${number}: restack ${pr.headRef} onto ${pr.baseRef} if needed, then FF...`
        );
        headRestack = await restack.restackBranch({
            owner,
            repo,
            branch: pr.headRef,
            expectedHeadSha: pr.headSha,
            newBase: pr.baseRef,
            priorBaseShas: await earlierBaseTips({ client, owner, repo, number, log }),
        });
        effectiveHeadSha = headRestack.headSha;

        if (headRestack.rebased) {
            logLine(log, `  head restacked: ${pr.headSha.slice(0, 7)} → ${effectiveHeadSha.slice(0, 7)}`);
        } else {
            logLine(log, `  head already linear on ${pr.baseRef}`);
        }

        const baseTip = await guardPageBeforeFastForward({
            client,
            owner,
            repo,
            pr,
            head: effectiveHeadSha,
            pushed: headRestack.rebased,
            allowStalePage,
            sleep,
            now,
            log,
        });

        logLine(
            log,
            `Fast-forwarding origin/${pr.baseRef} → ${effectiveHeadSha.slice(0, 7)} ` +
                `(preserves SHAs; dependents stay stackable)...`
        );
        mergeResult = await client.fastForwardBase(owner, repo, pr.baseRef, effectiveHeadSha, baseTip);
    } else {
        if (method === "rebase") {
            rebaseMode = "api-rewrite";
            logLine(
                log,
                `Merging #${number} via GitHub rebase API (--no-restack; rewrites SHAs, may break stack children)...`
            );
        } else {
            logLine(log, `Merging #${number} via ${method} (branch will NOT be deleted by the merge call)...`);
        }
        mergeResult = await client.mergePull(owner, repo, number, {
            method: method as GithubApiMergeMethod,
            commitTitle: squashMessage?.title ?? commitTitle,
            commitMessage: squashMessage?.body ?? commitMessage,
            // The generated body describes pr.headSha; a newer head must fail the merge, not inherit the message.
            ...(squashMessage ? { expectedHeadSha: pr.headSha } : {}),
        });
    }

    if (!mergeResult.merged) {
        throw new Error(`Merge returned merged=false: ${mergeResult.message}`);
    }

    logLine(log, `  merged sha=${mergeResult.sha || "(none)"} — ${mergeResult.message}`);

    // Re-list after merge in case anything opened mid-flight; prefer pre-merge set.
    const postDependents = await client.listOpenPullsByBase(owner, repo, pr.headRef);
    const byNumber = new Map<number, DependentPull>();

    for (const dep of dependents) {
        byNumber.set(dep.number, dep);
    }

    for (const dep of postDependents) {
        byNumber.set(dep.number, dep);
    }

    const toRetarget = [...byNumber.values()].sort((a, b) => a.number - b.number);
    const retargeted: RetargetResult[] = [];
    const unstacked = new Set<number>();

    if (toRetarget.length === 0) {
        logLine(log, "No dependents to retarget");
    } else {
        logLine(log, `Retargeting ${toRetarget.length} dependent PR(s) onto base="${pr.baseRef}"...`);
    }

    async function patchDependentBase(
        dep: DependentPull
    ): Promise<{ updated: DependentPull; stackNumber: number | null }> {
        try {
            const updated = await client.updatePullBase(owner, repo, dep.number, pr.baseRef);
            return { updated, stackNumber: dep.stackNumber ?? null };
        } catch (err) {
            if (!isNativeStackBaseError(err)) {
                throw err;
            }

            logLine(log, `    native-stack 422: ${NATIVE_STACK_BASE_ERROR}`);
            let stackNumber = dep.stackNumber ?? null;

            if (stackNumber == null) {
                stackNumber = await client.getPullStackNumber(owner, repo, dep.number);
            }

            if (stackNumber == null) {
                throw err;
            }

            dep.stackNumber = stackNumber;

            if (!unstacked.has(stackNumber)) {
                logLine(
                    log,
                    `    unstacking native stack #${stackNumber} (does not close PRs) so REST can change base`
                );
                try {
                    await client.unstack(owner, repo, stackNumber);
                } catch (unstackErr) {
                    const detail = unstackErr instanceof Error ? unstackErr.message : String(unstackErr);
                    throw new Error(`${NATIVE_STACK_BASE_ERROR} (unstack #${stackNumber} failed: ${detail})`);
                }

                unstacked.add(stackNumber);
            }

            const updated = await client.updatePullBase(owner, repo, dep.number, pr.baseRef);
            return { updated, stackNumber };
        }
    }

    for (const dep of toRetarget) {
        let stackNumber = dep.stackNumber ?? null;
        try {
            logLine(log, `  #${dep.number}: base ${dep.baseRef} → ${pr.baseRef}`);
            const patched = await patchDependentBase(dep);
            const updated = patched.updated;
            stackNumber = patched.stackNumber ?? stackNumber;

            if (updated.state !== "open") {
                retargeted.push(
                    retargetRow({
                        dep,
                        toBase: pr.baseRef,
                        ok: false,
                        state: updated.state,
                        error: `PR is no longer open after retarget (state=${updated.state})`,
                        stackNumber,
                    })
                );
                logLine(log, `    ✘ still not open (state=${updated.state})`);
                continue;
            }

            if (updated.baseRef !== pr.baseRef) {
                retargeted.push(
                    retargetRow({
                        dep,
                        toBase: pr.baseRef,
                        ok: false,
                        state: updated.state,
                        error: `base is ${updated.baseRef}, expected ${pr.baseRef}`,
                        stackNumber,
                    })
                );
                logLine(log, `    ✘ base is ${updated.baseRef}, expected ${pr.baseRef}`);
                continue;
            }

            retargeted.push(
                retargetRow({
                    dep,
                    toBase: updated.baseRef,
                    ok: true,
                    state: updated.state,
                    stackNumber,
                })
            );
            logLine(log, `    ✔ open, base=${updated.baseRef}`);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            retargeted.push(
                retargetRow({
                    dep,
                    toBase: pr.baseRef,
                    ok: false,
                    state: dep.state,
                    error: message,
                    stackNumber: dep.stackNumber ?? stackNumber,
                })
            );
            logLine(log, `    ✘ ${message}`);
        }
    }

    // Stack-safe rebase: restack each successfully retargeted child onto the
    // new base, dropping commits through the pre-merge parent tip (gh-stack --onto).
    const dependentsRestacked: DependentRestackResult[] = [];
    const parentWasRewritten = Boolean(headRestack?.rebased);

    if (stackSafeRebase && !restackChildren && parentWasRewritten && retargeted.some((r) => r.ok)) {
        logLine(log, "Children keep their branches: each is rebased at its own merge, from the base tip it carries.");
    }

    if (stackSafeRebase && restackChildren && toRetarget.length > 0) {
        const okRetargets = retargeted.filter((r) => r.ok);
        if (okRetargets.length > 0) {
            logLine(
                log,
                `Restacking ${okRetargets.length} dependent(s) onto ${pr.baseRef}` +
                    (parentWasRewritten
                        ? ` (--onto drop ≤ ${preMergeHeadSha.slice(0, 7)})...`
                        : " (only if not already linear)...")
            );
        }

        for (const r of okRetargets) {
            const dep = toRetarget.find((d) => d.number === r.number);
            if (!dep) {
                continue;
            }

            const expectedSha = dep.headSha;
            if (!expectedSha) {
                // Refresh tip from getPull when list didn't include sha.
                try {
                    const fresh = await client.getPull(owner, repo, dep.number);
                    dep.headSha = fresh.headSha;
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    dependentsRestacked.push({
                        number: dep.number,
                        title: dep.title,
                        headRef: dep.headRef,
                        ok: false,
                        rebased: false,
                        error: `could not resolve head SHA: ${message}`,
                    });
                    logLine(log, `  #${dep.number} restack ✘ no head SHA`);
                    continue;
                }
            }

            const headSha = dep.headSha!;
            try {
                // Always pass preMergeHeadSha as oldBase when parent rewrote, so
                // unique child commits replay onto trunk. When parent was pure FF,
                // oldBase is still correct (already on base) and restack short-circuits.
                const result = await restack.restackBranch({
                    owner,
                    repo,
                    branch: dep.headRef,
                    expectedHeadSha: headSha,
                    newBase: pr.baseRef,
                    oldBaseSha: preMergeHeadSha,
                    priorBaseShas: await earlierBaseTips({ client, owner, repo, number: dep.number, log }),
                });
                dependentsRestacked.push({
                    number: dep.number,
                    title: dep.title,
                    headRef: dep.headRef,
                    ok: true,
                    rebased: result.rebased,
                    headSha: result.headSha,
                });
                logLine(
                    log,
                    result.rebased
                        ? `  #${dep.number} restack ✔ ${headSha.slice(0, 7)} → ${result.headSha.slice(0, 7)}`
                        : `  #${dep.number} restack ✔ already linear`
                );
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                dependentsRestacked.push({
                    number: dep.number,
                    title: dep.title,
                    headRef: dep.headRef,
                    ok: false,
                    rebased: false,
                    error: message,
                });
                logLine(log, `  #${dep.number} restack ✘ ${message.split("\n")[0]}`);
            }
        }
    }

    const failedRetargets = retargeted.filter((r) => !r.ok);
    const failedRestacks = dependentsRestacked.filter((r) => !r.ok);
    let branchDeleted = false;
    let branchDeleteError: string | undefined;

    if (deleteBranch) {
        if (failedRetargets.length > 0 || failedRestacks.length > 0) {
            const parts: string[] = [];
            if (failedRetargets.length > 0) {
                parts.push(`${failedRetargets.length} retarget(s) failed`);
            }
            if (failedRestacks.length > 0) {
                parts.push(`${failedRestacks.length} restack(s) failed`);
            }
            branchDeleteError = `skipped branch delete: ${parts.join(", ")}`;
            logLine(log, `NOT deleting branch "${pr.headRef}" — ${branchDeleteError}`);
        } else {
            logLine(log, `Deleting remote branch "${pr.headRef}"...`);

            try {
                await client.deleteBranch(owner, repo, pr.headRef);
                branchDeleted = true;
                logLine(log, `  ✔ deleted origin/${pr.headRef}`);
            } catch (err) {
                branchDeleteError = err instanceof Error ? err.message : String(err);
                logLine(log, `  ✘ delete failed: ${branchDeleteError}`);
            }
        }
    } else {
        logLine(log, `Keeping remote branch "${pr.headRef}" (pass --delete-branch to remove after retarget)`);
    }

    const remainingWork: string[] = [];

    if (failedRetargets.length > 0 || failedRestacks.length > 0) {
        const mergeSha = mergeResult.sha || effectiveHeadSha;
        remainingWork.push(
            `MERGED #${number}: parent is already on ${pr.baseRef}` +
                (mergeSha ? ` at ${mergeSha.slice(0, 7)}` : "") +
                ". Do not close remaining children to change their base."
        );

        for (const r of failedRetargets) {
            remainingWork.push(
                `Child #${r.number} is still ${r.state} (same number). Retarget ${r.fromBase} → ${r.toBase} failed: ${r.error ?? "unknown"}`
            );

            if (isNativeStackBaseError(r.error)) {
                remainingWork.push(
                    ...formatNativeStackRecovery({
                        owner,
                        repo,
                        parentNumber: number,
                        childNumber: r.number,
                        newBase: pr.baseRef,
                        stackNumber: r.stackNumber,
                    })
                );
            } else {
                remainingWork.push(
                    `gh api -X PATCH repos/${owner}/${repo}/pulls/${r.number} -f base=${posixShellSingleQuote(pr.baseRef)}`
                );
            }
        }

        for (const r of failedRestacks) {
            remainingWork.push(`Restack #${r.number} (${r.headRef}) failed: ${r.error?.split("\n")[0] ?? "unknown"}`);
        }

        for (const line of remainingWork) {
            logLine(log, line);
        }
    }

    return {
        owner,
        repo,
        number: pr.number,
        title: pr.title,
        method,
        headRef: pr.headRef,
        baseRef: pr.baseRef,
        mergeSha: mergeResult.sha || effectiveHeadSha,
        rebaseMode,
        squashMessage,
        headRestack,
        dependentsFound: toRetarget,
        retargeted,
        dependentsRestacked,
        branchDeleted,
        branchDeleteError,
        remainingWork,
    };
}

/**
 * Resolve exactly one merge method from CLI flags.
 */
export function resolveMergeMethod(flags: {
    merge?: boolean;
    rebase?: boolean;
    squash?: boolean;
    ffOnly?: boolean;
    /** Alias for ffOnly (--ff). */
    ff?: boolean;
}): MergeMethod {
    const selected: MergeMethod[] = [];

    if (flags.merge) {
        selected.push("merge");
    }

    if (flags.rebase) {
        selected.push("rebase");
    }

    if (flags.squash) {
        selected.push("squash");
    }

    if (flags.ffOnly || flags.ff) {
        selected.push("ff-only");
    }

    if (selected.length === 0) {
        throw new Error("Specify exactly one of --merge, --rebase, --squash, or --ff-only");
    }

    if (selected.length > 1) {
        throw new Error(
            `Conflicting merge methods: ${selected.map((m) => (m === "ff-only" ? "--ff-only" : `--${m}`)).join(", ")}`
        );
    }

    return selected[0];
}
