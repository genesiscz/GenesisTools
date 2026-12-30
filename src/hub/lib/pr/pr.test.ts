import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultReviewCommentClient, type ReviewCommentClient } from "@app/github/lib/review-comments";
import { env } from "@genesiscz/utils/env";
import type { LocalCheckout } from "@genesiscz/utils/git/local-checkouts";
import type { CommandRunner } from "@genesiscz/utils/git/origins";
import type { RepoFacts } from "@genesiscz/utils/git/repo-facts";
import { SafeJSON } from "@genesiscz/utils/json";
import { Storage } from "@genesiscz/utils/storage";
import { resolveCommitLink } from "../commit-link";
import { localCheckoutOf } from "../prs";
import { draftDatesFor, stampDraftDates } from "./draft-dates";
import { findBranchPr, findPrByRef } from "./find";
import { githubBackend, githubThread, githubVersions } from "./github";
import { gitlabBackend, gitlabPosition, gitlabThreads, gitlabVersions } from "./gitlab";
import { type FoundPr, forgetThreads, gitlabBaseUrl, type PrBackend, prThreads, readPrThreads } from "./index";
import { projectCheckout, resolveHubPrRef } from "./project-ref";

// ─── find ─────────────────────────────────────────────────────────────────────

function facts(over: Partial<RepoFacts>): RepoFacts {
    return {
        path: "/work/app",
        root: "/work/app",
        repo: "app",
        branch: "feat/x",
        head: "h1",
        origin: { url: "git@github.com:acme/web.git", host: "github.com", kind: "github", web: null },
        branchUrl: null,
        headUrl: null,
        ...over,
    };
}

const refuseRunner: CommandRunner = async (cmd) => {
    throw new Error(`no host call expected, got ${cmd.join(" ")}`);
};

function runnerAnswering(answers: Array<[RegExp, unknown]>, calls: string[]): CommandRunner {
    return async (cmd) => {
        const line = cmd.join(" ");
        calls.push(line);
        const hit = answers.find(([pattern]) => pattern.test(line));
        return hit
            ? { code: 0, stdout: SafeJSON.stringify(hit[1]), stderr: "" }
            : { code: 1, stdout: "", stderr: `unexpected: ${line}` };
    };
}

describe("findBranchPr", () => {
    test("no origin remote and a detached HEAD answer provider null without asking a host", async () => {
        const noRemote = await findBranchPr({
            repo: "/work/app",
            runner: refuseRunner,
            readFacts: async () => facts({ origin: null }),
        });
        expect(noRemote).toMatchObject({ provider: null, reason: "no origin remote" });

        const detached = await findBranchPr({
            repo: "/work/app",
            runner: refuseRunner,
            readFacts: async () => facts({ branch: null }),
        });
        expect(detached).toMatchObject({ provider: null, reason: expect.stringContaining("detached HEAD") });

        const notGit = await findBranchPr({
            repo: "/tmp/x",
            runner: refuseRunner,
            readFacts: async () => facts({ root: null }),
        });
        expect(notGit).toMatchObject({ provider: null, reason: "not a git checkout" });
    });

    test("a named branch is looked up instead of the checked-out one, also from a detached checkout", async () => {
        const calls: string[] = [];
        const found = await findBranchPr({
            repo: "/work/app",
            branch: "feat/other",
            runner: runnerAnswering(
                [
                    [
                        /^gh pr list .*--head feat\/other /,
                        [
                            {
                                number: 7,
                                title: "Other work",
                                state: "OPEN",
                                isDraft: false,
                                author: { login: "alice" },
                                headRefName: "feat/other",
                                baseRefName: "main",
                                headRefOid: "head7",
                                baseRefOid: "base7",
                                url: "https://github.com/acme/web/pull/7",
                                createdAt: "2026-01-01T00:00:00Z",
                                updatedAt: "2026-01-02T00:00:00Z",
                            },
                        ],
                    ],
                ],
                calls
            ),
            readFacts: async () => facts({ branch: null }),
        });

        expect(calls).toHaveLength(1);
        expect(found).toMatchObject({ provider: "github", number: 7, title: "Other work", sourceBranch: "feat/other" });
    });

    test("GitHub: the open PR of the branch wins over a newer merged one, with both shas", async () => {
        const calls: string[] = [];
        const row = (number: number, state: string, updatedAt: string) => ({
            number,
            title: `PR ${number}`,
            state,
            isDraft: false,
            author: { login: "alice" },
            headRefName: "feat/x",
            baseRefName: "main",
            headRefOid: `head${number}`,
            baseRefOid: `base${number}`,
            url: `https://github.com/acme/web/pull/${number}`,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt,
        });
        const found = await findBranchPr({
            repo: "/work/app",
            runner: runnerAnswering(
                [[/^gh pr list/, [row(3, "MERGED", "2026-03-01T00:00:00Z"), row(5, "OPEN", "2026-02-01T00:00:00Z")]]],
                calls
            ),
            readFacts: async () => facts({}),
        });

        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain("--head feat/x --state all");
        expect(found).toMatchObject({
            provider: "github",
            host: "github.com",
            project: "acme/web",
            number: 5,
            state: "OPEN",
            sourceBranch: "feat/x",
            targetBranch: "main",
            headSha: "head5",
            baseSha: "base5",
            author: "alice",
            // gh's author has no avatar field: the profile picture URL stands in.
            authorAvatarUrl: "https://github.com/alice.png",
        });
    });

    test("GitLab: a merged-only MR is found, and its base sha comes from the MR itself", async () => {
        const calls: string[] = [];
        const mr = {
            iid: 9,
            title: "Fix y",
            state: "merged",
            draft: false,
            author: { username: "bob", avatar_url: "https://gitlab.example.com/uploads/bob.png" },
            source_branch: "feat/x",
            target_branch: "main",
            sha: "headsha",
            web_url: "https://gitlab.example.com/group/app/-/merge_requests/9",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-02T00:00:00Z",
        };
        const found = await findBranchPr({
            repo: "/work/app",
            runner: runnerAnswering(
                [
                    [/merge_requests\?/, [mr]],
                    [/merge_requests\/9$/, { ...mr, diff_refs: { base_sha: "basesha", head_sha: "headsha" } }],
                ],
                calls
            ),
            readFacts: async () =>
                facts({
                    origin: {
                        url: "git@gitlab.example.com:group/app.git",
                        host: "gitlab.example.com",
                        kind: "gitlab",
                        web: null,
                    },
                }),
        });

        expect(calls[0]).toContain("source_branch=feat%2Fx");
        expect(found).toMatchObject({
            provider: "gitlab",
            project: "group/app",
            number: 9,
            state: "MERGED",
            headSha: "headsha",
            baseSha: "basesha",
            authorAvatarUrl: "https://gitlab.example.com/uploads/bob.png",
        });
    });

    test("no PR for the branch is an answer; a host that fails is an error, not 'none'", async () => {
        const none = await findBranchPr({
            repo: "/work/app",
            runner: runnerAnswering([[/^gh pr list/, []]], []),
            readFacts: async () => facts({}),
        });
        expect(none).toMatchObject({ provider: null, reason: expect.stringContaining("feat/x") });

        await expect(
            findBranchPr({ repo: "/work/app", runner: runnerAnswering([], []), readFacts: async () => facts({}) })
        ).rejects.toThrow("could not list PRs");
    });
});

describe("gitlabBaseUrl", () => {
    test("keeps a relative root in front of the project, and a port; a plain install is its origin", () => {
        const at = (url: string) => gitlabBaseUrl({ url, project: "group/app" });

        expect(at("https://git.example.com/gitlab/group/app/-/merge_requests/9")).toBe(
            "https://git.example.com/gitlab"
        );
        expect(at("http://git.example.com:8080/group/app/-/merge_requests/9")).toBe("http://git.example.com:8080");
        expect(at("https://git.example.com/group/app/-/merge_requests/9")).toBe("https://git.example.com");
    });
});

