import { suggestCommand } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatCount, formatDuration, parseDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { openMetricsService } from "@genesiscz/utils/metrics/service-client";
import { MAX_LIMIT } from "@genesiscz/utils/metrics/sql";
import { JOB_RUN_METRIC, POOL_METRICS_PROJECT } from "@genesiscz/utils/pool";
import { formatTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import {
    allRowsArgs,
    everyEvent,
    jobOfCheck,
    jobOfPool,
    TIMES_BY,
    TIMES_SORTS,
    type TimedJob,
    type TimesRow,
    timesRows,
} from "../lib/times";

interface TimesFlags {
    since: string;
    by?: string | boolean;
    sort?: string | boolean;
    project?: string;
    limit: string;
    json?: boolean;
}

const TOOL = toolCommand("pool");
/** Every build, test and check since a moment, from both places that measure them. */
async function readJobs(since: number): Promise<TimedJob[] | null> {
    const opened = await openMetricsService({ start: true });

    if (opened.status === "none") {
        out.log.error(opened.reason);
        process.exitCode = 1;
        return null;
    }

    const events = (metric: string) =>
        everyEvent(async (until) => {
            const span = { since, ...(until === undefined ? {} : { until }) };
            const query = { project: POOL_METRICS_PROJECT, metric, ...span, limit: MAX_LIMIT };
            return (await opened.client.call("events", query)).rows;
        }, MAX_LIMIT);

    try {
        const [runs, checks] = [await events(JOB_RUN_METRIC), await events("check.run")];
        return [...runs.map(jobOfPool), ...checks.flatMap((event) => jobOfCheck(event) ?? [])];
    } finally {
        opened.client.close();
    }
}

const shown = (ms: number): string => formatDuration(ms, "ms", ms < 60_000 ? "tiered" : "hm-smart");

function printRows(rows: readonly TimesRow[], title: string): void {
    const isNamed = rows.some(({ project }) => project !== null);
    const lines = rows.map((row) => [
        row.name,
        ...(isNamed ? [row.project ?? ""] : []),
        String(row.runs),
        row.failed === 0 ? "" : String(row.failed),
        shown(row.halfMs),
        shown(row.tenthMs),
        shown(row.longestMs),
        shown(row.togetherMs),
    ]);
    const numbers = ["RUNS", "FAILED", "HALF UNDER", "1 IN 10 OVER", "LONGEST", "TOGETHER"];
    const headers = [title, ...(isNamed ? ["REPOSITORY"] : []), ...numbers];
    const alignRight = headers.flatMap((header, at) => (numbers.includes(header) ? [at] : []));
    out.println(formatTable(lines, headers, { alignRight, maxColWidth: 70 }));
}

export function registerTimesCommand(program: Command): void {
    program
        .command("times")
        .description("Which builds, tests and checks take long: for each command, folder, repository or kind")
        .option("--since <duration>", "how far back (12h, 7d)", "7d")
        .option("--by [what]", `what one row is: ${TIMES_BY.join(", ")}`)
        .option("--sort [by]", `what stands first: ${TIMES_SORTS.join(", ")}`)
        .option("--project <name>", "only this repository")
        .option("--limit <n>", "the most rows", "20")
        .option("--json", "every row as JSON, times in ms")
        .action(async (flags: TimesFlags) => {
            const pick = { tool: TOOL, subcommand: ["times"] };
            const by = await pickEnumFlag({
                ...pick,
                flag: "--by",
                given: flags.by,
                values: TIMES_BY,
                fallback: "command",
            });
            const sort =
                by &&
                (await pickEnumFlag({
                    ...pick,
                    flag: "--sort",
                    given: flags.sort,
                    values: TIMES_SORTS,
                    fallback: "together",
                }));

            if (!by || !sort) {
                return;
            }

            const back = parseDuration(flags.since);
            const limit = Number(flags.limit);

            if (back <= 0 || !Number.isInteger(limit) || limit < 1) {
                out.log.error(
                    back <= 0
                        ? `"${flags.since}" is no time. Examples: 12h, 7d.`
                        : `"${flags.limit}" is no number of rows.`
                );
                process.exitCode = 1;
                return;
            }

            const all = await readJobs(Date.now() - back);

            if (all === null) {
                return;
            }

            const jobs = flags.project ? all.filter(({ project }) => project === flags.project) : all;
            const rows = timesRows(jobs, { by, sort });

            if (flags.json) {
                out.result(rows);
                return;
            }

            if (rows.length === 0) {
                const names = [...new Set(all.map(({ project }) => project))].join(", ");
                out.println(
                    `Nothing was measured in the last ${flags.since}.${names ? ` Repositories: ${names}.` : ""}`
                );
                return;
            }

            const together = jobs.reduce((sum, { ms }) => sum + ms, 0);
            out.println(
                `${formatCount(jobs.length, "build, test or check", "builds, tests and checks")} in the last ${flags.since}, ` +
                    `${shown(together)} together.\n`
            );
            printRows(rows.slice(0, limit), by.toUpperCase());

            if (rows.length > limit) {
                const { since, project } = flags;
                const more = suggestCommand(TOOL, {
                    replaceCommand: allRowsArgs({ by, sort, since, project, rows: rows.length }),
                });
                out.println(`\n${rows.length - limit} rows more: ${more}`);
            }

            out.println(
                "\nMeasured: each test run, type check and hook of GenesisTools, each app build, and every heavy command that " +
                    "had a turn in the pool."
            );
        });
}
