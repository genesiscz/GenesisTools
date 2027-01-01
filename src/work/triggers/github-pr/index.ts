/** The github-pr trigger kind: a pull request merges, is approved, gets a new commit, is closed, or its checks end. */
import { homedir } from "node:os";
import { PLAIN_OUTPUT_ENV } from "@genesiscz/utils/cli";
import { type CiStatus, ghCheckStatus, rollupCi } from "@genesiscz/utils/git/origins/prs";
import { spawnRunnerWith } from "@genesiscz/utils/git/origins/runner";
import type { CommandRunner } from "@genesiscz/utils/git/origins/types";
import { getGitHubToken } from "@genesiscz/utils/github/octokit";
import { readPrFields } from "@genesiscz/utils/github/pr-fields";
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { observePr, PR_EVENTS, readOnce, untilAborted } from "../read";

export interface PrTarget {
    /** "github.com" */
    host: string;
    owner: string;
    repo: string;
    number: number;
}

export interface GitHubPrView {
    /** gh's OPEN, MERGED or CLOSED. */
    state: string;
    headRefOid: string;
    /** gh's APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or "". */
    reviewDecision: string;
    /** The newest review of each reviewer. */
    latestReviews: { login: string; state: string }[];
    /** The logins and team names whose review is still asked for. A review that comes in takes its reviewer out. */
    reviewRequests: string[];
    /** The head commit's checks (statusCheckRollup) rolled into one status; null without checks. */
    ci: CiStatus | null;
}

/** The reads this kind makes; a test passes a fake. */
export interface GitHubPrReaders {
    pr(target: PrTarget): Promise<GitHubPrView>;
}

const URL_SHAPE = /^https?:\/\/([^/]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const SHORT_SHAPE = /^([\w.-]+)\/([\w.-]+)#(\d+)$/;
const PR_FIELDS = [
    "state",
    "mergedAt",
    "reviewDecision",
    "headRefOid",
    "latestReviews",
    "reviewRequests",
    "statusCheckRollup",
] as const;

export function parsePrTarget(url: string): PrTarget | null {
    const match = URL_SHAPE.exec(url.trim());
    return match === null
        ? null
        : { host: match[1].toLowerCase(), owner: match[2], repo: match[3], number: Number(match[4]) };
}

function prUrl(target: PrTarget): string {
    return `https://${target.host}/${target.owner}/${target.repo}/pull/${target.number}`;
}

function text(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function reviewsOf(value: unknown): GitHubPrView["latestReviews"] {
    if (!Array.isArray(value)) {
        return [];
    }

    return value.flatMap((review: unknown) => {
        if (typeof review !== "object" || review === null) {
            return [];
        }

        const author = "author" in review && typeof review.author === "object" ? review.author : null;
        const login = author !== null && "login" in author ? text(author.login) : "";
        const state = "state" in review ? text(review.state) : "";
        return login.length > 0 ? [{ login, state }] : [];
    });
}

/** gh gives a user as { login } and a team as { name, slug }. */
function requestsOf(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }

    return value.flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) {
            return [];
        }

        const name = "login" in entry ? text(entry.login) : "name" in entry ? text(entry.name) : "";
        return name.length > 0 ? [name] : [];
    });
}

/** gh's statusCheckRollup (check runs and status contexts) as one status: a failed check wins over a running one. */
function ciOf(value: unknown): CiStatus | null {
    if (!Array.isArray(value)) {
        return null;
    }

    return rollupCi(
        value.flatMap((entry: unknown) =>
            typeof entry === "object" && entry !== null
                ? [ghCheckStatus(Object.fromEntries(Object.entries(entry)))]
                : []
        )
    );
}

/** `gh` puts a token of the environment before its own login; a trigger reads with the login that found the request. */
export function ghRunner(): CommandRunner {
    const token = getGitHubToken("prefer-gh-cli");
    return spawnRunnerWith({ ...PLAIN_OUTPUT_ENV, ...(token === undefined ? {} : { GH_TOKEN: token }) });
}

export const GITHUB_READERS: GitHubPrReaders = {
    async pr(target) {
        const repo =
            target.host === "github.com"
                ? `${target.owner}/${target.repo}`
                : `${target.host}/${target.owner}/${target.repo}`;
        const { value } = await readPrFields({
            input: String(target.number),
            fields: PR_FIELDS,
            cwd: homedir(),
            repo,
            maxCacheAgeSeconds: 60,
            run: ghRunner(),
        });

        if (value.pr === null) {
            throw new Error(`GitHub has no PR ${repo}#${target.number}`);
        }

        return {
            state: text(value.pr.state),
            headRefOid: text(value.pr.headRefOid),
            reviewDecision: text(value.pr.reviewDecision),
            latestReviews: reviewsOf(value.pr.latestReviews),
            reviewRequests: requestsOf(value.pr.reviewRequests),
            ci: ciOf(value.pr.statusCheckRollup),
        };
    },
};

/**
 * GitHub's verdict on the review as a whole. reviewDecision is empty on a repository that requires no review: then a
 * standing request for changes still says no, and otherwise there is no verdict (null).
 */
export function reviewVerdict(pr: Pick<GitHubPrView, "reviewDecision" | "latestReviews">): boolean | null {
    const decision = pr.reviewDecision.toUpperCase();

    if (decision === "APPROVED") {
        return true;
    }

    if (decision.length > 0 || pr.latestReviews.some((review) => review.state === "CHANGES_REQUESTED")) {
        return false;
    }

    return null;
}

export function githubPrKind(readers: GitHubPrReaders = GITHUB_READERS): TriggerKind {
    const once = readOnce<GitHubPrView>();

    return {
        id: "github-pr",
        label: "GitHub PR",
        events: PR_EVENTS,
        network: true,
        accepts: (input) => URL_SHAPE.test(input.trim()) || SHORT_SHAPE.test(input.trim()),
        async normalize(input) {
            const short = SHORT_SHAPE.exec(input.trim());
            const target =
                parsePrTarget(input) ??
                (short === null
                    ? null
                    : { host: "github.com", owner: short[1], repo: short[2], number: Number(short[3]) });

            if (target === null) {
                return { ok: false, error: `${input} is not a GitHub PR: give its URL or owner/repo#<number>.` };
            }

            return { ok: true, target: prUrl(target), label: `${target.owner}/${target.repo}#${target.number}` };
        },
        async observe(def, previous, { signal }) {
            const target = parsePrTarget(def.target);

            if (target === null) {
                return { ok: false, error: `${def.target} is not a GitHub PR URL`, retryable: false };
            }

            const pr = await untilAborted(
                signal,
                once(def.target, () => readers.pr(target), signal)
            );
            const state = pr.state.toUpperCase();
            return observePr(def, previous, {
                name: `${target.owner}/${target.repo}#${target.number}`,
                state: state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open",
                sha: pr.headRefOid,
                approvals: async () => ({
                    by: pr.latestReviews.filter((review) => review.state === "APPROVED").map((review) => review.login),
                    decided: reviewVerdict(pr),
                }),
                reviewersAsked: async () => pr.reviewRequests,
                ci: async () => pr.ci,
            });
        },
    };
}
