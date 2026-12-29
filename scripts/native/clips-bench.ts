#!/usr/bin/env bun
/**
 * Runs the scripted bench of the Clips window (`GenesisTools --clips --bench`, ClipsBench.swift) n rounds and prints one
 * table. The window is off screen and silent; it works on the clips of the home it is given.
 *
 *   bun scripts/native/clips-bench.ts --out <dir> --home <dir> [--rounds 3] [--only open,scrub] [--clip <id>]
 *   bun scripts/native/clips-bench.ts --out <dir> --app <GenesisTools.app> --compare <other GenesisTools.app>
 *
 * Without --app or --binary it starts the installed app through its launcher. With --compare the two sides run in turns,
 * so both meet the same load of the Mac, and the table shows the difference.
 */
import { existsSync, mkdirSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parsePositiveInt } from "@genesiscz/utils/cli/parse";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { genesisAppLauncherPath } from "@genesiscz/utils/macos/genesis-app";
import { formatTable } from "@genesiscz/utils/table";
import { Command } from "commander";

/** The bench stops itself after 230 s; a process that is still there after this is stuck. */
const RUN_DEADLINE_MS = 270_000;

interface Stats {
    p50: number;
    p95: number;
    max: number;
    over33: number;
}

interface Entry {
    name: string;
    steps: number;
    skipped?: string;
    busyMs?: Stats;
    bodies?: Record<string, number>;
}

interface Report {
    partial: boolean;
    scenarios: Entry[];
}

interface Options {
    out: string;
    home?: string;
    rounds: number;
    only?: string;
    clip?: string;
    width?: string;
    height?: string;
    app?: string;
    binary?: string;
    compare?: string;
}

interface Row {
    steps: number;
    p50: number;
    p95: number;
    max: number;
    over33: number;
    bodiesPerStep: number;
}

function binaryOf(path: string): string {
    const full = resolve(path);
    const inBundle = join(full, "Contents", "MacOS", "GenesisTools");
    const binary = existsSync(inBundle) ? inBundle : full;

    if (!existsSync(binary)) {
        throw new Error(`No app at ${binary}`);
    }

    return binary;
}

