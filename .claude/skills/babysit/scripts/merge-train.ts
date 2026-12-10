#!/usr/bin/env bun
/**
 * The table a merge train starts from: every open PR that is not a draft, with what decides its place in the train.
 * Read-only (GitHub GraphQL through gh).
 *
 *   bun merge-train.ts [--repo <owner/name>] [--drafts] [--json]
 *
 * Per PR: its base (a branch other than the default one is a stack parent), whether it merges into that base, the
 * newest review of each bot and whether it is of the current head, the CI state of the head, and the open review
 * threads by severity. The gate of 2026-12-02: the bot approved the head, CI is green on it, and no open thread is
 * Critical, High or Security. A PR that passes is "ready"; size only decides the order.
 *
 * Proposed order (printed last): ready PRs that merge clean, smallest first; then ready PRs that conflict, each
 * resolved once against the base that already holds the first group; then stacks bottom-up.
 */
import { classifyReviewComment } from "@app/github/lib/review-threads";
import { SafeJSON } from "@genesiscz/utils/json";
import { flag, has } from "./run";

interface Thread {
    isResolved: boolean;
    comments: { nodes: { author: { login: string } | null; body: string }[] };
}

export interface Pr {
    number: number;
    title: string;
    isDraft: boolean;
    baseRefName: string;
    headRefName: string;
    headRefOid: string;
    isCrossRepository: boolean;
    mergeable: string;
    additions: number;
    deletions: number;
    reviews: {
        nodes: { author: { login: string } | null; state: string; commit: { oid: string } | null }[];
        pageInfo: { hasPreviousPage: boolean };
    };
    commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
    reviewThreads: { nodes: Thread[]; pageInfo: { hasNextPage: boolean } };
}

async function gh(args: string[]): Promise<string> {
    const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);

    if (code !== 0) {
        throw new Error(`gh ${args[0]} failed: ${err.trim()}`);
    }

    return out;
}

export function trainRows(
    prs: readonly Pr[],
    input: { trunk: string; reviewers: ReadonlySet<string>; drafts?: boolean }
) {
    return prs
        .filter((pr) => input.drafts || !pr.isDraft)
        .map((pr) => {
            const open = pr.reviewThreads.nodes.filter((thread) => !thread.isResolved);
            // A page the query did not read could hold the blocker, or the bot's newest review: such a PR is never ready.
            const complete = !pr.reviewThreads.pageInfo.hasNextPage && !pr.reviews.pageInfo.hasPreviousPage;
            const severities: Record<string, number> = {};
            let blocking = 0;

            for (const thread of open) {
                const { severity, category } = classifyReviewComment(thread.comments.nodes[0]?.body ?? "");
                const label = category === "security" ? "security" : severity;
                severities[label] = (severities[label] ?? 0) + 1;

                if (severity === "high" || category === "security") {
                    blocking++;
                }
            }

            const bots = new Map<string, string>();

            for (const review of pr.reviews.nodes) {
                const login = review.author?.login ?? "";

                if (input.reviewers.has(login)) {
                    bots.set(login, `${review.state}${review.commit?.oid === pr.headRefOid ? "@head" : "@old"}`);
                }
            }

            const ci = pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? "NONE";
            const approvedHead = [...bots.values()].some((state) => state === "APPROVED@head");

            return {
                number: pr.number,
                title: pr.title,
                base: pr.baseRefName,
                head: pr.headRefName,
                fork: pr.isCrossRepository,
                stacked: pr.baseRefName !== input.trunk,
                mergeable: pr.mergeable,
                lines: pr.additions + pr.deletions,
                ci,
                bots: Object.fromEntries(bots),
                open: open.length,
                severities,
                blocking,
                complete,
                ready: complete && approvedHead && ci === "SUCCESS" && blocking === 0,
            };
        });
}

export type TrainRow = ReturnType<typeof trainRows>[number];

