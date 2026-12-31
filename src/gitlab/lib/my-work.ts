/** Open merge requests and issues that wait for the owner of the token. It only reads. */
import { type GitLabApi, hostnameOf, restGet, restGetPage } from "@genesiscz/utils/gitlab/client";
import { fetchMrReviewersAsked } from "@genesiscz/utils/gitlab/merge-requests";
import type { AssignedList, AssignedRole, AssignedWork } from "@genesiscz/utils/work/integrations/assigned";

interface RawWork {
    id: number;
    iid: number;
    title: string;
    web_url: string;
    updated_at: string;
    author: { username: string } | null;
    /** full: "group/project!12" or "group/project#12" */
    references: { full: string };
}

const PER_PAGE = 100;

/** What changed at `since` or later. named: the projects that he named; only there a review is looked at closer. */
export async function gitLabWork(ask: {
    api: GitLabApi;
    since: Date;
    named: ReadonlySet<string>;
    signal: AbortSignal;
}): Promise<AssignedList[]> {
    const { api, named, signal } = ask;
    const { username: me } = await restGet<{ username: string }>(api, "/user");
    const user = encodeURIComponent(me);
    const host = hostnameOf(api.host);
    const queries: { role: AssignedRole; path: string }[] = [
        { role: "review", path: `/merge_requests?scope=all&reviewer_username=${user}` },
        { role: "assigned", path: `/merge_requests?scope=assigned_to_me&not[author_username]=${user}` },
        { role: "assigned", path: "/issues?scope=assigned_to_me" },
    ];
    const range = `state=opened&order_by=updated_at&sort=asc&updated_after=${encodeURIComponent(ask.since.toISOString())}`;

    async function workOf(raw: RawWork, role: AssignedRole): Promise<AssignedWork> {
        const { id, iid, title, web_url, updated_at, author, references } = raw;
        const kind = references.full.includes("!") ? "request" : "issue";
        const scope = references.full.replace(/[!#]\d+$/, "");
        // The list also gives the requests that he reviewed already, and only this read tells them apart.
        const reviewed =
            role === "review" &&
            named.has(scope) &&
            !(await fetchMrReviewersAsked({ ...api, project: scope }, iid)).includes(me);
        return {
            // Merge requests and issues count their ids apart from each other, and so does each host.
            id: `${host}/${kind === "request" ? "mr" : "issue"}-${id}/${role}`,
            at: new Date(updated_at).toISOString(),
            role,
            scope,
            place: references.full,
            title,
            url: web_url,
            author: author === null ? null : { name: author.username, self: author.username === me },
            kind,
            me,
            ...(reviewed ? { reviewed } : {}),
        };
    }

    return queries.map(({ role, path }) => async (page) => {
        signal.throwIfAborted();
        const answer = await restGetPage<RawWork>(api, `${path}&${range}&per_page=${PER_PAGE}&page=${page}`);
        const rows = await Promise.all(answer.items.map((raw) => workOf(raw, role)));
        return { rows, last: answer.nextPage === null || rows.length < PER_PAGE };
    });
}
