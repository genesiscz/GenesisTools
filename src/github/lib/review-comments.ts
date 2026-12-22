import { aliasedMutation } from "@app/github/lib/graphql-alias";
import { getOctokitForWrite } from "@genesiscz/utils/github/octokit";
import { logger } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";

/**
 * Writing to a PR's review: a reply in an existing thread, or a new comment on a line; either as a
 * pending review draft (only the author sees it until the review is submitted) or published at once.
 * The GitHub half of what `tools gitlab pr <iid> comments reply|add` does for GitLab, used by the hub's review window.
 */

/** The two GitHub API calls this module makes; injected in tests. */
export interface ReviewCommentClient {
    graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
    createReviewComment(input: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id: string;
        path: string;
        line: number;
        side: "LEFT" | "RIGHT";
        start_line?: number;
        start_side?: "LEFT" | "RIGHT";
        body: string;
    }): Promise<{ id: number; html_url: string }>;
}

export function defaultReviewCommentClient({ host = "github.com" }: { host?: string } = {}): ReviewCommentClient {
    if (host.toLowerCase() !== "github.com") {
        throw new Error(`GitHub review operations do not support host ${host}; no request was sent`);
    }

    const octokit = getOctokitForWrite();
    return {
        graphql: (query, variables) => octokit.graphql(query, variables),
        async createReviewComment(input) {
            const { data } = await octokit.rest.pulls.createReviewComment(input);
            return { id: data.id, html_url: data.html_url };
        },
    };
}

export interface ReviewCommentInput {
    owner: string;
    repo: string;
    number: number;
    body: string;
    /** A reply in this review thread (a `PRRT_…` node id). Otherwise `path` + `line` start a new thread. */
    threadId?: string;
    path?: string;
    line?: number;
    /** RIGHT = the new side of the diff (the default), LEFT = the old side. */
    side?: "LEFT" | "RIGHT";
    /** First line of a multi-line comment; `line` is the last. Its side defaults to `side`. */
    startLine?: number;
    startSide?: "LEFT" | "RIGHT";
    /** true: published at once. false: added to the viewer's pending review (created when missing). */
    publish: boolean;
}

export interface ReviewCommentResult {
    kind: "reply" | "comment";
    publish: boolean;
    /** The pending review the draft went into (drafts only). */
    reviewId?: string;
    commentId: string;
    /** The review thread the comment is in (drafted new comments and replies). */
    threadId?: string;
    url?: string;
}

interface PullRequestFacts {
    viewer: { login: string };
    repository: {
        pullRequest: {
            id: string;
            headRefOid: string;
            reviews: { nodes: Array<{ id: string; author: { login: string } | null }> };
        } | null;
    };
}

const FACTS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      headRefOid
      reviews(first: 20, states: PENDING) { nodes { id author { login } } }
    }
  }
}`;

const START_REVIEW = `
mutation($pullRequestId: ID!, $commitOID: GitObjectID!) {
  addPullRequestReview(input: {pullRequestId: $pullRequestId, commitOID: $commitOID}) {
    pullRequestReview { id }
  }
}`;

const ADD_THREAD = `
mutation($reviewId: ID!, $path: String!, $line: Int!, $side: DiffSide!, $startLine: Int, $startSide: DiffSide, $body: String!) {
  addPullRequestReviewThread(input: {pullRequestReviewId: $reviewId, path: $path, line: $line, side: $side, startLine: $startLine, startSide: $startSide, body: $body}) {
    thread { id comments(first: 1) { nodes { id url } } }
  }
}`;

const REPLY = `
mutation($threadId: ID!, $body: String!, $reviewId: ID) {
  addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $threadId, body: $body, pullRequestReviewId: $reviewId}) {
    comment { id url }
  }
}`;

type GraphqlOnly = Pick<ReviewCommentClient, "graphql">;

async function pullRequestFacts(client: GraphqlOnly, input: ReviewCommentInput) {
    const facts = await client.graphql<PullRequestFacts>(FACTS_QUERY, {
        owner: input.owner,
        repo: input.repo,
        number: input.number,
    });
    const pr = facts.repository.pullRequest;

    if (!pr) {
        throw new Error(`${input.owner}/${input.repo}#${input.number} is not a pull request`);
    }

    return { pr, viewer: facts.viewer.login };
}

async function viewersPendingReview(client: GraphqlOnly, input: ReviewCommentInput) {
    const { pr, viewer } = await pullRequestFacts(client, input);
    return { pr, mine: pr.reviews.nodes.find((review) => review.author?.login === viewer) };
}

