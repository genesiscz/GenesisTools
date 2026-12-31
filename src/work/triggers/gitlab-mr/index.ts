/** The gitlab-mr trigger kind: a merge request merges, is approved, gets a new commit, is closed, or its pipeline ends. */

import { glabPipelineStatus, rollupCi } from "@genesiscz/utils/git/origins/prs";
import { projectBase, resolveApi, resolveHost, restGet } from "@genesiscz/utils/gitlab/client";
import { fetchMrApprovals, fetchMrReviewersAsked } from "@genesiscz/utils/gitlab/merge-requests";
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { observePr, PR_EVENTS, type PrFacts, readOnce, untilAborted } from "../read";

export interface MrTarget {
    /** "https://gitlab.example.com" */
    host: string;
    /** "group/sub/project" */
    project: string;
    iid: number;
}

/** The reads this kind makes; a test passes fakes. */
export interface GitLabMrReaders {
    /** The host of a short "group/project!17": GITLAB_HOST, the default host or glab's. Throws when none is set. */
    host(): string;
    /** pipeline: GitLab's status of the head pipeline (success, failed, running, …); null without one. */
    mr(target: MrTarget): Promise<{ state: string; sha: string; pipeline: string | null }>;
    approvals(target: MrTarget): Promise<{ approved: boolean; approvedBy: string[] }>;
    reviewersAsked(target: MrTarget): Promise<string[]>;
}

const URL_SHAPE = /^(https?:\/\/[^/]+)\/(.+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i;
const SHORT_SHAPE = /^([\w.-]+(?:\/[\w.-]+)+)!(\d+)$/;

export function parseMrTarget(url: string): MrTarget | null {
    const match = URL_SHAPE.exec(url.trim());
    return match === null ? null : { host: match[1].toLowerCase(), project: match[2], iid: Number(match[3]) };
}

function mrUrl(target: MrTarget): string {
    return `${target.host}/${target.project}/-/merge_requests/${target.iid}`;
}

/** The facts a poll reads from one MR request: no notes, no diff. */
interface RawMrFacts {
    state: string;
    sha: string;
    head_pipeline?: { status?: string } | null;
}

async function projectApi(target: MrTarget) {
    return { ...(await resolveApi({ host: target.host })), project: target.project };
}

export const GITLAB_READERS: GitLabMrReaders = {
    host: () => resolveHost(),
    mr: async (target) => {
        const api = await projectApi(target);
        const mr = await restGet<RawMrFacts>(api, `${projectBase(api)}/merge_requests/${target.iid}`);
        return { state: mr.state, sha: mr.sha, pipeline: mr.head_pipeline?.status ?? null };
    },
    approvals: async (target) => fetchMrApprovals(await projectApi(target), target.iid),
    reviewersAsked: async (target) => fetchMrReviewersAsked(await projectApi(target), target.iid),
};

export function gitlabMrKind(readers: GitLabMrReaders = GITLAB_READERS): TriggerKind {
    const mrOnce = readOnce<Awaited<ReturnType<GitLabMrReaders["mr"]>>>();
    const approvalsOnce = readOnce<Awaited<ReturnType<GitLabMrReaders["approvals"]>>>();

    return {
        id: "gitlab-mr",
        label: "GitLab MR",
        events: PR_EVENTS,
        network: true,
        accepts: (input) => URL_SHAPE.test(input.trim()) || SHORT_SHAPE.test(input.trim()),
        async normalize(input) {
            const parsed = parseMrTarget(input);

            if (parsed !== null) {
                return { ok: true, target: mrUrl(parsed), label: `${parsed.project}!${parsed.iid}` };
            }

            const short = SHORT_SHAPE.exec(input.trim());

            if (short === null) {
                return { ok: false, error: `${input} is not a GitLab MR: give its URL or group/project!<iid>.` };
            }

            try {
                const target = { host: readers.host(), project: short[1], iid: Number(short[2]) };
                return { ok: true, target: mrUrl(target), label: `${target.project}!${target.iid}` };
            } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : String(error) };
            }
        },
        async observe(def, previous, { signal }) {
            const target = parseMrTarget(def.target);

            if (target === null) {
                return { ok: false, error: `${def.target} is not a GitLab MR URL`, retryable: false };
            }

            const mr = await untilAborted(
                signal,
                mrOnce(def.target, () => readers.mr(target), signal)
            );
            const facts: PrFacts = {
                name: `${target.project}!${target.iid}`,
                state: mr.state === "merged" ? "merged" : mr.state === "closed" ? "closed" : "open",
                sha: mr.sha,
                approvals: async () => {
                    const read = await untilAborted(
                        signal,
                        approvalsOnce(def.target, () => readers.approvals(target), signal)
                    );
                    // GitLab calls an MR with no approval rule approved before anyone looked: only a person counts,
                    // and the MR's rules must be met as well.
                    return { by: read.approvedBy, decided: read.approved && read.approvedBy.length > 0 };
                },
                reviewersAsked: () => untilAborted(signal, readers.reviewersAsked(target)),
                ci: async () => rollupCi([glabPipelineStatus(mr.pipeline)]),
            };
            return observePr(def, previous, facts);
        },
    };
}
