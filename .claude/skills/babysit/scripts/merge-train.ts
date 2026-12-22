#!/usr/bin/env bun
/**
 * The table a merge train starts from: every open PR that is not a draft, with what decides its place in the train.
 * Read-only. A view of review-state.ts, which holds the rules.
 *
 *   bun merge-train.ts [--repo <owner/name>] [--drafts] [--json] [--ack <id>]...
 *
 * --ack takes the id of a review or a PR comment that was read and settled. A PR is READY when the CI of its head is
 * green, nothing blocks a merge (`mergeBlockers`), and no reviewer is at work on the head or still owes the PR its
 * first review. A review of an older head is enough: a merge does not wait for the review of the last judged fix.
 *
 * Proposed order (printed last): ready PRs that merge clean, smallest first; then ready PRs that conflict, each
 * resolved once against the base that already holds the first group; then stacks bottom-up, each child only when its
 * own gate and its parent's pass.
 */
import { mapPool } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    ciOf,
    type Gh,
    ghUntil,
    graphql,
    hiddenFailures,
    mergeBlockers,
    openThreads,
    type Reviewer,
    type ReviewSnapshot,
    readPr,
    readRecentReviewers,
    repoVariables,
    reviewersOf,
} from "./review-state";
import { flag, flagValues, has } from "./run";

export function trainRow(
    pr: ReviewSnapshot,
    reviewers: readonly Reviewer[],
    options: { trunk: string; acknowledged?: ReadonlySet<string> }
) {
    const ci = ciOf(pr, reviewers);
    const blockers = mergeBlockers(pr, reviewers, options.acknowledged);
    const waits = reviewers
        .filter(({ head, expected, reviewedPr }) => head === "running" || (head === "none" && expected && !reviewedPr))
        .map(({ login }) => login);
    return {
        number: pr.number,
        title: pr.title,
        base: pr.base,
        head: pr.branch,
        fork: pr.fork,
        stacked: pr.base !== options.trunk,
        mergeable: pr.mergeable,
        lines: pr.lines,
        ci,
        reviewers: Object.fromEntries(reviewers.map(({ login, text }) => [login, text])),
        open: openThreads(pr).length,
        blockers,
        hiddenFailures: hiddenFailures(pr),
        waits,
        ready: ci === "SUCCESS" && blockers.length === 0 && waits.length === 0,
    };
}

export type TrainRow = ReturnType<typeof trainRow>;

/**
 * The proposed order (ready PRs, clean ones first, smallest first, stacks bottom-up) and the PRs whose bases loop or
 * sit on a loop. A stacked PR joins only when its own gate passes and its parent joins too.
 */
export function trainOrder(rows: readonly TrainRow[], trunk: string): { order: TrainRow[]; cyclic: Set<number> } {
    // A head name is unique only inside one repository: a fork's branch is never the parent of a base with that name.
    const heads = new Map(rows.filter((row) => !row.fork && row.head !== trunk).map((row) => [row.head, row]));
    const parentOf = (row: TrainRow) => (row.base === trunk ? undefined : heads.get(row.base));
    const cyclic = new Set<number>();
    const depths = new Map<number, number>();
    // Null for a PR whose bases loop, and for every PR stacked on such a loop.
    const depth = (row: TrainRow, seen = new Set<number>()): number | null => {
        const parent = parentOf(row);

        if (!parent) {
            return 0;
        }

        if (parent === row || seen.has(parent.number)) {
            cyclic.add(row.number);
            return null;
        }

        const above = depth(parent, seen.add(row.number));

        if (above === null) {
            cyclic.add(row.number);
            return null;
        }

        return above + 1;
    };

    for (const row of rows) {
        const found = depth(row);

        if (found !== null) {
            depths.set(row.number, found);
        }
    }

    const orderable = (row: TrainRow): boolean => {
        const parent = parentOf(row);
        return row.ready && !cyclic.has(row.number) && (!parent || orderable(parent));
    };
    const order = rows
        .filter(orderable)
        .sort(
            (a, b) =>
                (depths.get(a.number) ?? 0) - (depths.get(b.number) ?? 0) ||
                Number(a.mergeable !== "MERGEABLE") - Number(b.mergeable !== "MERGEABLE") ||
                a.lines - b.lines
        );

    return { order, cyclic };
}

async function openPrs(
    repo: string,
    gh: Gh
): Promise<{ trunk: string; prs: Array<{ number: number; isDraft: boolean }> }> {
    const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequests(states:OPEN,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{number isDraft}}}}`;
    const variables: Record<string, string> = repoVariables(repo);
    const prs: Array<{ number: number; isDraft: boolean }> = [];

    for (;;) {
        const { repository } = await graphql<{ repository: OpenPage }>(gh, query, variables);
        const { nodes, pageInfo } = repository.pullRequests;
        prs.push(...nodes);

        if (!pageInfo.hasNextPage || !pageInfo.endCursor) {
            return { trunk: repository.defaultBranchRef.name, prs };
        }

        variables.after = pageInfo.endCursor;
    }
}

interface OpenPage {
    defaultBranchRef: { name: string };
    pullRequests: {
        nodes: Array<{ number: number; isDraft: boolean }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
}

async function main(): Promise<void> {
    const gh = ghUntil(Date.now() + 300_000);
    const repo =
        flag("--repo") ?? (await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
    const [{ trunk, prs }, recent] = await Promise.all([openPrs(repo, gh), readRecentReviewers({ repo, gh })]);
    const acknowledged = new Set(flagValues("--ack"));
    // A PR that cannot be read ends the command: a table with a hole could put its child first.
    const rows = await mapPool({
        items: prs.filter((pr) => has("--drafts") || !pr.isDraft),
        jobs: 6,
        task: async ({ number }) => {
            const pr = await readPr({ repo, pr: number, gh });
            return trainRow(pr, reviewersOf(pr, recent), { trunk, acknowledged });
        },
    });
    const { order, cyclic } = trainOrder(rows, trunk);

    if (has("--json")) {
        console.log(
            SafeJSON.stringify(
                { repo, trunk, rows, order: order.map((row) => row.number), invalidStacks: [...cyclic] },
                { strict: true, space: 2 }
            )
        );
        return;
    }

    for (const row of rows.sort((a, b) => a.number - b.number)) {
        const reviewers = Object.entries(row.reviewers).map(([login, text]) => `${login} ${text}`);
        const why = [
            ...row.hiddenFailures.map((job) => `a step failed in the green job ${job}`),
            ...row.blockers,
            ...row.waits.map((login) => `waits for ${login}`),
        ];
        console.log(
            `#${row.number} ${row.ready ? "READY" : "wait "} base=${row.base} ${row.mergeable} ${row.lines} lines ci=${row.ci} open=${row.open} | ${reviewers.join("; ") || "no reviewer"} | ${row.title.slice(0, 70)}${why.map((line) => `\n      ${line}`).join("")}`
        );
    }

    console.log(
        `\nproposed order: ${order.map((row) => `#${row.number}`).join(" -> ") || "(nothing passes the gate)"}`
    );

    if (cyclic.size > 0) {
        console.log(
            `invalid stack (the bases loop, left out of the order): ${[...cyclic].map((number) => `#${number}`).join(", ")}`
        );
    }
}

if (import.meta.main) {
    await main();
}
