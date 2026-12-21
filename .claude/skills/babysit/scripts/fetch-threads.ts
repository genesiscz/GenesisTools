#!/usr/bin/env bun
/**
 * Fetch one PR round's review input into the worker's worktree, for a worker whose sandbox has no network and so that
 * no worker reads GitHub again. One paged read (review-state.ts) gives the threads, review bodies and PR comments.
 *
 *   bun fetch-threads.ts --run <dir> --pr 533 [--round 2] [--part a] [--wt <dir>]
 *
 * Writes, under <worktree>/.claude/work/babysit/:
 *   <name>-threads.md       every unresolved thread (any reviewer) with its Thread ID and every comment on it
 *   <name>-review-bodies.md every review body (findings without a thread hide there: "Outside diff range" and others)
 *   <name>-pr-comments.md   PR comments with authors, except our round summaries and bot notices
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ghUntil, type ReviewSnapshot, readPr } from "./review-state";
import { loadRun, roundOf } from "./run";

/** A bot's "rate limited" or "action performed" notice is no finding. */
const NOTICE = /auto-generated (comment: rate limited|reply by CodeRabbit)/;

export function reviewInput(pr: ReviewSnapshot): { threads: string; bodies: string; comments: string; open: number } {
    const open = pr.threads.filter((thread) => !thread.resolved);
    const threads = open.map(({ id, path, line, comments }, index) =>
        [
            "## t" + (index + 1) + " " + path + ":" + (line ?? "?"),
            "Thread ID: " + id,
            ...comments.map(({ author, body }) => "\n**" + author.login + (author.bot ? " (bot)" : "") + "**\n" + body),
        ].join("\n")
    );
    const bodies = pr.reviews
        .filter((review) => review.body.trim() !== "")
        .map(
            (r) =>
                "### review by " +
                r.author.login +
                " on " +
                r.commit.slice(0, 9) +
                " (" +
                r.state +
                ")\n" +
                r.body +
                "\n"
        );
    const comments = pr.comments
        .filter(({ author, body }) => {
            const ours =
                author.login === pr.me &&
                (body.includes("<!-- genesis-tools: review-round") || /^# Review fixes\b/.test(body.trimStart()));
            return !ours && !(author.bot && NOTICE.test(body));
        })
        .map((c) => "### comment by " + c.author.login + " at " + c.at + "\n" + c.body + "\n");

    return {
        threads: "# #" + pr.number + ": " + open.length + " unresolved threads\n\n" + threads.join("\n\n") + "\n",
        bodies: bodies.join("\n"),
        comments: comments.join("\n"),
        open: open.length,
    };
}

if (import.meta.main) {
    const run = loadRun();
    const round = roundOf(run);
    const dir = join(round.wt, ".claude/work/babysit");
    const pr = await readPr({ repo: run.repo, pr: round.pr, gh: ghUntil(Date.now() + 120_000) });
    const input = reviewInput(pr);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, round.name + "-threads.md"), input.threads);
    writeFileSync(join(dir, round.name + "-review-bodies.md"), input.bodies);
    writeFileSync(join(dir, round.name + "-pr-comments.md"), input.comments);
    console.log("✔ #" + round.pr + " round " + round.round + ": " + input.open + " open threads in " + dir);
}