describe("findPrByRef", () => {
    test("a PR URL is viewed read-only and carries both shas; a bad ref is refused before any call", async () => {
        const calls: string[] = [];
        const found = await findPrByRef({
            ref: "https://github.com/acme/web/pull/12",
            runner: runnerAnswering(
                [
                    [
                        /^gh pr view 12 --repo github.com\/acme\/web/,
                        {
                            number: 12,
                            title: "Review me",
                            state: "OPEN",
                            isDraft: false,
                            author: { login: "alice" },
                            headRefName: "feat/y",
                            baseRefName: "main",
                            headRefOid: "h12",
                            baseRefOid: "b12",
                            url: "https://github.com/acme/web/pull/12",
                        },
                    ],
                ],
                calls
            ),
        });
        expect(calls).toHaveLength(1);
        expect(found).toMatchObject({
            provider: "github",
            number: 12,
            headSha: "h12",
            baseSha: "b12",
            crossRepository: false,
            headRepo: null,
            repoPath: null,
        });

        await expect(findPrByRef({ ref: "not a ref", runner: refuseRunner })).rejects.toThrow(
            "--pr: expected a PR/MR URL"
        );
    });

    test("a PR from a fork says so, and names the fork, for `tools hub pr find --json` and the window", async () => {
        const found = await findPrByRef({
            ref: "https://github.com/acme/web/pull/13",
            runner: runnerAnswering(
                [
                    [
                        /^gh pr view 13 --repo github.com\/acme\/web/,
                        {
                            number: 13,
                            title: "From a fork",
                            state: "OPEN",
                            isDraft: false,
                            author: { login: "bob" },
                            headRefName: "main",
                            baseRefName: "main",
                            headRefOid: "h13",
                            baseRefOid: "b13",
                            isCrossRepository: true,
                            headRepository: { name: "web" },
                            headRepositoryOwner: { login: "bob" },
                            url: "https://github.com/acme/web/pull/13",
                        },
                    ],
                ],
                []
            ),
        });

        expect(found).toMatchObject({ crossRepository: true, headRepo: "bob/web" });
    });
});

// ─── position mapping ─────────────────────────────────────────────────────────

const ghPr: FoundPr = {
    provider: "github",
    host: "github.com",
    project: "acme/web",
    number: 7,
    url: "https://github.com/acme/web/pull/7",
    webUrl: "https://github.com/acme/web/pull/7",
    title: "Add x",
    state: "OPEN",
    draft: false,
    author: "alice",
    sourceBranch: "feat/x",
    targetBranch: "main",
    headSha: "head7",
    baseSha: "base7",
    crossRepository: false,
    headRepo: null,
    repoPath: "/work/app",
};

const glPr: FoundPr = {
    ...ghPr,
    provider: "gitlab",
    host: "gitlab.example.com",
    project: "group/app",
    url: "https://gitlab.example.com/group/app/-/merge_requests/7",
    webUrl: "https://gitlab.example.com/group/app/-/merge_requests/7",
    headSha: "HEAD",
};

function ghComment(over: Record<string, unknown> = {}) {
    return {
        id: "C_1",
        url: "https://github.com/acme/web/pull/7#discussion_r101",
        body: "Rename this.",
        createdAt: "2026-01-01T00:00:00Z",
        lastEditedAt: null,
        state: "SUBMITTED" as const,
        authorAssociation: "MEMBER",
        diffHunk: "@@ -1,2 +1,3 @@",
        commit: { oid: "c-now" },
        originalCommit: { oid: "c-then" },
        author: { login: "bob", avatarUrl: "https://example.com/bob.png", name: "Bob Example" },
        reactionGroups: [
            { content: "THUMBS_UP", viewerHasReacted: true, reactors: { totalCount: 2 } },
            { content: "EYES", viewerHasReacted: false, reactors: { totalCount: 0 } },
        ],
        ...over,
    };
}

function ghThread(over: Record<string, unknown> = {}) {
    return {
        id: "PRRT_1",
        isResolved: false,
        isOutdated: false,
        viewerCanResolve: true,
        viewerCanUnresolve: false,
        path: "src/a.ts",
        diffSide: "RIGHT" as const,
        startDiffSide: null,
        line: 12,
        startLine: null,
        originalLine: 10,
        originalStartLine: null,
        comments: { nodes: [ghComment()] },
        ...over,
    };
}

describe("GitHub position mapping", () => {
    test("RIGHT single line, LEFT multi-line, outdated falls back to the original line, pending is a draft", () => {
        expect(githubThread(ghThread())).toMatchObject({
            id: "PRRT_1",
            side: "additions",
            line: 12,
            startLine: undefined,
            outdated: false,
            resolvable: true,
            commitSha: "c-now",
            comments: [
                {
                    author: { name: "Bob Example", username: "bob", role: "MEMBER" },
                    isDraft: false,
                    reactions: [{ emoji: "👍", count: 2, mine: true }],
                },
            ],
        });

        expect(
            githubThread(ghThread({ diffSide: "LEFT", startDiffSide: "LEFT", line: 8, startLine: 5 }))
        ).toMatchObject({ side: "deletions", line: 8, startLine: 5 });

        const outdated = githubThread(
            ghThread({ isOutdated: true, line: null, startLine: null, originalLine: 10, originalStartLine: 7 })
        );
        expect(outdated).toMatchObject({ outdated: true, line: 10, startLine: 7, commitSha: "c-then" });
        expect(outdated.diffHunk).toBe("@@ -1,2 +1,3 @@");

        const pending = githubThread(ghThread({ comments: { nodes: [ghComment({ state: "PENDING" })] } }));
        expect(pending.comments[0].isDraft).toBe(true);
        expect(pending.comments[0].url).toBeUndefined();
    });

    test("a submitted comment carries its permalink", () => {
        expect(githubThread(ghThread()).comments[0].url).toBe("https://github.com/acme/web/pull/7#discussion_r101");
    });
});

describe("GitLab position mapping", () => {
    test("new_line is additions, old_line only is deletions, line_range gives the start, image positions are skipped", () => {
        expect(gitlabPosition({ position_type: "text", new_path: "a.ts", new_line: 4, old_line: 3 })).toEqual({
            path: "a.ts",
            oldPath: undefined,
            side: "additions",
            line: 4,
            startLine: undefined,
        });
        expect(gitlabPosition({ position_type: "text", new_path: "b.ts", old_path: "old/b.ts", old_line: 9 })).toEqual({
            path: "b.ts",
            oldPath: "old/b.ts",
            side: "deletions",
            line: 9,
            startLine: undefined,
        });
        expect(
            gitlabPosition({
                position_type: "text",
                new_path: "a.ts",
                new_line: 12,
                line_range: { start: { new_line: 10 }, end: { new_line: 12 } },
            })
        ).toMatchObject({ side: "additions", line: 12, startLine: 10 });
        expect(gitlabPosition({ position_type: "image", new_path: "logo.png" })).toBeNull();
    });

    test("threads: outdated by head sha, system and general notes skipped, drafts merged as isDraft", () => {
        const note = (id: number, over: Record<string, unknown> = {}) => ({
            id,
            body: `note ${id}`,
            created_at: "2026-01-01T00:00:00Z",
            resolvable: true,
            resolved: false,
            author: { username: "alice", name: "Alice Example", avatar_url: "https://example.com/a.png" },
            ...over,
        });
        const threads = gitlabThreads({
            discussions: [
                {
                    id: "d-current",
                    notes: [
                        note(1, {
                            position: { position_type: "text", new_path: "a.ts", new_line: 4, head_sha: "HEAD" },
                        }),
                        note(2, { system: true }),
                        note(3, { author: { username: "bob", name: "Bob Example" } }),
                    ],
                },
                {
                    id: "d-old",
                    notes: [
                        note(4, {
                            position: { position_type: "text", new_path: "a.ts", old_line: 2, head_sha: "OLD" },
                        }),
                    ],
                },
                { id: "d-general", notes: [note(5)] },
            ],
            drafts: [
                { id: 50, note: "my reply", discussion_id: "d-current" },
                { id: 51, note: "new line", position: { position_type: "text", new_path: "b.ts", new_line: 7 } },
                { id: 52, note: "top level" },
            ],
            me: { username: "bob", name: "Bob Example" },
            pr: glPr,
            draftedAt: () => "2026-01-03T00:00:00Z",
        });

        expect(threads.map((thread) => thread.id)).toEqual(["d-current", "d-old", "draft-51"]);
        expect(threads[0]).toMatchObject({ outdated: false, side: "additions", line: 4, resolvable: true });
        expect(threads[0].comments.map((comment) => [comment.id, comment.isDraft])).toEqual([
            ["1", false],
            ["3", false],
            ["50", true],
        ]);
        expect(threads[0].comments[0].author).toEqual({
            name: "Alice Example",
            username: "alice",
            avatarUrl: "https://example.com/a.png",
            role: "author",
        });
        expect(threads[1]).toMatchObject({ outdated: true, side: "deletions", line: 2, commitSha: "OLD" });
        expect(threads[2]).toMatchObject({ path: "b.ts", line: 7, resolvable: false });
        expect(threads[2].comments[0]).toMatchObject({ isDraft: true, bodyMarkdown: "new line" });
        expect(threads[0].comments.map((comment) => comment.url)).toEqual([
            "https://gitlab.example.com/group/app/-/merge_requests/7#note_1",
            "https://gitlab.example.com/group/app/-/merge_requests/7#note_3",
            undefined,
        ]);
    });
});

