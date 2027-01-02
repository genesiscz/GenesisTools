/** GitLab: a merge request that waits for the owner's review, and an issue or merge request that is assigned to him. */
import { type GitLabApi, hostnameOf } from "@genesiscz/utils/gitlab/client";
import { HttpError } from "@genesiscz/utils/gitlab/http";
import {
    assignedCursor,
    assignedPage,
    cursorOf,
    findAssigned,
    movedPlaces,
    noAnswer,
} from "@genesiscz/utils/work/integrations/assigned";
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

export function gitlabIntegration(connect: (host?: string) => Promise<GitLabApi> = ownApi): Integration<"gitlab"> {
    return defineIntegration({
        id: "gitlab",
        label: "GitLab",
        glyph: "code",
        privacy: "work",
        settings: settingsSchema,
        evidence: { request: gitlabMrKind(), issue: gitlabIssueKind() },
        reads: {
            everyMinutes: 10,
            scopes: "named",
            cursor: assignedCursor,
            async read({ settings, cursor, from, named, looking, limit, signal }) {
                let api: GitLabApi;

                try {
                    api = await connect(settings.host);
                } catch (error) {
                    // Its first line says what is missing; the rest is the list of the ways to add it.
                    return noLogin(error instanceof Error ? error.message.split("\n")[0] : String(error));
                }

                try {
                    const { gitLabLogin, gitLabProjectName, gitLabWork } = await import("@app/gitlab/lib/my-work");
                    const me = await gitLabLogin(api);
                    const reader = `${hostnameOf(api.host)}/${me}`;
                    const after = cursorOf(cursor, reader);
                    const since = after === null ? from : new Date(after.at);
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

                    const lists = await gitLabWork({ api, me, since, named, looking, signal });
                    return await assignedPage({ lists, cursor, reader, limit, named });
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
