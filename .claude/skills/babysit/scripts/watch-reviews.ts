#!/usr/bin/env bun
/**
 * A Monitor source: it reads the round-ready line of each PR every `--every` seconds and prints a line only when it
 * changed, so each event is one PR worth a look. An edited comment is no event (review-state.ts, `activityKey`).
 *
 *   bun watch-reviews.ts --run <dir> [--every 120] [--for 30] <N> [<N> ...]
 *
 * It ends after `--for` minutes with exit 124: start it again with the same command. Start it as `bun <path>` in the
 * Monitor command, not through a zsh wrapper: a wrapper delivered no events (2026-10-14).
 */
import { ghUntil } from "./review-state";
import { type Round, readRounds } from "./round-ready";
import { DEADLINE_EXIT, flag, loadRun, prArgs } from "./run";

/** The lines that are new since the last call. */
export function changedLines(seen: Map<string, string>, rounds: readonly Round[]): string[] {
    return rounds.flatMap(({ pr, line }) => {
        const changed = seen.get(pr) !== line;
        seen.set(pr, line);
        return changed ? [line] : [];
    });
}

if (import.meta.main) {
    const prs = prArgs({
        usage: "usage: watch-reviews.ts --run <dir> [--every 120] [--for 30] <N> [<N> ...]",
        values: ["--every", "--for"],
    });
    const every = Number(flag("--every") ?? 120) * 1000;
    const minutes = Number(flag("--for") ?? 30);

    if (!Number.isFinite(minutes) || minutes < 0 || !Number.isFinite(every) || every < 100) {
        console.error("watch-reviews: --for must be finite and nonnegative; --every must be at least 0.1 seconds");
        process.exit(2);
    }

    const { repo } = loadRun();
    const deadline = Date.now() + minutes * 60_000;
    const seen = new Map<string, string>();

    while (Date.now() < deadline) {
        const lines = changedLines(seen, await readRounds({ repo, prs, gh: ghUntil(deadline) }));

        // A read that the end of the watch cut off is not news.
        if (Date.now() < deadline && lines.length > 0) {
            console.log(lines.join("\n"));
        }

        await Bun.sleep(Math.min(every, Math.max(0, deadline - Date.now())));
    }

    console.log(`review watch ended after ${minutes} min: start it again`);
    process.exit(DEADLINE_EXIT);
}