// ─── GitHub verbs ─────────────────────────────────────────────────────────────

const TRICKY_BODY = `She said "don't" — and \`$HOME\` stays literal.\n\nSecond paragraph with 'quotes' and \\backslash.\n`;

/** Checked in order: a longer mutation name comes before the shorter one it contains. */
const GQL_OPS = [
    "submitPullRequestReview",
    "addPullRequestReviewThreadReply",
    "addPullRequestReviewThread",
    "addPullRequestReview",
    "updatePullRequestReviewComment",
    "deletePullRequestReviewComment",
    "unresolveReviewThread",
    "resolveReviewThread",
    "reviewThreads",
    "node(id",
    "viewer",
];

interface GqlCall {
    op: string;
    vars: Record<string, unknown>;
}

/**
 * A GitHub client that answers every read and draft write. 🛑 Unless `allowPublish`, the two
 * mutations that publish a review THROW, so any path that reaches them fails loudly.
 */
function fakeGithub(
    options: {
        pending?: boolean;
        commentState?: string;
        allowPublish?: boolean;
        allowComment?: boolean;
        commentPr?: number;
    } = {}
) {
    const calls: GqlCall[] = [];
    const client: ReviewCommentClient = {
        async graphql<T>(query: string, vars: Record<string, unknown>): Promise<T> {
            const op = GQL_OPS.find((name) => query.includes(name)) ?? "?";
            calls.push({ op, vars });

            const publishes = op === "submitPullRequestReview" || (op === "addPullRequestReview" && vars.event);

            if (publishes && !options.allowPublish) {
                throw new Error(`🛑 ${op} reached outside publish`);
            }

            const pull = {
                id: "PR_1",
                headRefOid: "head7",
                reviews: {
                    nodes: options.pending
                        ? [{ id: "REV_mine", author: { login: "bob" }, comments: { totalCount: 3 } }]
                        : [],
                },
            };
            const answers: Record<string, unknown> = {
                viewer: { viewer: { login: "bob" }, repository: { pullRequest: pull } },
                reviewThreads: {
                    viewer: { login: "bob" },
                    repository: {
                        pullRequest: {
                            reviewThreads: {
                                pageInfo: { hasNextPage: false, endCursor: null },
                                nodes: [
                                    ghThread(),
                                    ghThread({ id: "PRRT_2", comments: { nodes: [ghComment({ state: "PENDING" })] } }),
                                ],
                            },
                        },
                    },
                },
                addPullRequestReview: { addPullRequestReview: { pullRequestReview: { id: "REV_new", url: "u" } } },
                addPullRequestReviewThread: {
                    addPullRequestReviewThread: {
                        thread: { id: "PRRT_9", comments: { nodes: [{ id: "C_9", url: "u9" }] } },
                    },
                },
                addPullRequestReviewThreadReply: {
                    addPullRequestReviewThreadReply: { comment: { id: "C_8", url: "u8" } },
                },
                "node(id": {
                    node: {
                        id: vars.id,
                        state: options.commentState ?? "PENDING",
                        // A reply first checks that its thread belongs to this PR.
                        pullRequest: {
                            number: options.commentPr ?? ghPr.number,
                            repository: { nameWithOwner: ghPr.project },
                        },
                    },
                },
                updatePullRequestReviewComment: {
                    updatePullRequestReviewComment: { pullRequestReviewComment: { id: vars.id } },
                },
                deletePullRequestReviewComment: { deletePullRequestReviewComment: { clientMutationId: null } },
                resolveReviewThread: { resolveReviewThread: { thread: { id: vars.threadId, isResolved: true } } },
                unresolveReviewThread: { unresolveReviewThread: { thread: { id: vars.threadId, isResolved: false } } },
                submitPullRequestReview: {
                    submitPullRequestReview: {
                        pullRequestReview: {
                            id: "REV_mine",
                            url: "https://example.com/r",
                            comments: {
                                nodes: [{ id: "C_1" }, { id: "C_2" }, { id: "C_3" }],
                                pageInfo: { hasNextPage: false, endCursor: null },
                            },
                        },
                    },
                },
            };
            return answers[op] as T;
        },
        async createReviewComment(input) {
            calls.push({ op: "createReviewComment", vars: { ...input } });

            if (!options.allowComment) {
                throw new Error("a draft verb must not create a published review comment");
            }

            return { id: 91, html_url: "https://example.com/c91" };
        },
    };
    return { client, calls, backend: githubBackend({ pr: ghPr, client }) };
}

describe("GitHub verbs", () => {
    test("threads counts my pending comments as drafts", async () => {
        const { backend } = fakeGithub();
        const result = await backend.threads();
        expect(result.viewer).toBe("bob");
        expect(result.threads.map((thread) => thread.id)).toEqual(["PRRT_1", "PRRT_2"]);
        expect(result.draftCount).toBe(1);
    });

    test("reply: published or as a draft; the body survives quotes, newlines and backslashes", async () => {
        const now = fakeGithub();
        expect(await now.backend.reply({ threadId: "PRRT_1", body: TRICKY_BODY, draft: false })).toEqual({
            threadId: "PRRT_1",
            commentId: "C_8",
            isDraft: false,
            url: "u8",
        });
        const reply = now.calls.find((call) => call.op === "addPullRequestReviewThreadReply");
        expect(reply?.vars).toEqual({ threadId: "PRRT_1", body: TRICKY_BODY.trim(), reviewId: null });

        const drafted = fakeGithub({ pending: true });
        await drafted.backend.reply({ threadId: "PRRT_1", body: TRICKY_BODY, draft: true });
        expect(drafted.calls.find((call) => call.op === "addPullRequestReviewThreadReply")?.vars.reviewId).toBe(
            "REV_mine"
        );
    });

    test("draft add: a multi-line comment on the old side goes into the pending review", async () => {
        const { backend, calls } = fakeGithub();
        const added = await backend.draftAdd({
            path: "src/a.ts",
            side: "deletions",
            line: 8,
            startLine: 5,
            body: TRICKY_BODY,
        });
        expect(added).toEqual({ draftId: "C_9", threadId: "PRRT_9" });
        expect(calls.find((call) => call.op === "addPullRequestReviewThread")?.vars).toMatchObject({
            reviewId: "REV_new",
            path: "src/a.ts",
            line: 8,
            side: "LEFT",
            startLine: 5,
            startSide: "LEFT",
            body: TRICKY_BODY.trim(),
        });
    });

    test("comment: a new range comment on the old side is published alone, with its side and range", async () => {
        const { backend, calls } = fakeGithub({ pending: true, allowComment: true });
        expect(
            await backend.comment({ path: "src/a.ts", side: "deletions", line: 8, startLine: 5, body: TRICKY_BODY })
        ).toEqual({ published: true, commentId: "91", url: "https://example.com/c91" });
        expect(calls.find((call) => call.op === "createReviewComment")?.vars).toMatchObject({
            path: "src/a.ts",
            line: 8,
            side: "LEFT",
            start_line: 5,
            start_side: "LEFT",
            commit_id: "head7",
            body: TRICKY_BODY.trim(),
        });
        expect(calls.some((call) => call.op === "addPullRequestReviewThread")).toBe(false);
    });

    test("draft update and delete refuse a pending comment owned by another PR before mutation", async () => {
        const other = fakeGithub({ commentPr: ghPr.number + 1 });
        await expect(other.backend.draftUpdate({ draftId: "C_other", body: "edited" })).rejects.toThrow(
            "selected pull request"
        );
        await expect(other.backend.draftDelete("C_other")).rejects.toThrow("selected pull request");
        expect(other.calls.map((call) => call.op)).toEqual(["node(id", "node(id"]);
    });

    test("unsupported GitHub review hosts are rejected before selecting credentials", () => {
        expect(() => defaultReviewCommentClient({ host: "git.example.com" })).toThrow("no request was sent");
    });

    test("draft update and delete change pending comments only; a published comment is refused", async () => {
        const pending = fakeGithub();
        expect(await pending.backend.draftUpdate({ draftId: "C_9", body: TRICKY_BODY })).toEqual({ draftId: "C_9" });
        expect(pending.calls.find((call) => call.op === "updatePullRequestReviewComment")?.vars).toEqual({
            id: "C_9",
            body: TRICKY_BODY,
        });
        expect(await pending.backend.draftDelete("C_9")).toEqual({ draftId: "C_9", deleted: true });

        const published = fakeGithub({ commentState: "SUBMITTED" });
        await expect(published.backend.draftUpdate({ draftId: "C_1", body: "x" })).rejects.toThrow("already published");
        await expect(published.backend.draftDelete("C_1")).rejects.toThrow("already published");
        expect(published.calls.map((call) => call.op)).toEqual(["node(id", "node(id"]);
    });

    test("resolve and unresolve", async () => {
        const { backend, calls } = fakeGithub();
        expect(await backend.resolve({ threadId: "PRRT_1", resolved: true })).toEqual({
            threadId: "PRRT_1",
            resolved: true,
        });
        expect(await backend.resolve({ threadId: "PRRT_1", resolved: false })).toEqual({
            threadId: "PRRT_1",
            resolved: false,
        });
        expect(calls.map((call) => call.op)).toEqual(["resolveReviewThread", "unresolveReviewThread"]);
    });

    test("publish submits my pending review as COMMENT by default, or with the given event", async () => {
        const { backend, calls } = fakeGithub({ pending: true, allowPublish: true });
        expect(await backend.publish({ event: "COMMENT" })).toMatchObject({
            event: "COMMENT",
            published: 3,
            submittedIds: ["C_1", "C_2", "C_3"],
            pr: { provider: "github", host: ghPr.host, project: ghPr.project, number: ghPr.number },
        });
        await backend.publish({ event: "REQUEST_CHANGES", body: "Needs tests." });
        const submits = calls.filter((call) => call.op === "submitPullRequestReview").map((call) => call.vars);
        expect(submits).toEqual([
            { reviewId: "REV_mine", event: "COMMENT", body: null },
            { reviewId: "REV_mine", event: "REQUEST_CHANGES", body: "Needs tests." },
        ]);

        const empty = fakeGithub({ allowPublish: true });
        await expect(empty.backend.publish({ event: "COMMENT" })).rejects.toThrow("no pending drafts");
    });
});

