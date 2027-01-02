import { basename, relative, sep } from "node:path";
import { gitDirsOf, mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import { metrics } from "@genesiscz/utils/metrics";
import type { PoolState } from "./policy";

export const POOL_METRICS_PROJECT = "GenesisTools";
/** One event for each build, test or check: its length in ms. `tools pool times` reads it. */
export const JOB_RUN_METRIC = "pool.run";

/** `stopped`: a signal ended it. `unknown`: nobody saw its end, so its length is up to a minute too long. */
export type JobOutcome = "ok" | "failed" | "stopped" | "unknown";

/** Whose work it was: the repository (a worktree counts as its main checkout) and the folder in it, `.` for the root. */
export interface JobPlace {
    project: string | null;
    part: string | null;
}

export function placeOf(folder: string): JobPlace {
    const main = mainCheckoutOf(folder);
    const root = gitDirsOf(folder)?.root;

    if (!main || !root) {
        return { project: null, part: null };
    }

    return { project: basename(main), part: relative(root, folder).split(sep).join("/") || "." };
}

/** The outcome of a wait status, as the kernel gives it: the signal in the low 7 bits, the exit code above them. */
export function outcomeOfStatus(status: number): JobOutcome {
    if (status === 0) {
        return "ok";
    }

    return (status & 0x7f) === 0 ? "failed" : "stopped";
}

export interface JobRun extends JobPlace {
    kind: string;
    /** The first words, never the whole line. */
    shown: string;
    ms: number;
    waitedMs: number;
    outcome: JobOutcome;
    /** The state of the pool for this job: `off` when it ran without a turn. */
    state: PoolState;
    mode: string | null;
    /** The workers it counted with, or null without a turn. */
    cores: number | null;
    by: "agent" | "person";
}

export function recordJobRun(run: JobRun): void {
    const { kind, project, part, shown, outcome, state, mode, by, waitedMs, cores } = run;
    metrics.record(
        POOL_METRICS_PROJECT,
        JOB_RUN_METRIC,
        run.ms,
        { kind, project, part, command: shown, outcome, state, mode, by },
        { waitedMs, cores }
    );
}
