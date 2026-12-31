/** The github-issue trigger kind: an issue is closed. */
import { getOctokit } from "@genesiscz/utils/github/octokit";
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
    const { data } = await getOctokit().request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
        owner,
        repo,
        issue_number: number,
    });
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
