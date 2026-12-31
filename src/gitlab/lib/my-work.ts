/** Open merge requests and issues that wait for the owner of the token. It only reads. */
import { type GitLabApi, hostnameOf, restGet, restGetPage } from "@genesiscz/utils/gitlab/client";
import type { AssignedList, AssignedRole } from "@genesiscz/utils/work/integrations/assigned";

interface RawWork {
    id: number;
    title: string;
    web_url: string;
    updated_at: string;
    author: { username: string } | null;
    /** full: "group/project!12" or "group/project#12" */
    references: { full: string };
}

const PER_PAGE = 100;

/** What changed at `since` or later. */
export async function gitLabWork(api: GitLabApi, since: Date, signal: AbortSignal): Promise<AssignedList[]> {
    const { username } = await restGet<{ username: string }>(api, "/user");
    const me = encodeURIComponent(username);
    const host = hostnameOf(api.host);
    const queries: { role: AssignedRole; path: string }[] = [
        { role: "review", path: `/merge_requests?scope=all&reviewer_username=${me}` },
        { role: "assigned", path: `/merge_requests?scope=assigned_to_me&not[author_username]=${me}` },
        { role: "assigned", path: "/issues?scope=assigned_to_me" },
    ];
    const range = `state=opened&order_by=updated_at&sort=asc&updated_after=${encodeURIComponent(since.toISOString())}`;
    return queries.map(({ role, path }) => async (page) => {
        signal.throwIfAborted();
        const answer = await restGetPage<RawWork>(api, `${path}&${range}&per_page=${PER_PAGE}&page=${page}`);
        const rows = answer.items.map(({ id, title, web_url, updated_at, author, references }) => ({
            // Merge requests and issues count their ids apart from each other, and so does each host.
            id: `${host}/${references.full.includes("!") ? "mr" : "issue"}-${id}/${role}`,
            at: new Date(updated_at).toISOString(),
            role,
            scope: references.full.replace(/[!#]\d+$/, ""),
            place: references.full,
            title,
            url: web_url,
            author: author === null ? null : { name: author.username, self: author.username === username },
        }));
        return { rows, last: answer.nextPage === null || rows.length < PER_PAGE };
    });
}
