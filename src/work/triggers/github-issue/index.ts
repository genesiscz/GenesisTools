/** The github-issue trigger kind: an issue is closed. */
import { getSingleRequestOctokit } from "@genesiscz/utils/github/octokit";
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { issueKind } from "../read";

interface IssueTarget {
    owner: string;
    repo: string;
    number: number;
}

/** The read this kind makes; a test passes a fake. */
export type GitHubIssueReader = (target: IssueTarget) => Promise<{ state: string; state_reason?: string | null }>;

const URL_SHAPE = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i;

const read: GitHubIssueReader = async ({ owner, repo, number }) => {
    // The same login that found the issue (src/github/lib/my-work.ts). A transferred issue answers with a redirect.
    const { data } = await getSingleRequestOctokit("prefer-gh-cli").request(
        "GET /repos/{owner}/{repo}/issues/{issue_number}",
        { owner, repo, issue_number: number, request: { redirect: "follow" } }
    );
    return data;
};

export function githubIssueKind(reader: GitHubIssueReader = read): TriggerKind {
    return issueKind<IssueTarget>({
        id: "github-issue",
        label: "GitHub issue",
        parse(input) {
            const match = URL_SHAPE.exec(input);

            if (match === null) {
                return null;
            }

            const [, owner, repo, number] = match;
            const name = `${owner}/${repo}#${number}`;
            const url = `https://github.com/${owner}/${repo}/issues/${number}`;
            return { target: { owner, repo, number: Number(number) }, url, name };
        },
        async closed(target) {
            const { state, state_reason } = await reader(target);

            if (state !== "closed") {
                return null;
            }

            return state_reason === "not_planned" ? "was closed as not planned" : "was closed";
        },
    });
}
