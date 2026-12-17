#!/usr/bin/env bun
/**
 * The table a merge train starts from: every open PR that is not a draft, with what decides its place in the train.
 * Read-only (GitHub GraphQL through gh).
 *
 *   bun merge-train.ts [--repo <owner/name>] [--drafts] [--json]
 *
 *   bun merge-train.ts --ack-body <review id> …   (repeatable) a review whose body findings are fixed and answered
 *
 * Per PR: its base (a branch other than the default one is a stack parent), whether it merges into that base, the
 * newest review of each bot and whether it is of the current head, the CI state of the head, and the open review
 * threads by severity. The gate of 2026-12-02: the bot approved the head, CI is green on it, and no open thread and no
 * finding a review keeps in its body outside the diff is Critical, High or Security. Only a severity a named reviewer
 * declared blocks; the word heuristic and other accounts' threads are shown, never counted. A PR that passes is
 * "ready"; size only decides the order.
 *
 * Proposed order (printed last): ready PRs that merge clean, smallest first; then ready PRs that conflict, each
 * resolved once against the base that already holds the first group; then stacks bottom-up, each child only when its
 * own gate and its parent's pass.
 */
import { classifyReviewComment, declaredReviewClass } from "@app/github/lib/review-threads";
import { SafeJSON } from "@genesiscz/utils/json";
import { flag, has } from "./run";

interface Thread {
    isResolved: boolean;
    comments: { nodes: { author: { login: string } | null; body: string }[] };
}

interface Review {
    id: string;
    author: { login: string } | null;
    state: string;
    commit: { oid: string } | null;
    /** Read only for a PR that passes the rest of the gate (`main` asks for it then), so the list query stays small. */
    body?: string;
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
    reviews: { nodes: Review[]; pageInfo: { hasPreviousPage: boolean } };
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

/** Where a review keeps findings that have no thread: CodeRabbit's "Outside diff range" block, an "Outside diff" badge in its newer layout. */
export const OUTSIDE_DIFF = /Outside diff|outside the diff/i;
/** What ends that block: the next part of the review body. */
const BODY_PART_END =
    /Prompt to fix all issues|Nitpick comments|Additional comments|Duplicate comments|Review details|^---$/im;

/** A finding blocks the train only when its reviewer declared it Critical, High or Security; words never block. */
function declaresBlocker(text: string): boolean {
    const declared = declaredReviewClass(text);
    return declared !== null && (declared.severity === "high" || declared.category === "security");
}

/** How many findings outside the diff a review body declares Critical, High or Security. */
export function bodyBlockers(body: string): number {
    const start = body.search(OUTSIDE_DIFF);

    if (start === -1) {
        return 0;
    }

    const rest = body.slice(start);
    const end = rest.slice(1).search(BODY_PART_END);
    const block = end === -1 ? rest : rest.slice(0, end + 1);
    // One finding per list item (newer layout) or per "`12-20`:" line range (older layout); its header is any line.
    return block
        .split(/<li>|^`\d+(?:-\d+)?`:/m)
        .filter((finding) => finding.split("\n").some((line) => declaresBlocker(line))).length;
}

export function trainRows(
    prs: readonly Pr[],
    input: {
        trunk: string;
        reviewers: ReadonlySet<string>;
        drafts?: boolean;
        /** Reviews whose body findings were fixed and answered (`--ack-body`, as in audit-reviews.ts). */
        acknowledgedBodies?: ReadonlySet<string>;
    }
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
                const first = thread.comments.nodes[0];
                const { severity, category } = classifyReviewComment(first?.body ?? "");
                const label = category === "security" ? "security" : severity;
                severities[label] = (severities[label] ?? 0) + 1;

                if (input.reviewers.has(first?.author?.login ?? "") && declaresBlocker(first?.body ?? "")) {
                    blocking++;
                }
            }

            const bodyFindings = pr.reviews.nodes
                .filter(
                    (review) =>
                        input.reviewers.has(review.author?.login ?? "") &&
                        !input.acknowledgedBodies?.has(review.id) &&
                        bodyBlockers(review.body ?? "") > 0
                )
                .map((review) => review.id);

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
                bodyFindings,
                complete,
                ready: complete && approvedHead && ci === "SUCCESS" && blocking === 0 && bodyFindings.length === 0,
            };
        });
}

export type TrainRow = ReturnType<typeof trainRows>[number];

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

/** The bodies of a PR's newest 100 reviews, by review id. */
async function reviewBodies({ owner, name, number }: { owner: string; name: string; number: number }) {
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(last:100){nodes{id body}}}}}`;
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
            "-F",
            `number=${number}`,
        ]),
        { strict: true }
    );
    const nodes: { id: string; body: string }[] = data.data.repository.pullRequest.reviews.nodes;
    return new Map(nodes.map((node) => [node.id, node.body]));
}

async function main(): Promise<void> {
    const repo =
        flag("--repo") ?? (await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
    const [owner, name] = repo.split("/");
    const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequests(states:OPEN,first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{number title isDraft baseRefName headRefName headRefOid isCrossRepository mergeable additions deletions reviews(last:100){pageInfo{hasPreviousPage} nodes{id author{login} state commit{oid}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(first:1){nodes{author{login} body}}}}}}}}`;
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
    const acknowledgedBodies = new Set(
        process.argv.flatMap((arg, index) =>
            arg === "--ack-body" && process.argv[index + 1] ? [process.argv[index + 1]] : []
        )
    );
    const gate = { trunk, reviewers: REVIEWERS, drafts: has("--drafts"), acknowledgedBodies };
    // Review bodies are large, so they are read only for the PRs that pass the rest of the gate.
    const passing = new Set(
        trainRows(allPrs, gate)
            .filter((row) => row.ready)
            .map((row) => row.number)
    );
    const withBodies = await Promise.all(
        allPrs.map(async (pr) => {
            if (!passing.has(pr.number)) {
                return pr;
            }

            const bodies = await reviewBodies({ owner, name, number: pr.number });
            const nodes = pr.reviews.nodes.map((review) => ({ ...review, body: bodies.get(review.id) ?? "" }));
            return { ...pr, reviews: { ...pr.reviews, nodes } };
        })
    );
    const rows = trainRows(withBodies, gate);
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
                `#${row.number} ${row.ready ? "READY" : row.complete ? "wait " : "INCOMPLETE"} base=${row.base} ${row.mergeable} ${row.lines} lines ci=${row.ci} open=${row.open}${severities ? ` (${severities})` : ""}${row.bodyFindings.length > 0 ? ` body findings in review ${row.bodyFindings.join(", ")}` : ""} | ${bots || "no bot review"} | ${row.title.slice(0, 70)}`
            );
        }

        console.log(
            `\nproposed order: ${order.map((row) => `#${row.number}`).join(" -> ") || "(nothing passes the gate)"}`
        );

        if (rows.some((row) => row.bodyFindings.length > 0)) {
            console.log(
                "a review body holds a Critical, High or Security finding outside the diff: fix and answer it, then pass --ack-body <review id>"
            );
        }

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
