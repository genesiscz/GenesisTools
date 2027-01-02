#!/usr/bin/env bun
/**
 * Which processes use the disk, the CPU and memory right now, the ones that live for a second too.
 *
 * Why: four pollers read up to 5.6 GB per ask on 2026-12-30, and neither `top` nor the load average showed one of
 * them: each process ended after a few seconds, and it waited for the disk more than it used the CPU.
 *
 *   bun scripts/benchmarks/io/watch.ts [--seconds 60] [--every 200] [--by read|written|cpu|memory] [--top 20] [--each]
 *
 * One row per command, with how many times it ran; `--each` lists the single processes with their parent. The command
 * line of a process that is gone stands in `~/.genesis-tools/logs/<date>-processes.jsonl`. It reads the process table
 * and writes nothing.
 */
import { commandLabel, watchProcesses } from "@app/benchmark/lib";
import { runTool } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import { Command } from "commander";

const ORDERS = ["read", "written", "cpu", "memory"] as const;
const SHOWN_COMMAND_CHARS = 90;

const program = new Command()
    .name("io-watch")
    .option("--seconds <n>", "how long to watch", Number, 60)
    .option("--every <ms>", "how often the process table is read", Number, 200)
    .option("--by [order]", `rank by ${ORDERS.join("|")} (default read)`)
    .option("--top <n>", "rows to print", Number, 20)
    .option("--each", "one row per process instead of one per command")
    .action(async (flags: { seconds: number; every: number; by?: string | true; top: number; each?: boolean }) => {
        const by = await pickEnumFlag({
            tool: "bun scripts/benchmarks/io/watch.ts",
            subcommand: [],
            flag: "--by",
            values: ORDERS,
            given: flags.by,
            fallback: "read",
        });
        if (!by) {
            return;
        }

        const watched = await watchProcesses({ seconds: flags.seconds, everyMs: flags.every });
        const rows = new Map<string, { runs: number; read: number; written: number; cpu: number; memory: number }>();
        for (const used of watched) {
            const key = flags.each
                ? `${used.from.toFixed(1)}s ${used.pid} ${used.command} <- ${commandLabel(used.parent)}`
                : commandLabel(used.command);
            const row = rows.get(key) ?? { runs: 0, read: 0, written: 0, cpu: 0, memory: 0 };
            row.runs += 1;
            row.read += used.readMb;
            row.written += used.writtenMb;
            row.cpu += used.cpuMs;
            row.memory = Math.max(row.memory, used.peakMb);
            rows.set(key, row);
        }

        const ranked = [...rows].sort((a, b) => b[1][by] - a[1][by]).slice(0, flags.top);
        const table = createBoxTable(["COMMAND", "PROCESSES", "READ MB", "WRITTEN MB", "CPU MS", "PEAK MB"]);
        for (const [command, row] of ranked) {
            table.push([
                truncateDisplay(command, SHOWN_COMMAND_CHARS),
                String(row.runs),
                row.read.toFixed(0),
                row.written.toFixed(0),
                row.cpu.toFixed(0),
                row.memory.toFixed(0),
            ]);
        }

        out.println(table.toString());
        out.result(ranked.map(([command, row]) => ({ command, ...row })));
    });

await runTool(program, { tool: "benchmark" });