/**
 * The viewer's pending review on the PR, started when there is none (GitHub allows one per person).
 * Two sends close together can both find none; the one that loses the start uses the winner's.
 */
async function pendingReview(client: ReviewCommentClient, input: ReviewCommentInput): Promise<string> {
    const { pr, mine } = await viewersPendingReview(client, input);

    if (mine) {
        return mine.id;
    }

    try {
        const started = await client.graphql<{ addPullRequestReview: { pullRequestReview: { id: string } } }>(
            START_REVIEW,
            {
                pullRequestId: pr.id,
                commitOID: pr.headRefOid,
            }
        );
        logger.debug({ pr: input.number }, "github: started a pending review for a draft comment");
        return started.addPullRequestReview.pullRequestReview.id;
    } catch (error) {
        const winner = (await viewersPendingReview(client, input)).mine;

        if (!winner) {
            throw error;
        }

        logger.debug({ pr: input.number, error }, "github: another send started the pending review first; using it");
        return winner.id;
    }
}

/**
 * GitHub can refuse a published line comment with 422 "can only have one pending review per pull
 * request" while the viewer holds a pending review. That text alone does not say what to do.
 */
function explainPendingConflict(error: unknown, input: ReviewCommentInput): unknown {
    const message = error instanceof Error ? error.message : String(error);

    if (!/one pending review/i.test(message)) {
        return error;
    }

    return new Error(
        `GitHub refused the comment because you have a pending review on ${input.owner}/${input.repo}#${input.number}: submit or discard it on GitHub first, or add this comment to it as a draft (without --now)`,
        { cause: error }
    );
}

const THREAD_PULL_REQUEST = `
query($threadId: ID!) {
  node(id: $threadId) {
    ... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } }
  }
}`;

/**
 * The reply mutation takes only the thread id, so a thread of ANOTHER pull request would be
 * written to while the caller shows this one. The thread's own PR must be the one named.
 */
async function assertThreadOnPullRequest(client: ReviewCommentClient, input: ReviewCommentInput): Promise<void> {
    const found = await client.graphql<{
        node: { pullRequest?: { number: number; repository: { nameWithOwner: string } } } | null;
    }>(THREAD_PULL_REQUEST, { threadId: input.threadId });
    const owner = found.node?.pullRequest;
    const wanted = `${input.owner}/${input.repo}`;

    if (!owner) {
        throw new Error(`${input.threadId} is not a review thread`);
    }

    if (owner.number !== input.number || owner.repository.nameWithOwner.toLowerCase() !== wanted.toLowerCase()) {
        throw new Error(
            `thread ${input.threadId} belongs to ${owner.repository.nameWithOwner}#${owner.number}, not ${wanted}#${input.number}`
        );
    }
}

const THREADS_PULL_REQUESTS = `
query threadPullRequests($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequestReviewThread { id pullRequest { number repository { nameWithOwner } } }
  }
}`;

/** The same check for a whole batch, 100 threads per request. */
async function assertThreadsOnPullRequest(
    client: GraphqlOnly,
    input: { owner: string; repo: string; number: number },
    threadIds: string[]
): Promise<void> {
    const wanted = `${input.owner}/${input.repo}`;

    for (let start = 0; start < threadIds.length; start += 100) {
        const ids = threadIds.slice(start, start + 100);
        const found = await client.graphql<{
            nodes: Array<{ pullRequest?: { number: number; repository: { nameWithOwner: string } } } | null>;
        }>(THREADS_PULL_REQUESTS, { ids });

        for (const [i, threadId] of ids.entries()) {
            const owner = found.nodes[i]?.pullRequest;

            if (!owner) {
                throw new Error(`${threadId} is not a review thread`);
            }

            if (
                owner.number !== input.number ||
                owner.repository.nameWithOwner.toLowerCase() !== wanted.toLowerCase()
            ) {
                throw new Error(
                    `thread ${threadId} belongs to ${owner.repository.nameWithOwner}#${owner.number}, not ${wanted}#${input.number}`
                );
            }
        }
    }
}

