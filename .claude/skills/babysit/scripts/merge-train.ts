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
import { SafeJSON } from "@genesiscz/utils/json";
import { flag, has } from "./run";

interface Thread {
    isResolved: boolean;
    comments: { nodes: { author: { login: string } | null; body: string }[] };
}

interface Pr {
    number: number;
    title: string;
    isDraft: boolean;
    baseRefName: string;
    headRefName: string;
    headRefOid: string;
    mergeable: string;
    additions: number;
    deletions: number;
    reviews: { nodes: { author: { login: string } | null; state: string; commit: { oid: string } | null }[] };
    commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
    reviewThreads: { nodes: Thread[] };
}

const BLOCKING = /\b(critical|high|security)\b/i;
const SEVERITY = /\b(critical|high|major|security|medium|minor|low)\b/i;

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

const repo = flag("--repo") ?? (await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
const [owner, name] = repo.split("/");
const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequests(states:OPEN,first:60){nodes{number title isDraft baseRefName headRefName headRefOid mergeable additions deletions reviews(last:40){nodes{author{login} state commit{oid}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{author{login} body}}}}}}}}`;
const data = SafeJSON.parse(
    await gh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]),
    { strict: true }
).data.repository;
const trunk: string = data.defaultBranchRef.name;
const rows = (data.pullRequests.nodes as Pr[])
    .filter((pr) => has("--drafts") || !pr.isDraft)
    .map((pr) => {
        const open = pr.reviewThreads.nodes.filter((thread) => !thread.isResolved);
        const severities: Record<string, number> = {};
        let blocking = 0;

        for (const thread of open) {
            const head = (thread.comments.nodes[0]?.body ?? "").slice(0, 400);
            const severity = SEVERITY.exec(head)?.[1]?.toLowerCase() ?? "unknown";
            severities[severity] = (severities[severity] ?? 0) + 1;

            if (BLOCKING.test(head)) {
                blocking++;
            }
        }

        const bots = new Map<string, string>();

        for (const review of pr.reviews.nodes) {
            const login = review.author?.login ?? "";

            if (login.endsWith("[bot]") || /bot|rabbit/i.test(login)) {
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
            stacked: pr.baseRefName !== trunk,
            mergeable: pr.mergeable,
            lines: pr.additions + pr.deletions,
            ci,
            bots: Object.fromEntries(bots),
            open: open.length,
            severities,
            blocking,
            ready: approvedHead && ci === "SUCCESS" && blocking === 0,
        };
    });

const heads = new Map(rows.map((row) => [row.head, row]));
const depth = (row: (typeof rows)[number]): number => {
    const parent = heads.get(row.base);
    return parent ? depth(parent) + 1 : 0;
};
const order = rows
    .filter((row) => row.ready || (row.stacked && heads.get(row.base)?.ready))
    .sort(
        (a, b) =>
            depth(a) - depth(b) ||
            Number(a.mergeable !== "MERGEABLE") - Number(b.mergeable !== "MERGEABLE") ||
            a.lines - b.lines
    );

if (has("--json")) {
    console.log(
        SafeJSON.stringify({ repo, trunk, rows, order: order.map((row) => row.number) }, { strict: true, space: 2 })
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
            `#${row.number} ${row.ready ? "READY" : "wait "} base=${row.base} ${row.mergeable} ${row.lines} lines ci=${row.ci} open=${row.open}${severities ? ` (${severities})` : ""} | ${bots || "no bot review"} | ${row.title.slice(0, 70)}`
        );
    }

    console.log(
        `\nproposed order: ${order.map((row) => `#${row.number}`).join(" -> ") || "(nothing passes the gate)"}`
    );
}
