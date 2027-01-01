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
        body?: string | null;
        html_url: string;
        repository_url: string;
        updated_at: string;
        user: { login: string } | null;
    }[];
}

/** The reads this file makes; a test passes fakes. */
export interface GitHubReads {
    /** The repository's "owner/name" as it is now; null when there is none for this token. */
    repository(name: string, signal: AbortSignal): Promise<string | null>;
    login(signal: AbortSignal): Promise<string>;
    search(ask: { q: string; page: number; signal: AbortSignal }): Promise<SearchAnswer>;
}

const PER_PAGE = 100;
/** GitHub's search answers no more than this many matches of one query. */
const SEARCH_MAX = 1000;
/** The search index follows a change with a delay, so what changed just now is left for the next read. */
const SETTLE_MS = 120_000;

/**
 * null: this Mac has no GitHub token. The gh login comes before the environment: what waits for him is a question about
 * the person, and a token of the environment is often scoped to some owners only, so it sees less and says nothing.
 */
export function gitHubReads(): GitHubReads | null {
    if (getGitHubToken("prefer-gh-cli") === undefined) {
        return null;
    }

    const octokit = getSingleRequestOctokit("prefer-gh-cli");
    return {
        async repository(name, signal) {
            const [owner = "", repo = ""] = name.split("/");

            try {
                const { data } = await octokit.request("GET /repos/{owner}/{repo}", {
                    owner,
                    repo,
                    // A renamed repository answers with a redirect, and its answer names it as it is now.
                    request: { signal, redirect: "follow" },
                });
                return data.full_name;
            } catch (error) {
                if (error instanceof Error && "status" in error && error.status === 404) {
                    return null;
                }

                throw error;
            }
        },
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

/**
 * What changed at `since` or later. teams: also the reviews that a team of his is asked for. repos: the only
 * repositories to search; null searches all of them, for a look.
 */
export async function gitHubWork(ask: {
    reads: GitHubReads;
    since: Date;
    now: Date;
    teams: boolean;
    repos: readonly string[] | null;
    signal: AbortSignal;
}): Promise<AssignedList[]> {
    const { reads, repos, signal } = ask;
    const range = { from: seconds(ask.since), to: seconds(new Date(ask.now.getTime() - SETTLE_MS)) };

    // No repo: qualifier would search every repository.
    if (range.from > range.to || repos?.length === 0) {
        return [];
    }

    const me = await reads.login(signal);
    // The reviews that name him come first, so such a row wins over the same one of the team list.
    const queries: { role: AssignedRole; kind: "request" | "issue"; q: string; byTeam?: true }[] = [
        { role: "review", kind: "request", q: "is:pr user-review-requested:@me" },
        ...(ask.teams
            ? [{ role: "review", kind: "request", q: "is:pr review-requested:@me", byTeam: true } as const]
            : []),
        { role: "assigned", kind: "issue", q: "is:issue assignee:@me" },
        { role: "assigned", kind: "request", q: "is:pr assignee:@me -author:@me" },
    ];
    // Several repo: qualifiers mean any of them.
    const within = (repos ?? []).map((repo) => ` repo:${repo}`).join("");
    return queries.map(({ role, kind, q, byTeam }) => async (page) => {
        const answer = await reads.search({
            q: `is:open ${q}${within} updated:${range.from}..${range.to}`,
            page,
            signal,
        });

        // To go on would move the cursor past matches that nobody saw.
        if (answer.incomplete_results) {
            throw new Error("GitHub's search ran out of time and left matches out. The next run asks again.");
        }

        const rows = answer.items.map(({ id, number, title, body, html_url, repository_url, updated_at, user }) => {
            const scope = repository_url.split("/").slice(-2).join("/");
            const author = user === null ? null : { name: user.login, self: user.login === me };
            return {
                id: `${id}/${role}`,
                at: updated_at,
                role,
                scope,
                place: `${scope}#${number}`,
                title,
                body,
                url: html_url,
                author,
                kind,
                me,
                ...(byTeam ? { byTeam } : {}),
            };
        });
        const capped = page * PER_PAGE >= SEARCH_MAX && answer.total_count > SEARCH_MAX;
        return { rows, last: page * PER_PAGE >= answer.total_count, capped };
    });
}