export async function postReviewComment(
    input: ReviewCommentInput,
    client: ReviewCommentClient = defaultReviewCommentClient()
): Promise<ReviewCommentResult> {
    const body = input.body.trim();

    if (!body) {
        throw new Error("the comment is empty");
    }

    // A NaN passes every range comparison and is sent as null: GitHub then makes a one-line comment.
    for (const [flag, value] of [
        ["--line", input.line],
        ["--start-line", input.startLine],
    ] as const) {
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
            throw new Error(`${flag} must be a positive whole number, got ${value}`);
        }
    }

    const side = input.side ?? "RIGHT";
    const range =
        input.startLine !== undefined && input.startLine !== input.line
            ? { startLine: input.startLine, startSide: input.startSide ?? side }
            : null;

    if (range && (!input.line || range.startLine > input.line)) {
        throw new Error(`--start-line must be between 1 and --line, got ${range.startLine}`);
    }

    if (input.threadId) {
        await assertThreadOnPullRequest(client, input);
        const reviewId = input.publish ? undefined : await pendingReview(client, input);
        const reply = await client.graphql<{
            addPullRequestReviewThreadReply: { comment: { id: string; url: string } };
        }>(REPLY, { threadId: input.threadId, body, reviewId: reviewId ?? null });
        logger.info({ pr: input.number, thread: input.threadId, publish: input.publish }, "github: review reply");
        return {
            kind: "reply",
            publish: input.publish,
            reviewId,
            threadId: input.threadId,
            commentId: reply.addPullRequestReviewThreadReply.comment.id,
            url: reply.addPullRequestReviewThreadReply.comment.url,
        };
    }

    if (!input.path || !input.line || input.line < 1) {
        throw new Error("a new comment needs --file and --line (or --thread to reply)");
    }

    if (input.publish) {
        const { pr } = await pullRequestFacts(client, input);
        const created = await client
            .createReviewComment({
                owner: input.owner,
                repo: input.repo,
                pull_number: input.number,
                commit_id: pr.headRefOid,
                path: input.path,
                line: input.line,
                side,
                ...(range ? { start_line: range.startLine, start_side: range.startSide } : {}),
                body,
            })
            .catch((error: unknown) => {
                throw explainPendingConflict(error, input);
            });
        logger.info({ pr: input.number, path: input.path, line: input.line }, "github: review comment posted");
        return { kind: "comment", publish: true, commentId: String(created.id), url: created.html_url };
    }

    const reviewId = await pendingReview(client, input);
    const thread = await client.graphql<{
        addPullRequestReviewThread: { thread: { id: string; comments: { nodes: Array<{ id: string; url: string }> } } };
    }>(ADD_THREAD, {
        reviewId,
        path: input.path,
        line: input.line,
        side,
        startLine: range?.startLine ?? null,
        startSide: range?.startSide ?? null,
        body,
    });
    const first = thread.addPullRequestReviewThread.thread.comments.nodes[0];
    logger.info({ pr: input.number, path: input.path, line: input.line }, "github: review comment drafted");
    return {
        kind: "comment",
        publish: false,
        reviewId,
        commentId: first?.id ?? thread.addPullRequestReviewThread.thread.id,
        threadId: thread.addPullRequestReviewThread.thread.id,
        url: first?.url,
    };
}

const SUBMIT_REVIEW = `
mutation($reviewId: ID!) {
  submitPullRequestReview(input: {pullRequestReviewId: $reviewId, event: COMMENT}) {
    pullRequestReview { id url }
  }
}`;

const REVIEW_COMMENTS = `
query reviewComments($reviewId: ID!) {
  node(id: $reviewId) {
    ... on PullRequestReview { comments(first: 100) { totalCount nodes { id } } }
  }
}`;

/**
 * How many comments in the batch's review the batch did not write. GitHub gives a person one pending review per PR,
 * and every draft writer adds to it (a `publish: false` send from this module, the GitHub page), so a draft written
 * between our start and our submit lands in our review, and submitting would publish it.
 */
async function foreignComments(
    client: GraphqlOnly,
    reviewId: string,
    posted: ReadonlyArray<{ commentId: string }>
): Promise<number> {
    const data = await client.graphql<{
        node: { comments?: { totalCount: number; nodes: Array<{ id: string }> } } | null;
    }>(REVIEW_COMMENTS, { reviewId });
    const comments = data.node?.comments;
    if (!comments) {
        throw new Error(`review ${reviewId} is no longer there`);
    }

    const ours = new Set(posted.map((comment) => comment.commentId));
    const listed = comments.nodes.filter((node) => !ours.has(node.id)).length;
    // Past the first 100 the count is what is left to tell.
    return Math.max(listed, comments.totalCount - posted.length);
}

const PENDING_DRAFTS = `
query pendingDrafts($reviewId: ID!) {
  node(id: $reviewId) {
    ... on PullRequestReview { body comments(first: 100) { totalCount nodes { id url body } } }
  }
}`;

const sameDraft = (text: string) => text.replace(/\r\n/g, "\n").trim();

/**
 * The batch's replies that the viewer's pending review already holds, or undefined when the review holds anything
 * else: a text of its own, a comment on another thread, another wording, or a second copy.
 */
