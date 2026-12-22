#!/usr/bin/env bun
import { declaredReviewClass } from "@app/github/lib/review-threads";
/**
 * What still needs a look on a PR, open or merged: every reviewer and what it did, each thread that waits for us, a
 * thread somebody else resolved without an answer, a reviewer's last word after our answer, a finding a review keeps
 * in its body, a request for changes, a person's PR comment without an answer, and whatever came after the merge.
 * A view of review-state.ts, which holds the rules.
 *
 *   bun audit-reviews.ts --run <dir> [--bodies] [--ack <id>]... <N> [<N> ...]
 *
 * --bodies prints the text (first 1200 characters) under each line. --ack takes the id a line ends with, after you
 * read and settled it: the line stays, but it no longer counts. Exit 1 while a line counts or a PR was not read.
 *
 * Two kinds of thread are listed and do not count. A bot's thread that WE resolved without a reply, and that nobody
 * commented on since its opening, is the review loop's design: the round summary carries the answer. An open thread with our answer as its last word is a deferral
 * or a refusal, unless it declares a severity that blocks a merge.
 */
import { mapPool } from "@genesiscz/utils/async";
import {
    blockingLabel,
    ciOf,
    ghUntil,
    local,
    OUTSIDE_DIFF,
    type Reviewer,
    type ReviewSnapshot,
    readPr,
    readRecentReviewers,
    reviewersOf,
    unansweredComments,
    waitsForUs,
} from "./review-state";
import { flagValues, has, loadRun, prArgs } from "./run";

