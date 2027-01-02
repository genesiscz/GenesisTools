// `tools du growth`: what grew since a snapshot, up to now. Thin adapters over growth.ts, roots.ts and schedule.ts.

import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatDateTime } from "@genesiscz/utils/date";
import { formatDuration } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { formatTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import pc from "picocolors";
import { humanBytesDecimal } from "../format";
import { IndexError } from "../index/types";
import { intOpt } from "../options";
import { type GrowthReport, type GrowthRow, readGrowth, refreshRoots } from "./growth";
import { changeGrowthRoots, growthRoots } from "./roots";
import { growthTaskStatus, scheduleGrowthTask, unscheduleGrowthTask } from "./schedule";

const MB = 1_000_000;

export function signedBytes(bytes: number): string {
    return `${bytes < 0 ? "-" : "+"}${humanBytesDecimal(Math.abs(bytes))}`;
}

function realCell(row: GrowthRow): string {
    return row.private_delta === null || row.private_delta === undefined ? "?" : signedBytes(row.private_delta);
}

/** The report as text lines: the free space first, because it is the number the question came from. */
export function growthLines(report: GrowthReport): string[] {
    const lines: string[] = [];

    if (report.since_ms === null) {
        lines.push(
            `This is the first snapshot (${humanBytesDecimal(report.free_now)} free). Run it again later to see what grew.`
        );
        return lines;
    }

    const age = formatDuration(report.now_ms - report.since_ms);
    const free =
        report.free_before === null
            ? `${humanBytesDecimal(report.free_now)} free now`
            : `free space ${humanBytesDecimal(report.free_before)} to ${humanBytesDecimal(report.free_now)} (${signedBytes(report.free_now - report.free_before)})`;
    lines.push(pc.bold(`Since ${formatDateTime(report.since_ms)}, ${age} ago: ${free}`));

    if (report.rows.length === 0) {
        lines.push("No folder changed by more than the limit.");
    } else {
        lines.push(
            formatTable(
                report.rows.map((row) => [
                    realCell(row),
                    `${signedBytes(row.delta)}${row.approx ? "~" : ""}`,
                    row.status,
                    row.path,
                ]),
                ["REAL", "LISTED", "STATUS", "FOLDER"],
                { alignRight: [0, 1], maxColWidth: 1024 }
            )
        );
    }

    if (report.real_delta !== null) {
        const partial =
            report.real_unknown_roots.length > 0
                ? ` (the real number leaves out ${report.real_unknown_roots.join(", ")}: no real bytes stored)`
                : "";
        lines.push(
            pc.dim(
                `All watched folders together: ${signedBytes(report.real_delta)} real, ${signedBytes(report.listed_delta)} listed${partial}. ` +
                    "The rest of a change in free space is swap, snapshots, or a folder that is not watched."
            )
        );
    }

    lines.push(
        pc.dim(
            "REAL counts bytes no other file shares, so clones count as nothing. LISTED is what du shows. ~ is a lower bound."
        )
    );

    if (report.rows.some((row) => realCell(row) === "?")) {
        lines.push(pc.dim("? : the real bytes of one side are not known."));
    }

    if (report.truncated) {
        lines.push(pc.dim("More folders changed; raise --limit or lower --min-delta."));
    }

    if (report.baseline_only.length > 0) {
        lines.push(pc.dim(`First snapshot only, nothing to compare yet: ${report.baseline_only.join(", ")}`));
    }

    return lines;
}

interface GrowthCliOptions {
    since: string;
    refresh: boolean;
    full?: boolean;
    limit: number;
    minDelta: number;
    threads?: number;
    format?: string | boolean;
}

async function runGrowth(options: GrowthCliOptions): Promise<void> {
    const format = await pickEnumFlag({
        tool: toolCommand("du"),
        subcommand: ["growth"],
        flag: "--format",
        given: options.format,
        values: ["human", "json"],
    });

    if (format === null) {
        return;
    }

    const json = format === "json" || (format === undefined && !process.stdout.isTTY);
    const roots = await growthRoots();

    try {
        if (options.refresh) {
            await withInterrupt(
                (signal) =>
                    refreshRoots(roots, {
                        threads: options.threads,
                        full: options.full,
                        signal,
                        onRoot: (root) => out.printErr(`${pc.dim("checking")} ${root.path}\n`),
                    }),
                { handleTermination: true }
            );
        }

        const report = readGrowth(roots, {
            since: options.since,
            limit: options.limit,
            minDelta: options.minDelta * MB,
        });

        if (json) {
            out.result(`${SafeJSON.stringify(report, { strict: true }, 2)}\n`);
            return;
        }

        for (const line of growthLines(report)) {
            out.println(line);
        }
    } catch (err) {
        if (!(err instanceof IndexError)) {
            throw err;
        }

        out.error(err.message);
        process.exitCode = err.exitCode;
    }
}

export function registerGrowthCommands(program: Command): void {
    const growth = program
        .command("growth")
        .description("What filled the disk since a snapshot, up to now: real bytes per folder, clones not counted")
        .option("--since <when>", "Compare with the snapshot nearest to this: 3h, 2d, or an ISO date", "24h")
        .option("--no-refresh", "Answer from the last snapshot at once, without looking at the disk")
        .option("--full", "List every folder again, not only the changed ones")
        .option("--limit <n>", "At most this many folders", intOpt("--limit", { min: 1 }), 25)
        .option("--min-delta <mb>", "Hide folders that changed by less, in MB", intOpt("--min-delta", { min: 0 }), 50)
        .option(
            "--threads <n>",
            "Walker threads (default: 2 to list everything, up to 8 to check only what changed)",
            intOpt("--threads", { min: 1, max: 64 })
        )
        .option("--format [fmt]", "human or json (default: human on a terminal, json otherwise)")
        .action(runGrowth);

    growth
        .command("roots")
        .description("The watched folders; each has an index of its own")
        .option("--add <path...>", "Watch these folders too")
        .option("--remove <path...>", "Stop watching these folders")
        .option("--reset", "Back to the default: home, the temp folders, /Library/Developer")
        .action(async (options: { add?: string[]; remove?: string[]; reset?: boolean }) => {
            try {
                for (const root of await changeGrowthRoots(options)) {
                    out.println(`${root.path}  ${pc.dim(root.db)}`);
                }
            } catch (err) {
                if (!(err instanceof IndexError)) {
                    throw err;
                }

                out.error(err.message);
                process.exitCode = err.exitCode;
            }
        });

    growth
        .command("schedule")
        .description(`Snapshots in quiet moments through ${toolCommand("daemon")}; off until you turn it on`)
        .option("--on", "Take snapshots in the background")
        .option("--off", "Stop them")
        .option("--status", "Show the registration (default)")
        .action(async (options: { on?: boolean; off?: boolean }) => {
            if (options.on) {
                await scheduleGrowthTask();
            } else if (options.off) {
                await unscheduleGrowthTask();
            }

            const status = await growthTaskStatus();
            out.println(
                status.registered
                    ? `${status.task}: ${status.every}\n  ${status.command}`
                    : `${status.task}: not registered`
            );
        });
}