async function ownDrafts(
    client: GraphqlOnly,
    reviewId: string,
    replies: ThreadReply[],
    threadOfDraft: ReadonlyMap<string, string>
): Promise<OneReviewRepliesResult["posted"] | undefined> {
    const data = await client.graphql<{
        node: {
            body?: string;
            comments?: { totalCount: number; nodes: Array<{ id: string; url: string; body: string }> };
        } | null;
    }>(PENDING_DRAFTS, { reviewId });
    const comments = data.node?.comments;

    if (!comments || data.node?.body?.trim() || comments.totalCount > comments.nodes.length) {
        return undefined;
    }

    const found: OneReviewRepliesResult["posted"] = [];

    for (const draft of comments.nodes) {
        const threadId = threadOfDraft.get(draft.id);
        const reply = replies.find((each) => each.threadId === threadId);

        if (
            !reply ||
            sameDraft(reply.body) !== sameDraft(draft.body) ||
            found.some((each) => each.threadId === reply.threadId)
        ) {
            return undefined;
        }

        found.push({ threadId: reply.threadId, commentId: draft.id, url: draft.url });
    }

    return found;
}

function replyCommentOf(data: unknown): { id: string; url: string } | undefined {
    if (!isObject(data) || !isObject(data.comment)) {
        return undefined;
    }

    const { id, url } = data.comment;
    return typeof id === "string" && typeof url === "string" ? { id, url } : undefined;
}

export interface ThreadReply {
    /** The review thread (a `PRRT_…` node id). */
    threadId: string;
    body: string;
}

export interface OneReviewRepliesResult {
    /** The submitted review URL, absent when the review was not submitted or submission failed. */
    reviewUrl?: string;
    posted: Array<{ threadId: string; commentId: string; url: string }>;
    failed: Array<{ threadId: string; error: string }>;
    /**
     * Identifies a review requiring manual recovery: no replies landed, another writer added drafts, the ownership
     * check failed, or submission failed (and may still have gone through). The review is never deleted here.
     */
    submitFailed?: { reviewId: string; error: string };
}

/** One line `respond-batch` prints about a batch: `ok` goes to stdout, the others to stderr. */
export interface BatchOutcomeLine {
    level: "ok" | "warn" | "error";
    text: string;
}

/**
 * What `respond-batch` says about a batch, and whether the run failed. A batch where no reply landed gets no success
 * line, and a failed submit says not to rerun it, because its replies may already be on the review.
 */
export function batchOutcome(
    result: OneReviewRepliesResult,
    pr: string
): { lines: BatchOutcomeLine[]; failed: boolean } {
    const lines: BatchOutcomeLine[] = result.failed.map((failure) => ({
        level: "error",
        text: `Failed ${failure.threadId}: ${failure.error}`,
    }));

    if (result.submitFailed) {
        lines.push(
            {
                level: "error",
                text: `Review ${result.submitFailed.reviewId} has ${result.posted.length} batch reply(ies): ${result.submitFailed.error}`,
            },
            {
                level: "warn",
                text:
                    result.posted.length === 0
                        ? `Open ${pr} on GitHub and inspect the pending review for other drafts. Submit or discard it as appropriate before retrying this batch.`
                        : `Do not rerun this batch. Open ${pr} on GitHub: if the review is still pending, submit or discard it there; if it was submitted, the replies are already posted.`,
            }
        );

        return { lines, failed: true };
    }

    if (result.posted.length === 0) {
        lines.push({ level: "error", text: "No reply was posted" });

        return { lines, failed: true };
    }

    lines.push({
        level: "ok",
        text: `Replied to ${result.posted.length} thread(s) in one review${result.reviewUrl ? `: ${result.reviewUrl}` : ""}`,
    });

    return { lines, failed: result.failed.length > 0 };
}

/**
 * Posts replies to several threads of one PR as ONE review. A reply sent alone is a review of its own, and GitHub's
 * conversation tab lists each one as a separate entry under the thread excerpt; one review lists them once.
 * Refuses while the viewer holds a pending review, because submitting would publish its drafts too. Every thread is
 * checked to belong to the PR before anything is written. A draft written elsewhere after the review started lands in
 * it too (one pending review per person), so the review is read back before the submit, and one that holds a comment
 * the batch did not write is left pending (`submitFailed`). Only a draft in the moment between that read and the
 * submit can still slip through.
 * With `resume`, a pending review holding only drafts of these very replies (a batch whose submit failed) is finished
 * instead of refused.
 */
