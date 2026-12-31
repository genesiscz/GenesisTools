/** Open issues and pull requests that wait for the owner of the token. It only reads. */
import { getGitHubToken, getSingleRequestOctokit } from "@genesiscz/utils/github/octokit";
import type { AssignedList, AssignedRole } from "@genesiscz/utils/work/integrations/assigned";

export interface SearchAnswer {
    total_count: number;
    /** GitHub ran out of time: some matches are missing. */
    incomplete_results: boolean;
    items: {
        id: number;
        number: number;
        title: string;
        html_url: string;
        repository_url: string;
        updated_at: string;
        user: { login: string } | null;
    }[];
}

/** The two reads this file makes; a test passes fakes. */
export interface GitHubReads {
    login(signal: AbortSignal): Promise<string>;
    search(ask: { q: string; page: number; signal: AbortSignal }): Promise<SearchAnswer>;
}

const PER_PAGE = 100;
/** GitHub's search answers no more than this many matches of one query. */
const SEARCH_MAX = 1000;
/** The search index follows a change with a delay, so what changed just now is left for the next read. */
const SETTLE_MS = 120_000;

/** null: this Mac has no GitHub token. */
export function gitHubReads(): GitHubReads | null {
    if (getGitHubToken() === undefined) {
        return null;
    }

    const octokit = getSingleRequestOctokit();
    return {
        login: async (signal) => (await octokit.request("GET /user", { request: { signal } })).data.login,
        async search({ q, page, signal }) {
            const { data } = await octokit.request("GET /search/issues", {
                q,
                page,
                per_page: PER_PAGE,
                sort: "updated",
                order: "asc",
                request: { signal },
            });
            return data;
        },
    };
}

const seconds = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;

/** What changed at `since` or later. teams: also the reviews that a team of his is asked for. */
export async function gitHubWork(ask: {
    reads: GitHubReads;
    since: Date;
    now: Date;
    teams: boolean;
    signal: AbortSignal;
}): Promise<AssignedList[]> {
    const { reads, signal } = ask;
    const range = { from: seconds(ask.since), to: seconds(new Date(ask.now.getTime() - SETTLE_MS)) };

    if (range.from > range.to) {
        return [];
    }

    const me = await reads.login(signal);
    const queries: { role: AssignedRole; kind: "request" | "issue"; q: string }[] = [
        { role: "review", kind: "request", q: `is:pr ${ask.teams ? "review-requested" : "user-review-requested"}:@me` },
        { role: "assigned", kind: "issue", q: "is:issue assignee:@me" },
        { role: "assigned", kind: "request", q: "is:pr assignee:@me -author:@me" },
    ];
    return queries.map(({ role, kind, q }) => async (page) => {
        const answer = await reads.search({ q: `is:open ${q} updated:${range.from}..${range.to}`, page, signal });

        // To go on would move the cursor past matches that nobody saw.
        if (answer.incomplete_results) {
            throw new Error("GitHub's search ran out of time and left matches out. The next run asks again.");
        }

        const rows = answer.items.map(({ id, number, title, html_url, repository_url, updated_at, user }) => {
            const scope = repository_url.split("/").slice(-2).join("/");
            const author = user === null ? null : { name: user.login, self: user.login === me };
            return {
                id: `${id}/${role}`,
                at: updated_at,
                role,
                scope,
                place: `${scope}#${number}`,
                title,
                url: html_url,
                author,
                kind,
                me,
            };
        });
        return { rows, last: page * PER_PAGE >= Math.min(answer.total_count, SEARCH_MAX) };
    });
}