// ─── GitLab verbs (a fake GitLab over HTTP, through the real client) ──────────

interface GitLabCall {
    method: string;
    path: string;
    body: unknown;
}

const GITLAB_DIFF = [
    "@@ -1,4 +1,5 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
    " const d = 5;",
    " const e = 6;",
].join("\n");

/**
 * A fake GitLab that answers the reads and draft writes `tools hub pr` makes. 🛑 Unless
 * `allowPublish`, bulk publish and approve answer 500 and are recorded, so a leak fails the test.
 */
async function withFakeGitLab(
    options: { allowPublish?: boolean; drafts?: unknown[]; failSinglePublish?: boolean; failApproval?: boolean },
    run: (backend: PrBackend, calls: GitLabCall[]) => Promise<void>
): Promise<void> {
    const calls: GitLabCall[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            const url = new URL(request.url);
            const path = url.pathname.replace("/api/v4/projects/group%2Fapp/merge_requests/7", "");
            const text = await request.text();
            calls.push({ method: request.method, path, body: text ? SafeJSON.parse(text, { strict: true }) : null });

            if (/bulk_publish$|\/approve$/.test(path) && !options.allowPublish) {
                return new Response("🛑 publish reached outside publish", { status: 500 });
            }

            if (path.endsWith("/approve") && options.failApproval) {
                return new Response("approval refused", { status: 403 });
            }

            if (/^\/draft_notes\/\d+\/publish$/.test(path) && options.failSinglePublish) {
                return new Response("publish refused", { status: 403 });
            }

            if (request.method === "GET") {
                const reads: Record<string, unknown> = {
                    "/api/v4/user": { username: "bob", name: "Bob Example" },
                    "/discussions": [],
                    "/draft_notes": options.drafts ?? [],
                    "/diffs": [{ old_path: "src/a.ts", new_path: "src/a.ts", diff: GITLAB_DIFF }],
                    "": { diff_refs: { base_sha: "B", start_sha: "S", head_sha: "HEAD" } },
                };
                return Response.json(reads[path] ?? []);
            }

            if (request.method === "POST" && path === "/draft_notes") {
                const position = (SafeJSON.parse(text, { strict: true }) as { position?: unknown }).position;
                return Response.json({ id: 60, discussion_id: null, position: position ?? null });
            }

            if (request.method === "POST" && path.endsWith("/notes")) {
                return Response.json({ id: 70 });
            }

            if (request.method === "DELETE") {
                return new Response(null, { status: 204 });
            }

            return Response.json({});
        },
    });

    try {
        const api = { host: `http://localhost:${server.port}`, token: "t", project: "group/app" };
        await run(gitlabBackend({ pr: glPr, api }), calls);
    } finally {
        server.stop(true);
    }
}

const writes = (calls: GitLabCall[]) => calls.filter((call) => call.method !== "GET");

describe("GitLab verbs", () => {
    test("reply as a draft or at once; the body survives intact", async () => {
        await withFakeGitLab({}, async (backend, calls) => {
            expect(await backend.reply({ threadId: "d1", body: TRICKY_BODY, draft: true })).toEqual({
                threadId: "d1",
                commentId: "60",
                isDraft: true,
            });
            expect(await backend.reply({ threadId: "d1", body: TRICKY_BODY, draft: false })).toEqual({
                threadId: "d1",
                commentId: "70",
                isDraft: false,
            });
            expect(writes(calls)).toEqual([
                {
                    method: "POST",
                    path: "/draft_notes",
                    body: { note: TRICKY_BODY, in_reply_to_discussion_id: "d1" },
                },
                { method: "POST", path: "/discussions/d1/notes", body: { body: TRICKY_BODY } },
            ]);
        });
    });

    test("draft add: a context line carries both numbers; a range carries GitLab line codes", async () => {
        await withFakeGitLab({}, async (backend, calls) => {
            expect(await backend.draftAdd({ path: "src/a.ts", side: "additions", line: 4, body: "x" })).toEqual({
                draftId: "60",
                threadId: "draft-60",
            });
            await backend.draftAdd({ path: "src/a.ts", side: "additions", line: 3, startLine: 2, body: "y" });
            await backend.draftAdd({ path: "src/a.ts", side: "deletions", line: 2, body: "z" });

            const sha = createHash("sha1").update("src/a.ts").digest("hex");
            const positions = writes(calls).map(
                (call) => (call.body as { position: Record<string, unknown> }).position
            );
            expect(positions[0]).toMatchObject({
                base_sha: "B",
                head_sha: "HEAD",
                position_type: "text",
                new_path: "src/a.ts",
                old_line: 3,
                new_line: 4,
            });
            expect(positions[1]).toMatchObject({
                old_line: null,
                new_line: 3,
                line_range: {
                    start: { line_code: `${sha}_3_2`, type: "new", old_line: null, new_line: 2 },
                    end: { line_code: `${sha}_3_3`, type: "new", old_line: null, new_line: 3 },
                },
            });
            expect(positions[2]).toMatchObject({ old_line: 2, new_line: null });

            await expect(
                backend.draftAdd({ path: "src/a.ts", side: "additions", line: 40, body: "x" })
            ).rejects.toThrow("not in the MR diff");
            await expect(backend.draftAdd({ path: "nope.ts", side: "additions", line: 1, body: "x" })).rejects.toThrow(
                "not changed"
            );
        });
    });

    test("comment: an old-side line is drafted at its position, then only that draft is published", async () => {
        await withFakeGitLab({}, async (backend, calls) => {
            expect(await backend.comment({ path: "src/a.ts", side: "deletions", line: 2, body: TRICKY_BODY })).toEqual({
                published: true,
            });
            expect(writes(calls).map((call) => `${call.method} ${call.path}`)).toEqual([
                "POST /draft_notes",
                "PUT /draft_notes/60/publish",
            ]);
            expect((writes(calls)[0].body as { position: unknown }).position).toMatchObject({
                old_line: 2,
                new_line: null,
            });
        });

        await withFakeGitLab({ failSinglePublish: true }, async (backend, calls) => {
            await expect(backend.comment({ path: "src/a.ts", side: "additions", line: 4, body: "x" })).rejects.toThrow(
                "the draft was deleted again"
            );
            expect(writes(calls).map((call) => `${call.method} ${call.path}`)).toEqual([
                "POST /draft_notes",
                "PUT /draft_notes/60/publish",
                "DELETE /draft_notes/60",
            ]);
        });
    });

    test("draft update, delete, resolve and unresolve", async () => {
        await withFakeGitLab({}, async (backend, calls) => {
            await backend.draftUpdate({ draftId: "60", body: TRICKY_BODY });
            await backend.draftDelete("60");
            await backend.resolve({ threadId: "d1", resolved: true });
            await backend.resolve({ threadId: "d1", resolved: false });
            expect(writes(calls)).toEqual([
                { method: "PUT", path: "/draft_notes/60", body: { note: TRICKY_BODY } },
                { method: "DELETE", path: "/draft_notes/60", body: null },
                { method: "PUT", path: "/discussions/d1", body: { resolved: true } },
                { method: "PUT", path: "/discussions/d1", body: { resolved: false } },
            ]);
            await expect(backend.resolve({ threadId: "draft-60", resolved: true })).rejects.toThrow("draft thread");
            await expect(backend.draftDelete("abc")).rejects.toThrow("positive number");
        });
    });

    test("an approval failure preserves confirmed draft publication and identities", async () => {
        await withFakeGitLab(
            { allowPublish: true, failApproval: true, drafts: [{ id: 60, note: "x" }] },
            async (backend) => {
                const result = await backend.publish({ event: "APPROVE" });
                expect(result.submittedIds).toEqual(["60"]);
                expect(result.published).toBe(1);
                expect(result.warning).toContain("approval failed");
                expect(result.pr?.number).toBe(glPr.number);
            }
        );
    });

    test("publish bulk-publishes my drafts; approve also approves; request-changes is refused before any call", async () => {
        await withFakeGitLab({ allowPublish: true, drafts: [{ id: 60, note: "x" }] }, async (backend, calls) => {
            expect(await backend.publish({ event: "COMMENT" })).toMatchObject({
                event: "COMMENT",
                published: 1,
                submittedIds: ["60"],
            });
            await backend.publish({ event: "APPROVE" });
            expect(writes(calls).map((call) => call.path)).toEqual([
                "/draft_notes/bulk_publish",
                "/draft_notes/bulk_publish",
                "/approve",
            ]);

            const before = calls.length;
            await expect(backend.publish({ event: "REQUEST_CHANGES" })).rejects.toThrow("no request-changes");
            expect(calls.length).toBe(before);
        });
    });
});

