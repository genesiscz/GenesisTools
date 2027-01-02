/** Open merge requests and issues that wait for the owner of the token. It only reads. */
import { type GitLabApi, hostnameOf, restGet, restGetPage } from "@genesiscz/utils/gitlab/client";
import { HttpError } from "@genesiscz/utils/gitlab/http";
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

/** The project's "group/name" as it is now; null when there is none for this token. */
export async function gitLabProjectName(api: GitLabApi, name: string): Promise<string | null> {
    try {
        return (await restGet<{ path_with_namespace: string }>(api, `/projects/${encodeURIComponent(name)}`))
            .path_with_namespace;
    } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
            return null;
        }

        throw error;
    }
}

/** The login of the token. */
export async function gitLabLogin(api: GitLabApi): Promise<string> {
    return (await restGet<{ username: string }>(api, "/user")).username;
}

/**
 * What changed at `since` or later. named: the projects that he named; only there a review is looked at closer. A look
 * lists every project of the host, and a real run asks each named project for its own lists.
 */
export async function gitLabWork(ask: {
    api: GitLabApi;
    /** The login of the token. */
    me: string;
    since: Date;
    named: ReadonlySet<string>;
    looking: boolean;
    signal: AbortSignal;
}): Promise<AssignedList[]> {
    const { api, me, named, looking, signal } = ask;
    const user = encodeURIComponent(me);
    const host = hostnameOf(api.host);
    const roots = looking ? [""] : [...named].map((project) => `/projects/${encodeURIComponent(project)}`);
    const queries: { role: AssignedRole; path: string }[] = roots.flatMap((root) => [
        { role: "review", path: `${root}/merge_requests?scope=all&reviewer_username=${user}` },
        { role: "assigned", path: `${root}/merge_requests?scope=assigned_to_me&not[author_username]=${user}` },
        { role: "assigned", path: `${root}/issues?scope=assigned_to_me` },
    ]);
    const isNamed = new Set([...named].map((project) => project.toLowerCase()));
    const range = `state=opened&order_by=updated_at&sort=asc&updated_after=${encodeURIComponent(ask.since.toISOString())}`;

    async function workOf(raw: RawWork, role: AssignedRole): Promise<AssignedWork> {
        const { id, iid, title, web_url, updated_at, author, references } = raw;
        const kind = references.full.includes("!") ? "request" : "issue";
        const scope = references.full.replace(/[!#]\d+$/, "");
        // The list also gives the requests that he reviewed already, and only this read tells them apart.
        const reviewed =
            role === "review" &&
            isNamed.has(scope.toLowerCase()) &&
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
