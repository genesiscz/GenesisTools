/** The gitlab-issue trigger kind: an issue is closed. */
import { projectBase, resolveApi, restGet } from "@genesiscz/utils/gitlab/client";
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { issueKind } from "../read";

interface IssueTarget {
    /** "https://gitlab.example.com" */
    host: string;
    project: string;
    iid: number;
}

/** The read this kind makes; a test passes a fake. */
export type GitLabIssueReader = (target: IssueTarget) => Promise<{ state: string }>;

/** A newer GitLab gives an issue the page of a work item. */
const URL_SHAPE = /^(https?:\/\/[^/]+)\/(.+?)\/-\/(?:issues|work_items)\/(\d+)(?:[/?#].*)?$/i;

const read: GitLabIssueReader = async ({ host, project, iid }) => {
    const api = { ...(await resolveApi({ host })), project };
    return restGet<{ state: string }>(api, `${projectBase(api)}/issues/${iid}`);
};

export function gitlabIssueKind(reader: GitLabIssueReader = read): TriggerKind {
    return issueKind<IssueTarget>({
        id: "gitlab-issue",
        label: "GitLab issue",
        parse(input) {
            const match = URL_SHAPE.exec(input);

            if (match === null) {
                return null;
            }

            const [, base, project, iid] = match;
            const host = base.toLowerCase();
            const target = { host, project, iid: Number(iid) };
            return { target, url: `${host}/${project}/-/issues/${iid}`, name: `${project}#${iid}` };
        },
        closed: async (target) => ((await reader(target)).state === "closed" ? "was closed" : null),
    });
}
