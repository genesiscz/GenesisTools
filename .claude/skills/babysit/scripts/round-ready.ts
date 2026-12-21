#!/usr/bin/env bun
/**
 * One line per PR: the head, what each reviewer did with that head, the CI, the open threads and how many wait for our
 * answer, and what would block a merge. A view of review-state.ts, which holds the rules.
 *
 *   bun round-ready.ts --run <dir> [--wait <minutes>] <N> [<N> ...]
 *
 * --wait reads every 2 minutes until each PR is ready for its next round: every reviewer that is expected reviewed the
 * head or refused it. Then it prints the lines and exits 0; at the deadline it prints the last lines and exits 3.
 */
import { mapPool } from "@genesiscz/utils/async";
import {
    activityKey,
    ciOf,
    type Gh,
    ghUntil,
    mergeBlockers,
    openThreads,
    type Reviewer,
    type ReviewSnapshot,
    readPr,
    readRecentReviewers,
    reviewersOf,
    settled,
    waitsForUs,
} from "./review-state";
import { flag, loadRun, prArgs } from "./run";

export function roundLine(pr: ReviewSnapshot, reviewers: readonly Reviewer[]): string {
    const open = openThreads(pr);
    const authors = new Map<string, number>();

    for (const { comments } of open) {
        const login = comments[0]?.author.login ?? "?";
        authors.set(login, (authors.get(login) ?? 0) + 1);
    }

    const by = [...authors].map(([login, count]) => `${login} ${count}`).join(", ");
    const waiting = open.filter((entry) => waitsForUs(pr, entry)).length;
    const blockers = mergeBlockers(pr, reviewers);
    return [
        `#${pr.number} head ${pr.head.slice(0, 9)}${pr.state === "OPEN" ? "" : ` ${pr.state}`}`,
        reviewers.map(({ login, text }) => `${login} ${text}`).join("; ") || "no reviewer",
        `ci ${ciOf(pr, reviewers)}`,
        `open ${open.length}${by ? ` (${by}), ${waiting} wait for our answer` : ""}`,
        ...(blockers.length > 0
            ? [
                  `blocks a merge: ${blockers.slice(0, 3).join(", ")}${blockers.length > 3 ? `, ${blockers.length - 3} more` : ""}`,
              ]
            : []),
        `activity ${activityKey(pr)}`,
    ].join(" | ");
}

export interface Round {
    pr: string;
    line: string;
    /** False also for a PR that could not be read: an unknown state is never a ready one. */
    ready: boolean;
}

export async function readRounds({ repo, prs, gh }: { repo: string; prs: string[]; gh: Gh }): Promise<Round[]> {
    const failed = (pr: string, error: unknown) => ({
        pr,
        line: `#${pr} ERR ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`,
        ready: false,
    });
    // One promise, awaited by every PR: the reads run beside each other and the recent-reviewer read happens once.
    const recent = readRecentReviewers({ repo, gh });
    recent.catch(() => {});

    return mapPool({
        items: prs,
        jobs: 6,
        task: async (pr): Promise<Round> => {
            try {
                const [state, seen] = await Promise.all([readPr({ repo, pr, gh }), recent]);
                const reviewers = reviewersOf(state, seen);
                return { pr, line: roundLine(state, reviewers), ready: settled(reviewers) };
            } catch (error) {
                return failed(pr, error);
            }
        },
    });
}

if (import.meta.main) {
    const prs = prArgs({
        usage: "usage: round-ready.ts --run <dir> [--wait <minutes>] <N> [<N> ...]",
        values: ["--wait"],
    });
    const minutes = Number(flag("--wait") ?? 0);

    if (!Number.isFinite(minutes) || minutes < 0) {
        console.error("--wait must be a finite nonnegative duration in minutes");
        process.exit(2);
    }

    const { repo } = loadRun();
    const deadline = Date.now() + (minutes > 0 ? minutes * 60_000 : 120_000);
    const read = () => readRounds({ repo, prs, gh: ghUntil(deadline) });
    let rounds = await read();

    // The last read starts 30 s before the deadline, so it can finish.
    for (let left = deadline - Date.now() - 30_000; minutes > 0 && left > 0; left = deadline - Date.now() - 30_000) {
        if (rounds.every(({ ready }) => ready)) {
            break;
        }

        await Bun.sleep(Math.min(120_000, left));
        rounds = await read();
    }

    console.log(rounds.map(({ line }) => line).join("\n"));

    if (minutes > 0 && !rounds.every(({ ready }) => ready)) {
        console.log(`not every expected reviewer answered for the head after ${minutes} min`);
        process.exit(3);
    }

    process.exit(rounds.some(({ line }) => / ERR /.test(line)) ? 1 : 0);
}
