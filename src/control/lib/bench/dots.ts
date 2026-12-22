import { summarizeSample } from "@genesiscz/utils/math";
import type { FixtureRow } from "./fixture-log";
import type { BenchTask } from "./types";

export const DOT_MODES = ["still", "moving"] as const;
export type DotMode = (typeof DOT_MODES)[number];
export const DOT_SECONDS = 30;
/** Time to open a session before the first dot. */
export const DOT_LEAD_IN_SECONDS = 3;

export function dotTask(mode: DotMode): BenchTask {
    return {
        suite: "dots",
        name: mode,
        goal: "Click each purple dot as soon as it appears. Keep clicking dots until Time is up appears.",
        needs: ["click"],
        endless: true,
        until: { identifier: "status", value: "Time is up" },
    };
}

export interface DotScore {
    hits: number;
    /** Dots that went away without a click. The dot on screen when the time ended is neither. */
    misses: number;
    falseClicks: number;
    /** Milliseconds from visible to clicked, one for each hit. */
    reactions: number[];
    /** False when the log has no end mark: the fixture died, so the counts are not a full game. */
    finished: boolean;
}

export function scoreDots(rows: FixtureRow[]): DotScore {
    const visible = new Map<number, number>();
    const score: DotScore = { hits: 0, misses: 0, falseClicks: 0, reactions: [], finished: false };
    for (const row of rows) {
        if (row.kind === "end") {
            score.finished = true;
        } else if (row.kind === "click" && row.on === "empty") {
            score.falseClicks++;
        } else if (row.kind === "dot" && row.event === "visible") {
            visible.set(row.id, row.ms);
        } else if (row.kind === "dot" && row.event === "expired") {
            score.misses++;
        } else if (row.kind === "dot" && row.event === "hit") {
            score.hits++;
            const since = visible.get(row.id);
            if (since !== undefined) {
                score.reactions.push(row.ms - since);
            }
        }
    }

    return score;
}

export function dotValues(score: DotScore): Record<string, number> {
    const reaction = summarizeSample(score.reactions);
    return {
        hits: score.hits,
        misses: score.misses,
        falseClicks: score.falseClicks,
        ...(reaction ? { medianMs: reaction.median, p90Ms: reaction.p90 } : {}),
    };
}
