import { logger } from "@genesiscz/utils/logger";
import { maxOf, percentile } from "@genesiscz/utils/math";
import type { MetricEventRow } from "@genesiscz/utils/metrics";
import { shownCommand } from "./command-line";

/**
 * Every event of a span. The service answers at most `size` at once, the newest, and does not say that it cut: seven
 * days hold 21,000. `until` stands one ms behind the oldest one that came, so events of one ms are not lost.
 */
export async function everyEvent(
    page: (until: number | undefined) => Promise<readonly MetricEventRow[]>,
    size: number
): Promise<MetricEventRow[]> {
    const events = new Map<number, MetricEventRow>();
    let until: number | undefined;

    for (;;) {
        const rows = await page(until);
        const before = events.size;

        for (const row of rows) {
            events.set(row.id, row);
        }

        const oldest = rows.at(-1);

        if (!oldest || rows.length < size) {
            return [...events.values()];
        }

        if (events.size === before) {
            // One millisecond fills a whole page: the service cannot page inside it. Step past it for the older ones.
            logger.warn(
                { at: oldest.at, size },
                "pool times: one millisecond holds a full page of events, so some of its runs can be missing"
            );
            until = oldest.at;
            continue;
        }

        until = oldest.at + 1;
    }
}

/** One build, test or check that ended. */
export interface TimedJob {
    kind: string;
    project: string;
    /** The folder in the repository, or null when nobody noted it. */
    part: string | null;
    command: string;
    failed: boolean;
    ms: number;
}

export const TIMES_BY = ["command", "part", "project", "kind"] as const;
export type TimesBy = (typeof TIMES_BY)[number];
export const TIMES_SORTS = ["together", "longest", "half", "runs"] as const;
export type TimesSort = (typeof TIMES_SORTS)[number];

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** An event of `pool.run`: the app builds always, other commands when they had a turn. */
export function jobOfPool({ value, dims }: MetricEventRow): TimedJob {
    return {
        kind: text(dims.kind) ?? "none",
        project: text(dims.project) ?? "no repository",
        part: text(dims.part),
        command: text(dims.command) ?? "unknown",
        failed: dims.outcome !== "ok" && dims.outcome !== "unknown",
        ms: value,
    };
}

/** The kinds of the pool for what a gate of `tools power` checks; any other check is its own kind. */
const KIND_OF_CHECK: Readonly<Record<string, string>> = { test: "tests", "lint-rules": "lint", biome: "lint" };

/**
 * An event of `check.run`: each test run, type check and hook stage of this repository. Null when it did not run, or
 * when it ran below a job of the pool, which measured the whole command.
 */
export function jobOfCheck({ value, dims, context }: MetricEventRow): TimedJob | null {
    if (dims.outcome === "held" || dims.turn === true) {
        return null;
    }

    const caller = typeof context === "object" && context !== null ? new Map(Object.entries(context)) : new Map();
    const where = text(caller.get("where")) ?? "no repository";
    const [program = "", ...args] = (text(caller.get("command")) ?? "").split(" ");
    const check = text(dims.check) ?? "none";
    return {
        kind: KIND_OF_CHECK[check] ?? check,
        // "GenesisTools pre-push": the repository, and the hook that asked.
        project: where.replace(/ (pre-commit|commit-msg|pre-push)$/, ""),
        part: null,
        command: program ? shownCommand(program, args) : (text(dims.gate) ?? "unknown"),
        failed: dims.outcome !== "pass",
        ms: value,
    };
}

export interface TimesRow {
    name: string;
    project: string | null;
    runs: number;
    failed: number;
    halfMs: number;
    tenthMs: number;
    longestMs: number;
    togetherMs: number;
}

const SORT_KEY = {
    together: "togetherMs",
    longest: "longestMs",
    half: "halfMs",
    runs: "runs",
} as const satisfies Record<TimesSort, keyof TimesRow>;

/** Groups the jobs and ranks the groups. Two repositories with one command are two rows. */
export function timesRows(jobs: readonly TimedJob[], options: { by: TimesBy; sort: TimesSort }): TimesRow[] {
    const { by, sort } = options;
    const groups = Map.groupBy(jobs, (job) => (by === "project" ? job.project : `${job.project}\n${job[by] ?? "?"}`));
    const rows = [...groups.values()].map((group): TimesRow => {
        const times = group.map(({ ms }) => ms);
        const [{ project, [by]: name }] = group;
        return {
            name: name ?? "not noted",
            project: by === "project" ? null : project,
            runs: group.length,
            failed: group.filter(({ failed }) => failed).length,
            halfMs: percentile(times, 0.5) ?? 0,
            tenthMs: percentile(times, 0.9) ?? 0,
            longestMs: maxOf(times),
            togetherMs: times.reduce((sum, ms) => sum + ms, 0),
        };
    });
    return rows.sort((a, b) => b[SORT_KEY[sort]] - a[SORT_KEY[sort]]);
}

/** The arguments of `tools pool times` that list every one of `rows` rows, with what the caller had chosen. */
export function allRowsArgs(chosen: {
    by: TimesBy;
    sort: TimesSort;
    since: string;
    project?: string;
    rows: number;
}): string[] {
    const { by, sort, since, project, rows } = chosen;
    const only = project === undefined ? [] : ["--project", project];
    return ["times", "--by", by, "--sort", sort, "--since", since, ...only, "--limit", String(rows)];
}
