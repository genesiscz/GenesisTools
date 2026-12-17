#!/usr/bin/env bun
/**
 * What one `scripts/ci/placeholder-check.sh` run costs on this checkout with the developer's own needle list. Written
 * for the change of 2026-12-09 that folds the `\Q…\E` needles into one prefix-tree pattern
 * (`scripts/ci/placeholder-patterns.ts`). Two arms:
 *
 *   folded     the default scan
 *   perNeedle  `PLACEHOLDER_CHECK_SCAN=per-needle`, one pattern per needle: the scan before that change
 *
 * One run is one fresh `bash` process per arm. The arms alternate, and the first arm swaps every run. CPU is the
 * process's rusage, which includes the `git grep` and `bun` processes it waited for. The check value is the exit
 * code plus a hash of the whole report. Both arms must print the same report, or the bench fails: a faster scan that
 * finds other lines is no result.
 *
 * It needs the list (`$PLACEHOLDER_MARKERS_FILE` or `~/.genesis-tools/placeholder-check/markers.txt`) and stops when
 * the check says that it is not configured. It keeps only the report's hash and its pattern count, because a hit
 * report prints the matched lines, and those must not reach a terminal log or a baseline.
 *
 * ```
 * bun scripts/benchmarks/placeholder-check/scan.ts [--runs 7] [--warmup 1] [--baseline | --compare] [--json]
 * ```
 */
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import type { BaselineMetrics } from "@app/benchmark/lib";
import { out } from "@genesiscz/utils/logger";
import { finishBench, parseBenchArgs } from "../fs/shared";

const args = parseBenchArgs(process.argv, { runs: { fallback: 7, minimum: 1 } });
const ROOT = resolve(import.meta.dir, "..", "..", "..");
const CHECK = join(ROOT, "scripts", "ci", "placeholder-check.sh");

/** The value of `PLACEHOLDER_CHECK_SCAN` per arm. */
const ARMS = { folded: "folded", perNeedle: "per-needle" } as const;
type Arm = keyof typeof ARMS;

interface Sample {
    cpuMs: number;
    wallMs: number;
    check: string;
    /** The pattern count of a clean report, NaN for a report with hits. */
    needles: number;
}

function measure(arm: Arm): Sample {
    const started = performance.now();
    // `env` execs bash in the same process, so the rusage is the check's own.
    const proc = Bun.spawnSync(["env", `PLACEHOLDER_CHECK_SCAN=${ARMS[arm]}`, "bash", CHECK, ROOT], {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
    });
    const wallMs = performance.now() - started;
    const report = `${proc.stdout.toString()}${proc.stderr.toString()}`;

    if (report.includes("not configured, nothing scanned")) {
        throw new Error("placeholder-check has no needle list on this machine, so there is nothing to measure");
    }

    const cpu = proc.resourceUsage.cpuTime;

    return {
        cpuMs: Number(cpu.user + cpu.system) / 1000,
        wallMs,
        check: `${proc.exitCode}:${Bun.hash(report).toString(36)}`,
        needles: Number(/(\d+) pattern\(s\) checked/.exec(report)?.[1] ?? Number.NaN),
    };
}

const loads = (values: number[]): string => values.map((value) => value.toFixed(1)).join(" ");
const loadBefore = loadavg();

for (let warm = 0; warm < args.warmup; warm++) {
    measure("folded");
    measure("perNeedle");
}

const runs: BaselineMetrics[] = [];
const checks = new Set<string>();
let needles = Number.NaN;

for (let run = 0; run < args.runs; run++) {
    const order: Arm[] = run % 2 === 0 ? ["folded", "perNeedle"] : ["perNeedle", "folded"];
    const metrics: BaselineMetrics = {};

    for (const arm of order) {
        const sample = measure(arm);
        metrics[`${arm}.cpuMs`] = Math.round(sample.cpuMs);
        metrics[`${arm}.wallMs`] = Math.round(sample.wallMs);
        checks.add(sample.check);
        needles = sample.needles;
    }

    runs.push(metrics);
}

const loadAfter = loadavg();

if (checks.size !== 1) {
    out.println(
        `✗ the two arms printed ${checks.size} different reports: a faster scan that finds other lines is no result`
    );
    process.exit(1);
}

await finishBench({
    name: "placeholder-check-scan",
    title: `placeholder-check.sh on this checkout: folded against one pattern per needle (${needles} needles, ${args.runs} runs)`,
    args,
    runs,
    lowerIsBetter: ["folded.cpuMs", "folded.wallMs", "perNeedle.cpuMs", "perNeedle.wallMs"],
    floor: { "folded.cpuMs": 400, "folded.wallMs": 300, "perNeedle.wallMs": 600 },
    notes: `${needles} needles; arms alternate; load ${loads(loadBefore)} before, ${loads(loadAfter)} after; perNeedle is the scan before 2026-12-09`,
    context: { needles, loadBefore, loadAfter, check: [...checks][0] },
});
