import { formatClock, formatDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import {
    isPoolSupported,
    isSwitchedOff,
    readLine,
    readPoolConfig,
    readRoom,
    readTrials,
    ticketsDir,
} from "@genesiscz/utils/pool";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { look, readMemory } from "../lib/look";
import { readSkips } from "../lib/skip";
import { statusText } from "../lib/status-text";

interface JsonFlag {
    json?: boolean;
}

export function registerShowCommands(program: Command): void {
    program.option("--json", "the state, the mode and the jobs as JSON").action(async (options: JsonFlag) => {
        const config = readPoolConfig();
        const now = Date.now();
        const isOff = !isPoolSupported() || isSwitchedOff();
        const [room, line, memory] = [
            await readRoom(config, { keep: false }),
            readLine(now, ticketsDir()),
            readMemory(),
        ];

        if (options.json) {
            const { state } = config.policy;
            const { running, waiting } = line;
            const trials = readTrials(now);
            out.result({ state, problem: config.problem, isOff, trials, ...room, running, waiting, last: memory.last });
            return;
        }

        out.println(statusText({ config, isOff, room, line, memory, trials: readTrials(now), now }));
    });

    program
        .command("missed")
        .description(
            'Programs of agents that kept over 2 cores busy for over 20 s without a turn, and the runs of "skip"'
        )
        .option("--json", "the list as JSON")
        .action((options: JsonFlag) => {
            const { missed } = readMemory();
            const skips = readSkips();
            const rows = Object.entries(missed).sort(([, a], [, b]) => b.times * b.cores - a.times * a.cores);

            if (options.json) {
                out.result({ missed: rows.map(([command, seen]) => ({ command, ...seen })), skips });
                return;
            }

            if (skips.length > 0) {
                out.println("Runs that shared with nobody, in the last 30 days:");

                for (const { at, why, shown, ms } of skips.slice(-20)) {
                    out.println(`  ${formatClock(at, { date: "short" })}  ${shown}, ${formatDuration(ms)}: ${why}`);
                }

                out.println("");
            }

            if (rows.length === 0) {
                out.println("Nothing heavy ran without a turn in the last 30 days.");
                return;
            }

            const table = createBoxTable(["COMMAND", "ROW", "OBSERVATIONS", "MOST CORES", "LAST"]);

            for (const [command, { kind, times, cores, lastAt }] of rows) {
                table.push([
                    command,
                    kind ?? "none",
                    String(times),
                    cores.toFixed(1),
                    formatClock(lastAt, { date: "short" }),
                ]);
            }

            out.println(table.toString());
            out.println("ROW none: add one to POOL_KINDS in src/utils/pool/kinds.ts, or to pool.kinds in the config.");
        });

    program
        .command("look")
        .description("One look at the Mac into the metrics: how fast it feels, and the busy cores of agent jobs")
        .option("--json", "what it saw as JSON")
        .action(async (options: JsonFlag) => {
            const seen = await look();

            if (options.json) {
                out.result(seen);
                return;
            }

            const { felt, mode, jobs } = seen;
            out.println(
                `A small loop took ${felt.loopMs.toFixed(1)} ms, a timer was ${felt.lateMs.toFixed(1)} ms late. Mode ${mode}.`
            );

            for (const { shown, cores, ageMs, kind, ticket } of jobs.slice(0, 10)) {
                const age = ageMs === null ? "" : `, ${formatDuration(ageMs)} old`;
                out.println(
                    `  ${cores.toFixed(1)} cores  ${shown} (${kind ?? "no row"}${ticket ? ", has a turn" : ""}${age})`
                );
            }
        });
}