// ─── only publish publishes ───────────────────────────────────────────────────

/** Every verb except `publish`, with inputs each backend accepts. */
async function everyNonPublishVerb(backend: PrBackend): Promise<void> {
    await backend.threads();
    await backend.reply({ threadId: "d1", body: "r", draft: true });
    await backend.reply({ threadId: "d1", body: "r", draft: false });
    await backend.draftAdd({ path: "src/a.ts", side: "additions", line: 4, body: "d" });
    await backend.comment({ path: "src/a.ts", side: "additions", line: 4, body: "c" });
    await backend.draftUpdate({ draftId: "60", body: "u" });
    await backend.draftDelete("60");
    await backend.resolve({ threadId: "d1", resolved: true });
    await backend.resolve({ threadId: "d1", resolved: false });
}

describe("only publish publishes", () => {
    test("GitHub: no other verb reaches submitPullRequestReview or a submitted addPullRequestReview", async () => {
        const { backend, calls } = fakeGithub({ allowComment: true });
        await everyNonPublishVerb(backend);
        expect(calls.some((call) => call.op === "submitPullRequestReview")).toBe(false);
        expect(calls.some((call) => call.op === "addPullRequestReview" && call.vars.event)).toBe(false);

        // Positive control: the same fake does throw when publish runs.
        const guarded = fakeGithub({ pending: true });
        await expect(guarded.backend.publish({ event: "COMMENT" })).rejects.toThrow("reached outside publish");
    });

    test("GitLab: no other verb reaches bulk_publish or approve", async () => {
        await withFakeGitLab({}, async (backend, calls) => {
            await everyNonPublishVerb(backend);
            expect(calls.filter((call) => /bulk_publish|approve/.test(call.path))).toEqual([]);
        });

        await withFakeGitLab({ drafts: [{ id: 60 }] }, async (backend, calls) => {
            await expect(backend.publish({ event: "COMMENT" })).rejects.toThrow("bulk publish failed");
            expect(calls.filter((call) => /bulk_publish/.test(call.path))).toHaveLength(1);
        });
    });

    test("the CLI calls backend.publish from the publish command only", () => {
        const source = readFileSync(join(import.meta.dir, "..", "..", "cli.ts"), "utf8");
        const calls = [...source.matchAll(/\.publish\(/g)].map((match) => match.index ?? 0);
        const publishCommand = source.indexOf('pr.command("publish")');
        expect(calls).toHaveLength(1);
        expect(calls[0]).toBeGreaterThan(publishCommand);
    });
});

// ─── cache ────────────────────────────────────────────────────────────────────

describe("prThreads cache", () => {
    test("explicit reads share one resolution, partition accounts, and refresh on demand or invalidation", async () => {
        for (const base of [ghPr, { ...glPr, url: "https://gitlab.example.com/gitlab/group/app/-/merge_requests/7" }]) {
            const storage = new Storage(`hub-pr-explicit-${randomUUID()}`);
            let resolutions = 0;
            let threads = 0;
            let viewer = "fixture-work";
            let headSha = "head-one";
            const backend = fakeGithub().backend;
            const options = {
                repo: "/invented/app",
                pr: base.url,
                maxCacheAgeSeconds: 30,
                storage,
                identityFor: async () => viewer,
                resolve: async () => {
                    resolutions++;
                    return { ...base, headSha };
                },
                makeBackend: async () => ({
                    ...backend,
                    threads: async () => {
                        threads++;
                        return { threads: [], draftCount: 0, viewer };
                    },
                }),
            };
            const concurrent = await Promise.all(Array.from({ length: 10 }, () => readPrThreads(options)));
            expect(concurrent.every((result) => result.pr.headSha === "head-one")).toBe(true);
            expect([resolutions, threads]).toEqual([1, 1]);
            const warm = await Promise.all(Array.from({ length: 10 }, () => readPrThreads(options)));
            expect(warm.every((result) => result.cached)).toBe(true);
            expect([resolutions, threads]).toEqual([1, 1]);

            viewer = "fixture-personal";
            expect((await readPrThreads(options)).viewer).toBe(viewer);
            expect([resolutions, threads]).toEqual([2, 2]);
            headSha = "head-two";
            expect((await readPrThreads({ ...options, maxCacheAgeSeconds: 0 })).pr.headSha).toBe(headSha);
            expect([resolutions, threads]).toEqual([3, 3]);
            await forgetThreads({ pr: base, storage, cacheIdentity: viewer });
            expect((await readPrThreads(options)).cached).toBe(false);
            expect([resolutions, threads]).toEqual([4, 4]);

            await readPrThreads({ ...options, pr: undefined });
            await readPrThreads({ ...options, pr: undefined });
            expect(resolutions).toBe(6);
            expect(threads).toBe(5);
            headSha = "branch-moved";
            expect((await readPrThreads({ ...options, pr: undefined })).pr.headSha).toBe(headSha);
            expect([resolutions, threads]).toEqual([7, 6]);

            // A URL typed with another host case and a tab suffix shares the key the write drops.
            const host = new URL(base.url).host;
            const typed = {
                ...options,
                pr: `${base.url.replace(host, host.toUpperCase())}/${base.provider === "github" ? "files" : "diffs"}`,
            };
            await readPrThreads(typed);
            expect((await readPrThreads(typed)).cached).toBe(true);
            await forgetThreads({ pr: base, storage, cacheIdentity: viewer });
            expect((await readPrThreads(typed)).cached).toBe(false);
        }
    });

    test("30 s cache per PR, bypassed by a max age of 0, dropped by forgetThreads and by a new head", async () => {
        let reads = 0;
        const unused = async (): Promise<never> => {
            throw new Error("only threads is read here");
        };
        const full: PrBackend = {
            async threads() {
                reads++;
                return { threads: [], draftCount: 0, viewer: "bob" };
            },
            reply: unused,
            draftAdd: unused,
            comment: unused,
            draftUpdate: unused,
            draftDelete: unused,
            resolve: unused,
            publish: unused,
            versions: unused,
        };
        const storage = new Storage("hub-pr-test");
        await forgetThreads({ pr: ghPr, storage });

        expect((await prThreads({ pr: ghPr, backend: full, storage })).cached).toBe(false);
        expect((await prThreads({ pr: ghPr, backend: full, storage })).cached).toBe(true);
        expect(reads).toBe(1);

        expect((await prThreads({ pr: ghPr, backend: full, storage, maxCacheAgeSeconds: 0 })).cached).toBe(false);
        expect((await prThreads({ pr: { ...ghPr, headSha: "newer" }, backend: full, storage })).cached).toBe(false);
        await forgetThreads({ pr: ghPr, storage });
        expect((await prThreads({ pr: ghPr, backend: full, storage })).cached).toBe(false);
        expect(reads).toBe(4);
    });
});

// ─── the review window's argv ─────────────────────────────────────────────────

describe("the review window's argv", () => {
    // window-argv.json is what Swift's PRCommand builds (PRThreadsTests pins that); here the real CLI
    // must parse each one. A folder that is no git checkout makes every verb stop at "no PR" before
    // any host call, so nothing is posted and nothing is sent.
    test("the CLI parses every argv the window builds and answers with {error, code}", async () => {
        const fixture = SafeJSON.parse(readFileSync(join(import.meta.dir, "window-argv.json"), "utf8"), {
            strict: true,
        }) as { argv: Record<string, string[]>; answers: Record<string, { code: string; error?: string }> };
        const scratch = mkdtempSync(join(tmpdir(), "hub-pr-argv-"));
        const bodyFile = join(scratch, "b.md");
        writeFileSync(bodyFile, "probe\n");
        const entry = join(import.meta.dir, "..", "..", "index.ts");

        const answers = await Promise.all(
            Object.entries(fixture.argv).map(async ([name, argv]) => {
                expect(argv.slice(0, 2)).toEqual(["hub", "pr"]);
                const args = argv
                    .slice(1)
                    .map((arg) => (arg === "/tmp/b.md" ? bodyFile : arg.replace("/work/shop", scratch)));
                const child = Bun.spawn(["bun", entry, ...args], {
                    cwd: scratch,
                    env: process.env,
                    stdout: "pipe",
                    stderr: "pipe",
                });
                const [stdout, stderr, code] = await Promise.all([
                    new Response(child.stdout).text(),
                    new Response(child.stderr).text(),
                    child.exited,
                ]);
                return { name, stdout, stderr, code };
            })
        );

        for (const { name, stdout, stderr, code } of answers) {
            expect({ name, unknownOption: /unknown option|unknown command|missing required/.test(stderr) }).toEqual({
                name,
                unknownOption: false,
            });
            expect({ name, code, answer: SafeJSON.parse(stdout, { strict: true }) }).toMatchObject({
                name,
                code: 1,
                answer: fixture.answers[name] ?? { code: "no-pr", error: "not a git checkout" },
            });
        }
    });
});

// ─── draft dates ──────────────────────────────────────────────────────────────

describe("GitLab draft dates", () => {
    const mr = "https://gitlab.example.com/acme/web/-/merge_requests/7";
    const first = new Date("2026-01-03T10:00:00Z");
    const later = new Date("2026-01-03T11:30:00Z");

    test("a draft keeps the time it was first seen; a new one gets now; a gone one is dropped", () => {
        const seen = stampDraftDates({ dates: {}, mr, draftIds: ["50", "51"], now: first });
        expect(seen.changed).toBe(true);

        const again = stampDraftDates({ dates: seen.dates, mr, draftIds: ["50", "51"], now: later });
        expect(again.changed).toBe(false);
        expect(again.byId.get("50")).toBe(first.toISOString());

        const next = stampDraftDates({ dates: again.dates, mr, draftIds: ["51", "52"], now: later });
        expect(next.changed).toBe(true);
        expect(next.dates[mr]).toEqual({ "51": first.toISOString(), "52": later.toISOString() });

        const empty = stampDraftDates({ dates: { ...next.dates, other: { "9": "x" } }, mr, draftIds: [], now: later });
        expect(empty.dates).toEqual({ other: { "9": "x" } });
    });

    test("concurrent MR reads preserve both dates and their first observation", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "draft-dates-")), "dates.json");
        const other = "https://gitlab.example.com/acme/web/-/merge_requests/8";
        await Promise.all([
            draftDatesFor({ mr, draftIds: ["50"], now: first, file }),
            draftDatesFor({ mr: other, draftIds: ["60"], now: first, file }),
        ]);
        const stored = SafeJSON.parse(readFileSync(file, "utf8"));
        expect(stored).toEqual({ [mr]: { "50": first.toISOString() }, [other]: { "60": first.toISOString() } });
        const dates = await draftDatesFor({ mr, draftIds: ["50"], now: later, file });
        expect(dates.get("50")).toBe(first.toISOString());
    });

    test.each(["null", "[]", '{"other":"unreadable"}', '{"other":{"9":123}}'])(
        "a malformed saved shape is left byte-identical while drafts still display",
        async (before) => {
            const file = join(mkdtempSync(join(tmpdir(), "draft-dates-shape-")), "dates.json");
            writeFileSync(file, before);

            const dates = await draftDatesFor({ mr, draftIds: ["50"], now: later, file });

            expect(dates.get("50")).toBe(later.toISOString());
            expect(readFileSync(file, "utf8")).toBe(before);
        }
    );

    test("a bad date in another MR refuses a rewrite but keeps known dates in the display fallback", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "draft-dates-partial-")), "dates.json");
        const before = SafeJSON.stringify({ [mr]: { "50": first.toISOString() }, other: { "9": 123 } });
        writeFileSync(file, before);

        const dates = await draftDatesFor({ mr, draftIds: ["50", "51"], now: later, file });

        expect(dates.get("50")).toBe(first.toISOString());
        expect(dates.get("51")).toBe(later.toISOString());
        expect(readFileSync(file, "utf8")).toBe(before);
    });

    test("the dates survive between reads through the file, and a broken file dates drafts now", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "draft-dates-")), "dates.json");
        await draftDatesFor({ mr, draftIds: ["50"], now: first, file });
        const read = await draftDatesFor({ mr, draftIds: ["50"], now: later, file });
        expect(read.get("50")).toBe(first.toISOString());

        writeFileSync(file, "{ not json");
        const broken = await draftDatesFor({ mr, draftIds: ["50"], now: later, file });
        expect(broken.get("50")).toBe(later.toISOString());
        expect(readFileSync(file, "utf8")).toBe("{ not json");
    });
});