/** The proposed order (ready PRs, clean ones first, smallest first, stacks bottom-up) and the PRs whose bases loop. */
export function trainOrder(rows: readonly TrainRow[], trunk: string): { order: TrainRow[]; cyclic: Set<number> } {
    // A head name is unique only inside one repository: a fork's branch is never the parent of a base with that name.
    const heads = new Map(rows.filter((row) => !row.fork && row.head !== trunk).map((row) => [row.head, row]));
    const cyclic = new Set<number>();
    const depth = (row: TrainRow, seen = new Set<number>()): number => {
        const parent = row.base === trunk ? undefined : heads.get(row.base);

        if (!parent) {
            return 0;
        }

        if (parent === row || seen.has(parent.number)) {
            cyclic.add(row.number);
            return 0;
        }

        return depth(parent, seen.add(row.number)) + 1;
    };

    for (const row of rows) {
        depth(row);
    }

    const order = rows
        .filter((row) => !cyclic.has(row.number) && (row.ready || (row.stacked && heads.get(row.base)?.ready)))
        .sort(
            (a, b) =>
                depth(a) - depth(b) ||
                Number(a.mergeable !== "MERGEABLE") - Number(b.mergeable !== "MERGEABLE") ||
                a.lines - b.lines
        );

    return { order, cyclic };
}

async function main(): Promise<void> {
    const repo =
        flag("--repo") ?? (await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
    const [owner, name] = repo.split("/");
    const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequests(states:OPEN,first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{number title isDraft baseRefName headRefName headRefOid isCrossRepository mergeable additions deletions reviews(last:100){pageInfo{hasPreviousPage} nodes{author{login} state commit{oid}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(first:1){nodes{author{login} body}}}}}}}}`;
    const allPrs: Pr[] = [];
    let trunk = "";
    let after: string | null = null;

    for (;;) {
        const data = SafeJSON.parse(
            await gh([
                "api",
                "graphql",
                "-f",
                `query=${query}`,
                "-f",
                `owner=${owner}`,
                "-f",
                `name=${name}`,
                ...(after ? ["-f", `after=${after}`] : []),
            ]),
            { strict: true }
        ).data.repository;
        trunk = data.defaultBranchRef.name;
        allPrs.push(...(data.pullRequests.nodes as Pr[]));

        if (!data.pullRequests.pageInfo.hasNextPage) {
            break;
        }

        after = data.pullRequests.pageInfo.endCursor;
    }

    // The accounts whose approval opens the gate: a login that merely contains "bot" is an ordinary user.
    const REVIEWERS = new Set(
        (flag("--bots") ?? "eve-bot-lovinka,coderabbitai,coderabbitai[bot]")
            .split(",")
            .map((login) => login.trim())
            .filter((login) => login !== "")
    );
    const rows = trainRows(allPrs, { trunk, reviewers: REVIEWERS, drafts: has("--drafts") });
    const { order, cyclic } = trainOrder(rows, trunk);

    if (has("--json")) {
        console.log(
            SafeJSON.stringify(
                { repo, trunk, rows, order: order.map((row) => row.number), invalidStacks: [...cyclic] },
                { strict: true, space: 2 }
            )
        );
    } else {
        for (const row of [...rows].sort((a, b) => a.number - b.number)) {
            const severities = Object.entries(row.severities)
                .map(([key, count]) => `${count} ${key}`)
                .join(", ");
            const bots = Object.entries(row.bots)
                .map(([login, state]) => `${login.replace("[bot]", "")} ${state}`)
                .join("; ");
            console.log(
                `#${row.number} ${row.ready ? "READY" : row.complete ? "wait " : "INCOMPLETE"} base=${row.base} ${row.mergeable} ${row.lines} lines ci=${row.ci} open=${row.open}${severities ? ` (${severities})` : ""} | ${bots || "no bot review"} | ${row.title.slice(0, 70)}`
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
}

if (import.meta.main) {
    await main();
}
