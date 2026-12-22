/** One read of every review thread of a PR: what the posting step, the resolve step and the audit decide from. */
import type { ReviewCommentClient } from "@app/github/lib/review-comments";

export type GraphqlClient = Pick<ReviewCommentClient, "graphql">;

export interface RoundComment {
    author: string;
    /** GitHub's account type: "Bot" or "User". */
    accountType: string;
    body: string;
    publishedAt?: string;
}

export interface RoundThread {
    id: string;
    isResolved: boolean;
    path: string;
    line: number | null;
    opener: string;
    openerType: string;
    /** The submitted replies among the thread's last comments, oldest first, without the opening comment. */
    replies: RoundComment[];
    /** Comment ids of the viewer's replies still in a pending review (only their author sees those). */
    drafts: string[];
    /** Every comment of the thread, the opening one included. */
    total: number;
}

export interface PullThreads {
    /** The login the writes go out as. */
    viewer: string;
    threads: Map<string, RoundThread>;
}

const RECENT_COMMENTS = 20;
const COMMENT_FIELDS =
    "pageInfo { hasPreviousPage startCursor } nodes { id author { login __typename } body state publishedAt }";

const THREADS_QUERY = `query roundThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id isResolved path line
        opener: comments(first: 1) { totalCount nodes { author { login __typename } } }
        recent: comments(last: ${RECENT_COMMENTS}) { ${COMMENT_FIELDS} }
      }
    }
  } }
}`;

const OLDER_COMMENTS_QUERY = `query roundOlderComments($id: ID!, $before: String) {
  node(id: $id) { ... on PullRequestReviewThread { comments(last: 100, before: $before) { ${COMMENT_FIELDS} } } }
}`;

interface Author {
    login: string;
    __typename: string;
}

interface CommentPage {
    pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
    nodes: Array<{ id: string; author: Author | null; body: string; state: string; publishedAt?: string | null }>;
}

interface ThreadsData {
    viewer: { login: string };
    repository: {
        pullRequest: {
            reviewThreads: {
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
                nodes: Array<{
                    id: string;
                    isResolved: boolean;
                    path: string;
                    line: number | null;
                    opener: { totalCount: number; nodes: Array<{ author: Author | null }> };
                    recent: CommentPage;
                }>;
            };
        } | null;
    } | null;
}

export function splitRepo(repo: string): { owner: string; name: string } {
    const [owner, name] = repo.split("/");

    if (!owner || !name) {
        throw new Error(`expected a repository as owner/name, got "${repo}"`);
    }

    return { owner, name };
}

/**
 * The thread's last comments without the opening one, read further back while they hold drafts only: a long run of
 * drafts must not hide the submitted reply before them.
 */
async function repliesOf(client: GraphqlClient, id: string, recent: CommentPage): Promise<CommentPage["nodes"]> {
    let { nodes, pageInfo } = recent;
    // the page that reaches the start of the thread begins with the opening comment
    const replies = () => (pageInfo.hasPreviousPage ? nodes : nodes.slice(1));

    while (pageInfo.hasPreviousPage && !replies().some((comment) => comment.state !== "PENDING")) {
        const data = await client.graphql<{ node: { comments: CommentPage } | null }>(OLDER_COMMENTS_QUERY, {
            id,
            before: pageInfo.startCursor,
        });

        if (!data.node) {
            throw new Error(`${id} is no longer there`);
        }

        nodes = [...data.node.comments.nodes, ...nodes];
        pageInfo = data.node.comments.pageInfo;
    }

    return replies();
}

export async function readPullThreads(
    client: GraphqlClient,
    { repo, pr }: { repo: string; pr: number }
): Promise<PullThreads> {
    const threads = new Map<string, RoundThread>();
    let after: string | null = null;
    let viewer = "";

    do {
        const data: ThreadsData = await client.graphql<ThreadsData>(THREADS_QUERY, {
            ...splitRepo(repo),
            number: pr,
            after,
        });
        const connection = data.repository?.pullRequest?.reviewThreads;

        if (!connection) {
            throw new Error(`${repo}#${pr} is not a pull request this login can read`);
        }

        viewer = data.viewer.login;

        for (const node of connection.nodes) {
            const opener = node.opener.nodes[0]?.author;
            const total = node.opener.totalCount;
            const recent = await repliesOf(client, node.id, node.recent);

            threads.set(node.id, {
                id: node.id,
                isResolved: node.isResolved,
                path: node.path,
                line: node.line,
                opener: opener?.login ?? "?",
                openerType: opener?.__typename ?? "User",
                total,
                replies: recent
                    .filter((comment) => comment.state !== "PENDING")
                    .map((comment) => ({
                        author: comment.author?.login ?? "?",
                        accountType: comment.author?.__typename ?? "User",
                        body: comment.body,
                        publishedAt: comment.publishedAt ?? undefined,
                    })),
                drafts: recent.filter((comment) => comment.state === "PENDING").map((comment) => comment.id),
            });
        }

        after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
    } while (after);

    return { viewer, threads };
}

/** Whether the last thing said under the finding is ours. The opening comment of our own thread is no answer. */
export function endsWithOurReply(thread: RoundThread, viewer: string): boolean {
    return thread.replies.at(-1)?.author === viewer;
}