// ─── versions ─────────────────────────────────────────────────────────────────

describe("PR versions", () => {
    test("GitLab: newest first, the pusher from the nearest 'added N commits' note, commits per version", () => {
        const versions = gitlabVersions({
            versions: [
                { id: 12, head_commit_sha: "new", base_commit_sha: "base2", created_at: "2026-10-07T15:53:12Z" },
                { id: 11, head_commit_sha: "old", base_commit_sha: "base1", created_at: "2026-10-02T03:07:20Z" },
                { id: 10, head_commit_sha: null, created_at: "2026-10-01T00:00:00Z" },
            ],
            notes: [
                {
                    id: 1,
                    system: true,
                    body: "added 6 commits\n\n<ul><li>…</li></ul>",
                    created_at: "2026-10-07T15:53:40Z",
                    author: { username: "alice", name: "Alice Example", avatar_url: "https://example.com/a.png" },
                },
                {
                    id: 2,
                    system: true,
                    body: "changed the description",
                    created_at: "2026-10-07T15:53:13Z",
                    author: { username: "bob" },
                },
                {
                    id: 3,
                    system: false,
                    body: "added 2 commits, said a human",
                    created_at: "2026-10-02T03:07:21Z",
                    author: { username: "eve" },
                },
            ],
            commits: new Map([[12, [{ id: "c2", title: "second", author_name: "Alice Example" }]]]),
            pr: glPr,
        });

        expect(versions.map((version) => version.headSha)).toEqual(["new", "old"]);
        expect(versions[0]).toMatchObject({
            id: "12",
            baseSha: "base2",
            pushedBy: { username: "alice", avatarUrl: "https://example.com/a.png" },
        });
        expect(versions[0].commits).toEqual([{ sha: "c2", title: "second", author: "Alice Example" }]);
        // A human note that happens to say "added" is not a push; no system note near it: nobody.
        expect(versions[1].pushedBy).toBeNull();
        expect(versions[1].commits).toEqual([]);
    });

    test("GitHub: the head, then each force push's after-commit, then the oldest before-commit", () => {
        const versions = githubVersions({
            headSha: "h3",
            pushes: [
                {
                    createdAt: "2026-10-01T10:00:00Z",
                    actor: { login: "alice", name: "Alice" },
                    beforeCommit: { oid: "h0" },
                    afterCommit: { oid: "h1" },
                },
                {
                    createdAt: "2026-10-02T10:00:00Z",
                    actor: { login: "bob" },
                    beforeCommit: { oid: "h1b" },
                    afterCommit: { oid: "h2" },
                },
            ],
        });

        expect(versions.map((version) => version.headSha)).toEqual(["h3", "h2", "h1", "h0"]);
        expect(versions[1].pushedBy).toMatchObject({ username: "bob", name: "bob" });
        expect(versions.every((version) => version.baseSha === null)).toBe(true);
        expect(githubVersions({ headSha: "h9", pushes: [] }).map((version) => version.id)).toEqual(["head"]);
    });
});

