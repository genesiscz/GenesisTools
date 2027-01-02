#!/usr/bin/env bun
/**
 * What this Mac starts again and again, from the logs: each bun process of a checkout (`<date>-processes.jsonl`), each
 * command the terminal mod runs (`agents/mods-log/processes-<date>.jsonl`) and each call the hub server answers.
 *
 * A command that is cheap once is not cheap 11,000 times. Read it as the list of candidates for `polled.ts` and
 * `tools ts profile`: a process row has no cost, because the kernel log knows only its start.
 *
 *   bun scripts/benchmarks/io/pollers.ts [--date 2026-12-30] [--top 25]
 */
import { existsSync } from "node:fs";
import { commandLabel } from "@app/benchmark/lib";
import { runTool } from "@genesiscz/utils/cli";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { dayLogPath } from "@genesiscz/utils/logger/day-logs";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import { Command } from "commander";

interface Row {
    runs: number;
    /** Wall ms of all runs; null when the log has none. */
    ms: number | null;
    maxMs: number;
    /** Runs that no agent session started: an app, a daemon task, a timer. */
    alone: number;
}

interface LogLine {
    main?: string;
    args?: string[];
    session?: string;
    argv?: string[];
    feature?: string;
    ms?: number;
    door?: string;
}

const COMMAND_CHARS = 80;
const { log } = logger.scoped("benchmark-pollers");

function add(rows: Map<string, Row>, key: string, line: LogLine): void {
    const row = rows.get(key) ?? { runs: 0, ms: null, maxMs: 0, alone: 0 };
    row.runs += 1;
    row.alone += line.session ? 0 : 1;
    if (line.ms !== undefined) {
        row.ms = (row.ms ?? 0) + line.ms;
        row.maxMs = Math.max(row.maxMs, line.ms);
    }

    rows.set(key, row);
}

function count(path: string | undefined, keyOf: (line: LogLine) => string | null, needle = ""): Map<string, Row> {
    const rows = new Map<string, Row>();
    // The daily pass may have replaced the plain file by its .zst since it was named; the reader opens that one.
    if (!path || !(existsSync(path) || existsSync(`${path}.zst`))) {
        return rows;
    }

    for (const text of readLinesSync(path)) {
        if (!text.includes(needle)) {
            continue;
        }

        let line: LogLine;
        try {
            line = SafeJSON.parse(text, { strict: true });
        } catch (err) {
            // Most often a line that a killed process left half written.
            log.debug({ err, path }, "a log line does not parse");
            continue;
        }

        const key = keyOf(line);
        if (key) {
            add(rows, key, line);
        }
    }

    return rows;
}

/** `git status --porcelain` for any folder: paths, ids and numbers say which one, not what. */
function modLabel(line: LogLine): string | null {
    if (!line.argv) {
        return null;
    }

    const words = line.argv.filter((word) => /^[-a-zA-Z][-a-zA-Z=]*$/.test(word)).slice(0, 5);
    return `${line.feature ?? "?"}: ${words.join(" ")}`;
}

function print(title: string, rows: Map<string, Row>, top: number): void {
    const ranked = [...rows].sort((a, b) => (b[1].ms ?? b[1].runs) - (a[1].ms ?? a[1].runs)).slice(0, top);
    const table = createBoxTable([title, "RUNS", "NO SESSION", "WALL S", "AVG MS", "MAX MS"]);
    for (const [key, row] of ranked) {
        table.push([
            truncateDisplay(key, COMMAND_CHARS),
            String(row.runs),
            String(row.alone),
            row.ms === null ? "" : (row.ms / 1000).toFixed(0),
            row.ms === null ? "" : (row.ms / row.runs).toFixed(0),
            row.ms === null ? "" : row.maxMs.toFixed(0),
        ]);
    }

    out.println(table.toString());
}

const program = new Command()
    .name("pollers")
    .option("--date <day>", "the day of the logs", new Date().toLocaleDateString("sv-SE"))
    .option("--top <n>", "rows per table", Number, 25)
    .action((flags: { date: string; top: number }) => {
        const processes = count(dayLogPath(flags.date, { kind: "processes" }), (line) =>
            line.main ? commandLabel([line.main, ...(line.args ?? [])].join(" ")) : null
        );
        const mods = count(genesisToolsDir("agents", "mods-log", `processes-${flags.date}.jsonl`), modLabel);
        const doors = count(dayLogPath(flags.date), (line) => line.door ?? null, '"msg":"hub server call"');
        print("BUN PROCESS", processes, flags.top);
        print("TERMINAL MOD", mods, flags.top);
        print("HUB SERVER CALL", doors, flags.top);
        out.result({
            date: flags.date,
            processes: Object.fromEntries(processes),
            mods: Object.fromEntries(mods),
            doors: Object.fromEntries(doors),
        });
    });

await runTool(program, { tool: "benchmark" });
