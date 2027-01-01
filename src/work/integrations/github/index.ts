/** GitHub: a pull request that waits for the owner's review, and an issue or pull request that is assigned to him. */
import type { GitHubReads } from "@app/github/lib/my-work";
import {
    ASSIGNED_READER,
    assignedCursor,
    assignedPage,
    findAssigned,
    movedPlaces,
} from "@genesiscz/utils/work/integrations/assigned";
import {
    beforeSend,
    commentAction,
    NotSent,
    type OutsideComment,
    stillOpen,
} from "@genesiscz/utils/work/integrations/comment";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { githubIssueKind } from "../../triggers/github-issue";
import { githubPrKind } from "../../triggers/github-pr";

const settingsSchema = z.strictObject({
    /** Also the reviews that a team of his is asked for. Off: only the ones that name him. */
    teams: z.boolean().default(false),
});

/** The GitHub tool loads on the first read only: every `tools work` command imports this file. */
const github = () => import("@app/github/lib/my-work");
const ownReads = async () => (await github()).gitHubReads();
const ownClient = async () => (await import("@genesiscz/utils/github/octokit")).getOctokitForWrite();

const noLogin = (reason: string) =>
    ({
        kind: "blocked",
        code: "grant-missing",
        reason,
        fix: { command: "gh auth login", sentence: "Sign in to GitHub on this Mac." },
    }) as const;

const PAGE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d+)(?:[/?#].*)?$/i;

/** A pull request takes its comments as an issue does. */
async function postComment(
    { page, text }: OutsideComment,
    { client, signal }: { client: typeof ownClient; signal: AbortSignal }
): Promise<string> {
    const at = PAGE.exec(page);

    if (at === null) {
        throw new NotSent(`${page} is no issue or pull request of github.com.`);
    }

    const [, owner, repo, number] = at;
    const octokit = await beforeSend(client);
    stillOpen(signal);
    const { data } = await octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: Number(number),
        body: text,
        // retries: 0, because a second try after a lost answer is a second comment.
        request: { signal, retries: 0 },
    });
    return data.html_url;
}

export function githubIntegration(
    connect: () => Promise<GitHubReads | null> = ownReads,
    now = () => new Date(),
    client = ownClient
): Integration<"github"> {
    return defineIntegration({
        id: "github",
        label: "GitHub",
        glyph: "code",
        privacy: "work",
        settings: settingsSchema,
        evidence: { request: githubPrKind(), issue: githubIssueKind() },
        actions: { comment: commentAction((comment, { signal }) => postComment(comment, { client, signal })) },
        reads: {
            everyMinutes: 10,
            // Named, although it is his work: else each open-source project that asks him becomes an item.
            scopes: "named",
            cursor: assignedCursor,
            ai: ASSIGNED_READER,
            async read({ settings: { teams }, cursor, from, named, looking, limit, signal }) {
                const reads = await connect();

                if (reads === null) {
                    return noLogin("This Mac has no GitHub token.");
                }

                try {
                    const { gitHubWork } = await github();
                    const since = cursor === null ? from : new Date(cursor.at);
                    const repos = looking ? null : [...named];
                    const moved =
                        repos === null
                            ? null
                            : await movedPlaces({
                                  integration: "github",
                                  named: repos,
                                  nameNow: (name) => reads.repository(name, signal),
                              });

                    if (moved !== null) {
                        return moved;
                    }

                    const lists = await gitHubWork({ reads, since, now: now(), teams, repos, signal });
                    return await assignedPage({ lists, cursor, limit, named });
                } catch (error) {
                    if (error instanceof Error && "status" in error && error.status === 401) {
                        return noLogin("GitHub refused the token of this Mac.");
                    }

                    throw error;
                }
            },
            find(work) {
                const { kind, role, url: target, me, byTeam } = work;

                if (role !== "review") {
                    const on = kind === "issue" ? "closed" : "ended";
                    return findAssigned(work, { kind, target, on, effect: "finish" });
                }

                // A review that a team is asked for does not name him, so there the last open request counts.
                const arg = byTeam ? {} : { arg: me };
                return findAssigned(work, { kind, target, on: "review-done", ...arg, effect: "finish" });
            },
        },
    });
}