// ─── project refs ─────────────────────────────────────────────────────────────

describe("resolveHubPrRef", () => {
    const checkout = (root: string, host: string, path: string, isMain = true): LocalCheckout => ({
        root,
        commonDir: `${root}/.git`,
        branch: "main",
        isMain,
        remoteUrl: `https://${host}/${path}.git`,
        project: { host, path },
    });
    const source = async () => ({
        roots: ["/work"],
        checkouts: [
            checkout("/work/app-wt", "git.example.com", "group/sub/app", false),
            checkout("/work/app", "git.example.com", "group/sub/app"),
            checkout("/work/web", "github.com", "acme/web"),
            checkout("/work/one/tool", "github.com", "acme/tool"),
            checkout("/work/two/tool", "git.example.com", "team/tool"),
        ],
    });

    test("a checkout's folder name finds it when no project is named so; a name with a slash or two folders do not", async () => {
        const renamed = async () => ({
            roots: ["/work"],
            checkouts: [
                checkout("/work/Rewind", "github.com", "acme/rewinder"),
                checkout("/work/one/kit", "github.com", "acme/kit-a"),
                checkout("/work/two/kit", "github.com", "acme/kit-b"),
            ],
        });

        expect(await projectCheckout("Rewind", { source: renamed })).toEqual({ root: "/work/Rewind" });
        expect(await projectCheckout("rewind", { source: renamed })).toEqual({ root: "/work/Rewind" });
        expect(await projectCheckout("acme/rewind", { source: renamed })).toEqual({
            problem: "no checkout of acme/rewind under the repo roots (/work)",
        });
        expect(await projectCheckout("kit", { source: renamed })).toEqual({
            problem: "kit names 2 projects (github.com/acme/kit-a, github.com/acme/kit-b); use the whole path",
        });
        // A project's own name still wins over a folder of that name.
        expect(await projectCheckout("web", { source })).toEqual({ root: "/work/web" });
    });

    test("a GitLab project path with ! finds its main checkout, whatever the letter case or host prefix", async () => {
        expect(await resolveHubPrRef("group/sub/app!12", { source })).toEqual({ path: "/work/app", number: 12 });
        expect(await resolveHubPrRef("Group/Sub/App!12", { source })).toEqual({ path: "/work/app", number: 12 });
        expect(await resolveHubPrRef("git.example.com/group/sub/app!12", { source })).toEqual({
            path: "/work/app",
            number: 12,
        });
        expect(await resolveHubPrRef("app#12", { source })).toEqual({ path: "/work/app", number: 12 });
    });

    test("a ! ref finds its checkout even when the current folder holds a folder of the same name", async () => {
        const here = process.cwd();
        const scratch = mkdtempSync(join(tmpdir(), "gt-project-ref-"));
        mkdirSync(join(scratch, "app"));
        process.chdir(scratch);

        try {
            expect(await resolveHubPrRef("app!12", { source })).toEqual({ path: "/work/app", number: 12 });
        } finally {
            process.chdir(here);
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    test("a checkout wins over the github.com guess, which stays for a project with none", async () => {
        expect(await resolveHubPrRef("acme/web#5", { source })).toEqual({ path: "/work/web", number: 5 });
        expect(await resolveHubPrRef("acme/other#5", { source })).toEqual({
            url: "https://github.com/acme/other/pull/5",
        });
    });

    test("an unknown merge request or a name of two projects is a problem that says why", async () => {
        const missing = await resolveHubPrRef("group/none!3", { source });
        expect("problem" in missing && missing.problem).toContain(
            "no checkout of group/none under the repo roots (/work)"
        );
        const twice = await resolveHubPrRef("tool!3", { source });
        expect("problem" in twice && twice.problem).toContain("names 2 projects");
    });

    test("of two clones of one project, the folder named like the project wins over the first by name", async () => {
        const clones = async () => ({
            roots: ["/work"],
            checkouts: [
                checkout("/work/aaa/site-v2", "github.com", "acme/site"),
                checkout("/work/site", "github.com", "acme/site"),
            ],
        });
        expect(await resolveHubPrRef("acme/site#4", { source: clones })).toEqual({ path: "/work/site", number: 4 });
    });

    test("a page URL opens the same clone a named ref does: the folder named like the project", async () => {
        const clones = async () => ({
            roots: ["/work"],
            checkouts: [
                checkout("/work/aaa/site-v2", "github.com", "acme/site"),
                checkout("/work/site", "github.com", "acme/site"),
            ],
        });
        expect(
            await localCheckoutOf(
                { kind: "github", host: "github.com", path: "acme/site", web: "https://github.com/acme/site" },
                clones
            )
        ).toBe("/work/site");
    });

    test("a folder written as a path takes ! as a folder, never as a project name", async () => {
        expect(await resolveHubPrRef("./app!12", { source })).toEqual({ path: "./app", number: 12 });
        expect(await resolveHubPrRef("~/work/app!12", { source })).toEqual({
            path: join(env.paths.getHome(), "work/app"),
            number: 12,
        });
        expect(await resolveHubPrRef("~/work/app#12", { source })).toEqual({
            path: join(env.paths.getHome(), "work/app"),
            number: 12,
        });
    });

    test("a failed checkout scan leaves owner/repo#42 a github.com PR and says why a project is missing", async () => {
        const broken = async (): Promise<{ roots: string[]; checkouts: LocalCheckout[] }> => {
            throw new Error("config unreadable");
        };
        expect(await resolveHubPrRef("acme/other#5", { source: broken })).toEqual({
            url: "https://github.com/acme/other/pull/5",
        });
        const missing = await resolveHubPrRef("group/none!3", { source: broken });
        expect("problem" in missing && missing.problem).toContain("no checkout of group/none");
    });

    test("a URL never scans the checkouts", async () => {
        const never = async () => {
            throw new Error("scanned");
        };
        expect(await resolveHubPrRef("https://github.com/acme/web/pull/5", { source: never })).toEqual({
            url: "https://github.com/acme/web/pull/5",
        });
    });
});

describe("resolveCommitLink", () => {
    const FULL = "c3e3ad8307c9a875bc8a93d90d3232184bb67f6a";
    const LATER = "4dbdd3869b00000000000000000000000000beef";
    const checkout = (root: string, host: string, path: string): LocalCheckout => ({
        root,
        commonDir: `${root}/.git`,
        branch: "main",
        isMain: true,
        remoteUrl: `git@${host}:${path}.git`,
        project: { host, path },
    });
    const source = async () => ({
        roots: ["/work"],
        checkouts: [
            checkout("/work/shop", "github.com", "acme/shop"),
            checkout("/work/app", "gitlab.example.com", "group/sub/app"),
        ],
    });
    const ghPr = (number: number, state: "open" | "closed", head: string, extra: Record<string, unknown> = {}) => ({
        number,
        title: `PR ${number}`,
        state,
        html_url: `https://github.com/acme/shop/pull/${number}`,
        head: { sha: head },
        base: { sha: "base000", ref: "main" },
        merged_at: null,
        merge_commit_sha: null,
        ...extra,
    });

    /**
     * A git and gh stand-in: `heads` are the PR heads the checkout has, `ancestors` the "older newer" pairs
     * `merge-base --is-ancestor` accepts, `missing` the shas the checkout lacks.
     */
    function fake({
        origin = "git@github.com:acme/shop.git",
        api,
        ancestors = [],
        missing = [],
    }: {
        origin?: string;
        api: { code: number; stdout?: string; stderr?: string };
        ancestors?: string[];
        missing?: string[];
    }): { runner: CommandRunner; asked: string[][] } {
        const asked: string[][] = [];
        const runner: CommandRunner = async (cmd) => {
            asked.push(cmd);
            const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
            const no = { code: 1, stdout: "", stderr: "" };

            if (cmd[0] !== "git") {
                return { stdout: "", stderr: "", ...api };
            }

            const [, , dir, verb, ...rest] = cmd;

            if (verb === "rev-parse" && rest[0] === "--show-toplevel") {
                return dir.startsWith("/work/") ? ok(dir.split("/").slice(0, 3).join("/")) : no;
            }

            if (verb === "remote") {
                return ok(origin);
            }

            if (verb === "rev-parse" || verb === "cat-file") {
                const sha = (rest.at(-1) ?? "").replace(/\^\{commit\}$/, "");
                const known = [FULL, LATER, "base000", "origin/main", "head58", "head71"];
                const match = known.find((candidate) => candidate.startsWith(sha) && sha.length >= 6);
                return match && !missing.includes(match) ? ok(verb === "cat-file" ? "" : match) : no;
            }

            if (verb === "merge-base") {
                return ancestors.includes(`${rest[1]} ${rest[2]}`) ? ok() : no;
            }

            if (verb === "rev-list") {
                return ok(rest.at(-1)?.endsWith("head71") ? "2" : "40");
            }

            return no;
        };
        return { runner, asked };
    }

    test("the PR that holds the commit wins over the one it left, and the link names the PR", async () => {
        // #71's head holds the commit; #58's head no longer does (its branch was rewritten).
        const ancestorsOnly71 = fake({
            api: { code: 0, stdout: SafeJSON.stringify([ghPr(58, "open", "head58"), ghPr(71, "open", "head71")]) },
            ancestors: [`${FULL} head71`],
        });
        const link = await resolveCommitLink({
            spec: "c3e3ad830",
            cwd: "/work/shop/src",
            runner: ancestorsOnly71.runner,
            source,
            cache: false,
        });
        expect(link.pr?.ref).toBe("acme/shop#71");
        expect(link.candidates.map((pr) => [pr.ref, pr.holds])).toEqual([
            ["acme/shop#71", true],
            ["acme/shop#58", false],
        ]);
        expect(link.query).toEqual({ pr: "acme/shop#71", commit: "c3e3ad830" });
        expect(link.link).toContain("hub?pr=acme%2Fshop%2371&commit=c3e3ad830");
        expect(link.ends).toEqual([FULL]);

        // Both hold it (a stack): the narrower PR, the one with fewer commits between base and head, wins.
        const stacked = await resolveCommitLink({
            spec: "c3e3ad830",
            cwd: "/work/shop",
            runner: fake({
                api: { code: 0, stdout: SafeJSON.stringify([ghPr(58, "open", "head58"), ghPr(71, "open", "head71")]) },
                ancestors: [`${FULL} head71`, `${FULL} head58`],
            }).runner,
            source,
            cache: false,
        });
        expect(stacked.candidates.map((pr) => [pr.ref, pr.commits])).toEqual([
            ["acme/shop#71", 2],
            ["acme/shop#58", 40],
        ]);
    });

    test("a merged PR's squash commit links that PR, and a commit nobody pushed links its project", async () => {
        const merged = await resolveCommitLink({
            spec: "c3e3ad830",
            cwd: "/work/shop",
            runner: fake({
                api: {
                    code: 0,
                    stdout: SafeJSON.stringify([
                        ghPr(9, "closed", "head58", { merged_at: "2026-10-01T00:00:00Z", merge_commit_sha: FULL }),
                    ]),
                },
            }).runner,
            source,
            cache: false,
        });
        expect(merged.pr).toMatchObject({ ref: "acme/shop#9", state: "MERGED", merge: true });

        const unpushed = await resolveCommitLink({
            spec: "c3e3ad830",
            cwd: "/work/shop",
            runner: fake({ api: { code: 1, stderr: "gh: No commit found for SHA: c3e3ad830 (HTTP 422)" } }).runner,
            source,
            cache: false,
        });
        expect(unpushed.pushed).toBe(false);
        expect(unpushed.pr).toBeNull();
        // The project's checkout under the repo roots has it: the forge path, which outlives this folder.
        expect(unpushed.query).toEqual({ repo: "acme/shop", commit: "c3e3ad830" });
    });

    test.each([true, false])(
        "a range queries both endpoints and avoids a PR known not to hold it (%s)",
        async (childHolds) => {
            const base = fake({
                api: { code: 0, stdout: "[]" },
                ancestors: [`${FULL} head58`, `${FULL} head71`, ...(childHolds ? [`${LATER} head71`] : [])],
            });
            const endpoints: string[] = [];
            const runner: CommandRunner = async (cmd, options) => {
                const endpoint = cmd[0] === "gh" ? cmd.find((part) => part.includes("/commits/")) : undefined;

                if (!endpoint) {
                    return base.runner(cmd, options);
                }

                endpoints.push(endpoint);
                const prs = endpoint.includes(LATER)
                    ? [ghPr(58, "open", "head58"), ghPr(71, "open", "head71")]
                    : [ghPr(58, "open", "head58")];
                return { code: 0, stdout: SafeJSON.stringify(prs), stderr: "" };
            };
            const link = await resolveCommitLink({
                spec: "c3e3ad830..4dbdd3869b",
                cwd: "/work/shop",
                runner,
                source,
                cache: false,
            });
            expect(link.pr?.ref ?? null).toBe(childHolds ? "acme/shop#71" : null);
            expect(link.candidates).toHaveLength(2);
            expect(endpoints).toEqual([
                `repos/acme/shop/commits/${FULL}/pulls`,
                `repos/acme/shop/commits/${LATER}/pulls`,
            ]);

            if (!childHolds) {
                expect(link.query).toEqual({ repo: "acme/shop", commit: "c3e3ad830..4dbdd3869b" });
            }
        }
    );

    test("GitLab asks the MR endpoint and writes !; a range keeps its form", async () => {
        const { runner, asked } = fake({
            origin: "git@gitlab.example.com:group/sub/app.git",
            api: {
                code: 0,
                stdout: SafeJSON.stringify([
                    {
                        iid: 12,
                        title: "MR",
                        state: "opened",
                        web_url: "https://gitlab.example.com/group/sub/app/-/merge_requests/12",
                        sha: "head71",
                        target_branch: "main",
                    },
                ]),
            },
            ancestors: [`${FULL} head71`, `${LATER} head71`],
        });
        const link = await resolveCommitLink({
            spec: "c3e3ad830..4dbdd3869b",
            repo: "group/sub/app",
            runner,
            source,
            cache: false,
        });
        expect(asked.find((cmd) => cmd[0] === "glab")).toEqual([
            "glab",
            "api",
            "--hostname",
            "gitlab.example.com",
            `projects/group%2Fsub%2Fapp/repository/commits/${FULL}/merge_requests`,
        ]);
        expect(link.checkout).toBe("/work/app");
        expect(link.query).toEqual({ pr: "group/sub/app!12", commit: "c3e3ad830..4dbdd3869b" });
    });

    test("a checkout that lacks the commit says so, and a bad sha is refused", async () => {
        const link = await resolveCommitLink({
            spec: "c3e3ad830",
            repo: "/work/shop",
            runner: fake({ api: { code: 0, stdout: "[]" }, missing: [FULL] }).runner,
            source,
            cache: false,
        });
        expect(link.notes.join(" ")).toContain("c3e3ad830 not in /work/shop (fetch it first)");
        expect(link.query).toEqual({ repo: "/work/shop", commit: "c3e3ad830" });
        expect(resolveCommitLink({ spec: "nope", source, cache: false })).rejects.toThrow("is not a commit");
    });
});
