/** GitLab: a merge request that waits for the owner's review, and an issue or merge request that is assigned to him. */
import { type GitLabApi, hostnameOf, projectBase, restWrite } from "@genesiscz/utils/gitlab/client";
import { HttpError } from "@genesiscz/utils/gitlab/http";
import {
    ASSIGNED_READER,
    assignedCursor,
    assignedPage,
    findAssigned,
    movedPlaces,
    noAnswer,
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
import { gitlabIssueKind } from "../../triggers/gitlab-issue";
import { gitlabMrKind } from "../../triggers/gitlab-mr";

const settingsSchema = z.strictObject({
    /** "gitlab.example.com". Without it: the host that `tools gitlab` uses. */
    host: z.string().min(1).optional(),
});

/** The GitLab tool loads on the first read only. Its client module lays the host and token sources of that tool. */
const ownApi = async (host?: string) => (await import("@app/gitlab/lib/client")).resolveApi({ host });

const noLogin = (reason: string, hostname?: string) =>
    ({
        kind: "blocked",
        code: "grant-missing",
        reason,
        fix: {
            command: `glab auth login${hostname === undefined ? "" : ` --hostname ${hostname}`}`,
            sentence: "Sign in to GitLab on this Mac.",
        },
    }) as const;

const PAGE = /^(https?:\/\/[^/]+)\/(.+?)\/-\/(merge_requests|issues)\/(\d+)(?:[/?#].*)?$/i;

/** The token is the one that this Mac has for the host of the page. `restWrite` sends a POST once. */
async function postComment(
    { page, text }: OutsideComment,
    { connect, signal }: { connect: typeof ownApi; signal: AbortSignal }
): Promise<string> {
    const at = PAGE.exec(page);

    if (at === null) {
        throw new NotSent(`${page} is no issue or merge request of GitLab.`);
    }

    const [, host, project, kind, iid] = at;
    const { api, path } = await beforeSend(async () => {
        const api = await connect(host);
        const base = projectBase({ ...api, project: decodeURIComponent(project) });
        return { api, path: `${base}/${kind.toLowerCase()}/${iid}/notes` };
    });
    stillOpen(signal);
    const note = await restWrite<{ id: number }>(api, { method: "POST", path, body: { body: text } });
    return `${page.replace(/[?#].*$/, "")}#note_${note.id}`;
}

export function gitlabIntegration(connect: (host?: string) => Promise<GitLabApi> = ownApi): Integration<"gitlab"> {
    return defineIntegration({
        id: "gitlab",
        label: "GitLab",
        glyph: "code",
        privacy: "work",
        settings: settingsSchema,
        evidence: { request: gitlabMrKind(), issue: gitlabIssueKind() },
        actions: { comment: commentAction((comment, { signal }) => postComment(comment, { connect, signal })) },
        reads: {
            everyMinutes: 10,
            scopes: "named",
            cursor: assignedCursor,
            ai: ASSIGNED_READER,
            async read({ settings, cursor, from, named, looking, limit, signal }) {
                let api: GitLabApi;

                try {
                    api = await connect(settings.host);
                } catch (error) {
                    // Its first line says what is missing; the rest is the list of the ways to add it.
                    return noLogin(error instanceof Error ? error.message.split("\n")[0] : String(error));
                }

                try {
                    const { gitLabProjectName, gitLabWork } = await import("@app/gitlab/lib/my-work");
                    const since = cursor === null ? from : new Date(cursor.at);
                    const moved = looking
                        ? null
                        : await movedPlaces({
                              integration: "gitlab",
                              named,
                              nameNow: (name) => gitLabProjectName(api, name),
                          });

                    if (moved !== null) {
                        return moved;
                    }

                    const lists = await gitLabWork({ api, since, named, looking, signal });
                    return await assignedPage({ lists, cursor, limit, named });
                } catch (error) {
                    if (error instanceof HttpError && error.status === 401) {
                        return noLogin(`${api.host} refused the token of this Mac.`, hostnameOf(api.host));
                    }

                    const blocked = noAnswer(error, api.host);

                    if (blocked !== null) {
                        return blocked;
                    }

                    throw error;
                }
            },
            find(work) {
                const { kind, role, url: target, me } = work;
                const review = role === "review";
                const on = review ? "review-done" : kind === "issue" ? "closed" : "ended";
                return findAssigned(work, { kind, target, on, ...(review ? { arg: me } : {}), effect: "finish" });
            },
        },
    });
}