async function run(binary: string, report: string, options: Options): Promise<Report> {
    const args = [binary, "--clips", "--bench", report];

    for (const [flag, value] of [
        ["--only", options.only],
        ["--clip", options.clip],
        ["--width", options.width],
        ["--height", options.height],
    ]) {
        if (flag && value) {
            args.push(flag, value);
        }
    }

    const home = options.home ? { GENESIS_TOOLS_HOME: resolve(options.home) } : {};
    const child = Bun.spawn(args, {
        env: { ...env.getProcessEnv(), GENESIS_TOOLS_SAY: "off", GENESIS_RENDER_PROBE: "1", ...home },
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        timeout: RUN_DEADLINE_MS,
    });
    const exit = await child.exited;

    if (!existsSync(report)) {
        throw new Error(`The bench wrote no report (exit ${exit}): ${args.join(" ")}`);
    }

    const parsed = SafeJSON.parse(await Bun.file(report).text(), { strict: true }) as Report;

    if (parsed.partial) {
        out.log.warn(`${report} is partial (exit ${exit}): the run did not reach its end`);
    }

    return parsed;
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

/** One row per entry over all rounds: the median of p50, p95 and over 33, the worst max. A skipped round counts for nothing. */
function summarize(reports: Report[]): Map<string, Row | string> {
    const found = new Map<string, Entry[]>();

    for (const report of reports) {
        for (const entry of report.scenarios) {
            found.set(entry.name, [...(found.get(entry.name) ?? []), entry]);
        }
    }

    const rows = new Map<string, Row | string>();

    for (const [name, entries] of found) {
        const measured = entries.filter((entry) => entry.busyMs);

        if (measured.length === 0) {
            rows.set(name, `skipped: ${entries[0]?.skipped ?? "no reason"}`);
            continue;
        }

        const stats = measured.map((entry) => entry.busyMs as Stats);
        // Bodies are counted per scenario and stand on its first group.
        const scenario = name.split(".")[0];
        const bodies = measured.map((entry) => {
            const total = Object.values(entry.bodies ?? {}).reduce((sum, count) => sum + count, 0);
            const steps = reports
                .flatMap((report) => report.scenarios)
                .filter((other) => other.name.split(".")[0] === scenario)
                .reduce((sum, other) => sum + other.steps, 0);
            return (total * reports.length) / Math.max(1, steps);
        });

        rows.set(name, {
            steps: median(measured.map((entry) => entry.steps)),
            p50: median(stats.map((stat) => stat.p50)),
            p95: median(stats.map((stat) => stat.p95)),
            max: Math.max(...stats.map((stat) => stat.max)),
            over33: median(stats.map((stat) => stat.over33)),
            bodiesPerStep: entries[0]?.bodies ? median(bodies) : Number.NaN,
        });
    }

    return rows;
}

export function table(here: Map<string, Row | string>, there?: Map<string, Row | string>): string {
    const headers = ["scenario", "steps", "p50 ms", "p95 ms", "max ms", ">33", "bodies/step"];

    if (there) {
        headers.push("other p95", "p95 diff");
    }

    const names = new Set([...here.keys(), ...(there?.keys() ?? [])]);
    const rows = [...names].map((name) => {
        const row = here.get(name) ?? "not run here";
        const other = there?.get(name);
        const has = typeof other === "object";
        const compared = there ? [has ? other.p95.toFixed(1) : (other ?? "-")] : [];

        if (typeof row === "string") {
            // The other side stands on its own; only the difference needs both.
            return [
                name,
                row,
                ...headers.slice(2, there ? -2 : undefined).map(() => ""),
                ...compared,
                ...(there ? ["-"] : []),
            ];
        }

        const cells = [
            name,
            String(row.steps),
            row.p50.toFixed(1),
            row.p95.toFixed(1),
            row.max.toFixed(1),
            String(row.over33),
            Number.isNaN(row.bodiesPerStep) ? "" : row.bodiesPerStep.toFixed(1),
        ];

        if (there) {
            cells.push(...compared, has ? (row.p95 - other.p95).toFixed(1) : "-");
        }

        return cells;
    });

    return formatTable(rows, headers, { maxColWidth: 90, alignRight: [2, 3, 4, 5, 6, 7, 8] });
}

async function main(options: Options): Promise<void> {
    const folder = resolve(options.out);
    mkdirSync(folder, { recursive: true });
    const binary = options.binary ?? options.app;
    const sides = [{ name: "here", binary: binary ? binaryOf(binary) : genesisAppLauncherPath() }];

    if (options.compare) {
        sides.push({ name: "other", binary: binaryOf(options.compare) });
    }

    const reports = new Map<string, Report[]>(sides.map((side) => [side.name, []]));
    const loads: number[][] = [];

    for (let round = 1; round <= options.rounds; round++) {
        for (const side of sides) {
            loads.push(loadavg());
            reports.get(side.name)?.push(await run(side.binary, join(folder, `${side.name}-${round}.json`), options));
        }
    }

    const head = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: import.meta.dirname, stderr: "pipe" });
    const commit = head.success ? head.stdout.toString().trim() : "unknown";
    const here = summarize(reports.get("here") ?? []);
    const there = options.compare ? summarize(reports.get("other") ?? []) : undefined;
    const load = loads.map((sample) => sample[0]);
    const text = [
        `commit ${commit}, ${options.rounds} round(s), load average ${Math.min(...load).toFixed(1)} to ${Math.max(...load).toFixed(1)}`,
        ...sides.map((side) => `${side.name}: ${side.binary}`),
        "",
        table(here, there),
        "",
    ].join("\n");

    await Bun.write(join(folder, "summary.txt"), text);
    await Bun.write(
        join(folder, "summary.json"),
        SafeJSON.stringify(
            {
                commit,
                loadAverage: loads,
                sides,
                here: Object.fromEntries(here),
                other: there && Object.fromEntries(there),
            },
            null,
            2
        )
    );
    out.println(text);
}

if (import.meta.main) {
    await new Command()
        .requiredOption("--out <dir>", "folder for the JSON reports and the table")
        .option("--home <dir>", "GENESIS_TOOLS_HOME of the run")
        .option("--rounds <n>", "how often each side runs", parsePositiveInt("--rounds"), 1)
        .option("--only <names>", "scenarios, comma separated")
        .option("--clip <id>", "the clip the editor scenarios work on")
        .option("--width <pt>")
        .option("--height <pt>")
        .option("--app <bundle>", "a GenesisTools.app other than the installed one")
        .option("--binary <path>", "a bare app binary")
        .option("--compare <app>", "another app or binary, run in turns with this one")
        .action(main)
        .parseAsync();
}