export async function postRepliesAsOneReview(
    input: {
        owner: string;
        repo: string;
        number: number;
        replies: ThreadReply[];
        /** The caller has just read these threads from this PR, so they are not asked about again. */
        threadsVerified?: boolean;
        /** The thread of each draft reply the caller read. */
        resume?: { threadOfDraft: ReadonlyMap<string, string> };
    },
    client: Pick<ReviewCommentClient, "graphql"> = defaultReviewCommentClient()
): Promise<OneReviewRepliesResult> {
    const replies = input.replies.map((reply) => ({ threadId: reply.threadId, body: reply.body.trim() }));
    const empty = replies.find((reply) => !reply.body);
    if (empty) {
        throw new Error(`the reply to ${empty.threadId} is empty`);
    }

    if (replies.length === 0) {
        throw new Error("no replies to post");
    }

    const target: ReviewCommentInput = {
        owner: input.owner,
        repo: input.repo,
        number: input.number,
        body: "",
        publish: false,
    };
    const { pr, mine } = await viewersPendingReview(client, target);
    const drafted =
        mine && input.resume ? await ownDrafts(client, mine.id, replies, input.resume.threadOfDraft) : undefined;

    if (mine && !drafted) {
        throw new Error(
            `you have a pending review on ${input.owner}/${input.repo}#${input.number}: submit or discard it on GitHub first, because submitting these replies would publish its drafts too`
        );
    }

    if (!input.threadsVerified) {
        await assertThreadsOnPullRequest(
            client,
            input,
            replies.map((reply) => reply.threadId)
        );
    }

    const reviewId =
        mine?.id ??
        (
            await client.graphql<{ addPullRequestReview: { pullRequestReview: { id: string } } }>(START_REVIEW, {
                pullRequestId: pr.id,
                commitOID: pr.headRefOid,
            })
        ).addPullRequestReview.pullRequestReview.id;
    const result: OneReviewRepliesResult = { posted: [...(drafted ?? [])], failed: [] };
    const unwritten = replies.filter((reply) => !result.posted.some((done) => done.threadId === reply.threadId));

    const outcomes = await aliasedMutation({
        client,
        name: "replyToThreads",
        types: { threadId: "ID!", body: "String!" },
        shared: { reviewId: { type: "ID!", value: reviewId } },
        field: (v) =>
            `addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: ${v("threadId")}, body: ${v("body")}, pullRequestReviewId: ${v("reviewId")}}) { comment { id url } }`,
        subjects: unwritten.map((reply) => ({ threadId: reply.threadId, body: reply.body })),
    });

    for (const [i, reply] of unwritten.entries()) {
        const { data, error } = outcomes[i];
        const comment = replyCommentOf(data);

        if (comment) {
            result.posted.push({ threadId: reply.threadId, commentId: comment.id, url: comment.url });
        } else {
            const why = error ?? "GitHub returned no comment";
            logger.warn({ error: why, pr: input.number, thread: reply.threadId }, "github: a batched reply failed");
            result.failed.push({ threadId: reply.threadId, error: why });
        }
    }

    if (result.posted.length === 0) {
        // A concurrent writer may have added a draft, even after an ownership check.
        result.submitFailed = {
            reviewId,
            error: "no replies landed; the review was left pending to protect other drafts",
        };
        return result;
    }

    try {
        const foreign = await foreignComments(client, reviewId, result.posted);
        if (foreign > 0) {
            logger.warn(
                { pr: input.number, reviewId, foreign },
                "github: drafts the batch did not write entered its review; left it pending"
            );
            result.submitFailed = {
                reviewId,
                error: `the review also holds ${foreign} draft comment(s) this batch did not write, so it was left pending rather than publish them`,
            };
            return result;
        }
    } catch (error) {
        logger.warn({ error, pr: input.number, reviewId }, "github: could not read the batched review back");
        result.submitFailed = {
            reviewId,
            error: `could not check the review for other drafts before submitting it: ${error instanceof Error ? error.message : String(error)}`,
        };
        return result;
    }

    try {
        const submitted = await client.graphql<{ submitPullRequestReview: { pullRequestReview: { url: string } } }>(
            SUBMIT_REVIEW,
            { reviewId }
        );
        result.reviewUrl = submitted.submitPullRequestReview.pullRequestReview.url;
    } catch (error) {
        logger.warn(
            { error, pr: input.number, reviewId, posted: result.posted.length },
            "github: submitting the batched review failed; it may still be pending"
        );
        result.submitFailed = { reviewId, error: error instanceof Error ? error.message : String(error) };
        return result;
    }

    logger.info(
        { pr: input.number, posted: result.posted.length, failed: result.failed.length },
        "github: submitted batched replies as one review"
    );
    return result;
}