const firstLine = (body: string) =>
    body
        .replace(/<[^>]+>/g, " ")
        .split("\n")
        .map((line) => line.replace(/[*_`#>]/g, "").trim())
        .find((line) => line.length > 3 && !declaredReviewClass(line))
        ?.slice(0, 110) ?? "";
const quote = (text: string) =>
    `\n${text
        .replace(/<details>[\s\S]*?<\/details>/g, "")
        .replace(/<[^>]+>/g, "")
        .trim()
        .slice(0, 1200)
        .replace(/^/gm, "      | ")}`;

export function auditPr(
    pr: ReviewSnapshot,
    reviewers: readonly Reviewer[],
    options: { bodies?: boolean; acknowledged?: ReadonlySet<string> } = {}
): { lines: string[]; problems: number } {
    const lines: string[] = [];
    let problems = 0;
    const flag = ({ id, text, body }: { id: string; text: string; body: string }) => {
        const settled = options.acknowledged?.has(id);
        problems += settled ? 0 : 1;
        lines.push(
            `  ${settled ? "= acknowledged:" : "⚠"} ${text}: ${firstLine(body)} [${id}]${options.bodies ? quote(body) : ""}`
        );
    };
    const late = (at: string) => pr.mergedAt !== undefined && at > pr.mergedAt;
    const when = (at: string) => (late(at) ? "after the merge, " : "");

    for (const { login, objection } of reviewers) {
        if (objection) {
            flag({
                id: objection.id,
                text: `changes requested by ${login} ${local(objection.at)}`,
                body: objection.body,
            });
        }
    }

    for (const review of pr.reviews) {
        const { id, author, at, body, state, real } = review;

        if (!real || author.login === pr.me || reviewers.some(({ objection }) => objection?.id === id)) {
            continue;
        }

        const outside = body.search(OUTSIDE_DIFF);

        if (outside >= 0) {
            const text = `${when(at)}${author.login} keeps findings outside the diff in a review (no thread)`;
            flag({ id, text, body: body.slice(outside) });
        } else if (late(at) && state !== "APPROVED") {
            flag({ id, text: `after the merge, ${author.login} ${state} ${local(at)}`, body });
        }
    }

    let open = 0;
    let silent = 0;

    for (const thread of pr.threads) {
        const [opening] = thread.comments;
        const last = thread.comments.at(-1);

        if (!opening || !last) {
            continue;
        }

        const by = opening.author;
        const where = `${thread.path}:${thread.line ?? "?"}`;
        const answered = thread.comments.some((entry) => entry.author.login === pr.me);
        const waits = waitsForUs(pr, thread);
        const label = blockingLabel(opening.body);
        const report = (text: string, body: string) =>
            flag({ id: thread.id, text: `${when(last.at)}${text} ${where}`, body });
        open += thread.resolved ? 0 : 1;

        if (!thread.resolved && waits) {
            report(
                answered
                    ? `${last.author.login} answered our answer on an open thread`
                    : `unanswered open thread by ${by.login}`,
                last.body
            );
        } else if (!thread.resolved && label) {
            report(`open ${label} thread by ${by.login}, answered by us`, opening.body);
        } else if (!thread.resolved) {
            lines.push(`  = open with our answer: ${by.login} ${where}: ${firstLine(opening.body)}`);
        } else if (!answered && thread.resolvedBy === pr.me && by.bot && thread.comments.length === 1) {
            silent++;
        } else if (!answered && thread.resolvedBy === pr.me && by.bot) {
            report(`${last.author.login} commented on a thread we resolved without a reply`, last.body);
        } else if (!answered && by.login !== pr.me) {
            report(`thread by ${by.login} resolved by ${thread.resolvedBy ?? "?"} without an answer`, opening.body);
        } else if (waits && thread.resolvedBy !== last.author.login) {
            report(`the last word is from ${last.author.login}, after our answer, on a resolved thread`, last.body);
        }
    }

    const unanswered = new Set(unansweredComments(pr).map(({ id }) => id));
    const counts = new Map<string, number>();

    for (const { id, author, at, body } of pr.comments) {
        if (author.login === pr.me) {
            continue;
        }

        counts.set(author.login, (counts.get(author.login) ?? 0) + 1);

        if (unanswered.has(id) || late(at)) {
            const text = unanswered.has(id) ? "a person's comment without an answer by" : "comment by";
            flag({ id, text: `${when(at)}${text} ${author.login}`, body });
        }
    }

    const merged = pr.mergedAt ? ` ${local(pr.mergedAt)}` : "";
    return {
        problems,
        lines: [
            `#${pr.number} ${pr.state}${merged} head ${pr.head.slice(0, 9)} ci ${ciOf(pr, reviewers)} ${pr.title.slice(0, 70)}`,
            `  reviewers: ${reviewers.map(({ login, text }) => `${login} ${text}`).join("; ") || "none"}`,
            `  threads: ${pr.threads.length} (open ${open}, resolved by us with the answer in the round summary ${silent})`,
            `  comments by others: ${[...counts].map(([who, count]) => `${who} ${count}`).join(", ") || "none"}`,
            ...lines,
        ],
    };
}

if (import.meta.main) {
    const prs = prArgs({
        usage: "usage: audit-reviews.ts --run <dir> [--bodies] [--ack <id>]... <N> [<N> ...]",
        values: ["--ack"],
        switches: ["--bodies"],
    });
    const { repo } = loadRun();
    const gh = ghUntil(Date.now() + 300_000);
    const options = { bodies: has("--bodies"), acknowledged: new Set(flagValues("--ack")) };
    const recent = readRecentReviewers({ repo, gh });
    recent.catch(() => {});
    // The reads run beside each other; the report keeps the order of the arguments.
    const audits = await mapPool({
        items: prs,
        jobs: 6,
        task: async (number) => {
            try {
                const [pr, seen] = await Promise.all([readPr({ repo, pr: number, gh }), recent]);
                return auditPr(pr, reviewersOf(pr, seen), options);
            } catch (error) {
                return {
                    problems: 1,
                    lines: [`#${number} ERR ${error instanceof Error ? error.message : String(error)}`],
                };
            }
        },
    });
    let problems = 0;

    for (const audit of audits) {
        problems += audit.problems;
        console.log(audit.lines.join("\n"));
    }

    process.exit(problems > 0 ? 1 : 0);
}
