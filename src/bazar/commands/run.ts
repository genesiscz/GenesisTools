import { enumFlag, openWriter, parseList, requestLogRootFor, resolveProfile } from "@app/bazar/commands/shared";
import { defaultEngineDeps } from "@app/bazar/lib/engine/deps";
import { type RunOnceResult, runOnce } from "@app/bazar/lib/engine/run";
import type { ReadDepth } from "@app/bazar/lib/pipeline/define";
import { isSourceId, SOURCES } from "@app/bazar/lib/sources/index";
import type { RunTrigger } from "@app/bazar/lib/store/schema";
import { readSnapshot } from "@app/bazar/lib/store/snapshots";
import { requireDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

const TRIGGERS = ["manual", "scheduled", "skill"] as const;
const DEPTHS = ["head", "full"] as const;

interface RunOptions {
    profile?: string | boolean;
    source?: string;
    depth?: string | boolean;
    maxAge?: string;
    trigger?: string | boolean;
    replay?: string;
    db?: string;
    notify: boolean;
    json?: boolean;
}

export function registerRunCommand(program: Command): void {
    program
        .command("run")
        .description("The only fetching writer: read every source, snapshot, diff, classify, confirm removals, notify")
        .option("--profile [id]", "profile to run")
        .option("--source <ids>", "only these sources (comma list)")
        .option("--depth [depth]", "force head or full reads")
        .option("--max-age <duration>", "skip the fetch when a run finished less than this ago (10m)")
        .option("--trigger [trigger]", "manual, scheduled or skill", "manual")
        .option("--replay <file>", "apply a run snapshot instead of fetching (needs --db)")
        .option("--db <path>", "database path (a scratch path for --replay)")
        .option("--no-notify", "write events but send no notification")
        .option("--json", "print the result as JSON")
        .action(async (opts: RunOptions) => {
            const ctx = await resolveProfile({ given: opts.profile, subcommand: ["run"] });

            if (!ctx) {
                return;
            }

            const trigger = await enumFlag({
                flag: "--trigger",
                given: opts.trigger,
                values: TRIGGERS,
                subcommand: ["run"],
                fallback: "manual",
            });
            const depth =
                opts.depth === undefined
                    ? undefined
                    : await enumFlag({ flag: "--depth", given: opts.depth, values: DEPTHS, subcommand: ["run"] });

            if (!trigger || (opts.depth !== undefined && !depth)) {
                return;
            }

            const sources = parseList(opts.source);
            const unknown = (sources ?? []).filter((s) => !isSourceId(s));

            if (unknown.length > 0) {
                out.log.error(`Unknown source: ${unknown.join(", ")}. Known: ${Object.keys(SOURCES).join(", ")}`);
                process.exitCode = 1;
                return;
            }

            if (opts.replay && !opts.db) {
                out.log.error("--replay writes into the database it is given: pass --db <scratch path>.");
                process.exitCode = 1;
                return;
            }

            const db = openWriter(opts.db);

            try {
                const result = await runOnce(
                    {
                        profile: ctx.id,
                        sources,
                        depth: depthOf(depth),
                        trigger: opts.replay ? "replay" : triggerOf(trigger),
                        maxAgeMinutes: opts.maxAge ? requireDuration(opts.maxAge) / 60_000 : undefined,
                        notify: opts.replay ? false : opts.notify,
                        db,
                        config: ctx.config,
                        replay: opts.replay ? readSnapshot(opts.replay) : undefined,
                        requestLogRoot: requestLogRootFor(opts.db),
                    },
                    defaultEngineDeps()
                );
                const exitCode = runExitCode(result);

                if (exitCode !== 0) {
                    process.exitCode = exitCode;
                }

                if (opts.json) {
                    out.result(result);
                    return;
                }

                if (result.status === "locked") {
                    out.log.warn("Another bazar run is in progress. Nothing was fetched.");
                    return;
                }

                if (result.status === "fresh") {
                    out.println(`Run ${result.runId} finished at ${result.finishedAt}; no fetch (--max-age).`);
                    return;
                }

                for (const read of result.reads) {
                    const flag = read.seeding ? " (seeding)" : "";
                    out.println(
                        `${read.source.padEnd(8)} ${read.depth.padEnd(4)} ${read.status.padEnd(16)} ${String(read.rows).padStart(4)} rows  ${read.events} events${flag}${read.error ? `  ${read.error}` : ""}`
                    );
                }

                for (const skip of result.skipped) {
                    out.println(`${skip.source.padEnd(8)} skipped: ${skip.reason}`);
                }

                const events =
                    Object.entries(result.events)
                        .map(([k, n]) => `${k} ${n}`)
                        .join(", ") || "none";
                out.println(`Run ${result.runId}: events ${events}.`);

                if (result.notifications) {
                    out.println(
                        `Notifications: ${result.notifications.sent} sent, ${result.notifications.duplicates} already sent.`
                    );
                }

                if (exitCode !== 0) {
                    out.log.error("Every read of this run failed: nothing new is known.");
                }
            } finally {
                db.close();
            }
        });
}

/**
 * The exit code follows the result, not the output format: 3 when another run holds the lock, 1 when the run read
 * sources and every read failed (a cooldown skip is not a failure), else 0.
 */
function runExitCode(result: RunOnceResult): number {
    if (result.status === "locked") {
        return 3;
    }

    if (result.status !== "finished") {
        return 0;
    }

    const attempted = result.reads.filter((r) => r.status !== "skipped_cooldown");
    const gotRows = attempted.some((r) => r.status === "ok" || r.status === "partial");
    return attempted.length > 0 && !gotRows ? 1 : 0;
}

function depthOf(value: string | null | undefined): ReadDepth | undefined {
    return value === "head" || value === "full" ? value : undefined;
}

function triggerOf(value: string): RunTrigger {
    return value === "scheduled" || value === "skill" ? value : "manual";
}
