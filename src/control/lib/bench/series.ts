import type { BenchRun, BenchTrial } from "./run-format";
import type { SuiteName } from "./types";

export interface Metric {
    key: string;
    label: string;
    unit: "ms" | "";
    better: "lower" | "higher";
}

/** One number for each run of the suite, so its range says how much the machine and the model wander. */
export interface Series {
    name: string;
    metric: Metric;
    values: number[];
}

const METRICS: Record<SuiteName, readonly Metric[]> = {
    dots: [
        { key: "medianMs", label: "visible to click", unit: "ms", better: "lower" },
        { key: "hits", label: "hits", unit: "", better: "higher" },
        { key: "misses", label: "misses", unit: "", better: "lower" },
        { key: "falseClicks", label: "false clicks", unit: "", better: "lower" },
    ],
    tasks: [
        { key: "passed", label: "passed", unit: "", better: "higher" },
        { key: "tookMs", label: "time when passed", unit: "ms", better: "lower" },
    ],
    arena: [{ key: "score", label: "score", unit: "", better: "higher" }],
};

export function trialNames(run: BenchRun): string[] {
    return [...new Set(run.trials.map((t) => t.name))];
}

export function trialsNamed(run: BenchRun, name: string): BenchTrial[] {
    return run.trials.filter((t) => t.name === name);
}

/** Passed tasks for each complete pass over the suite. An interrupted pass, or one with a skip, is not a low score. */
function passedPerRun(run: BenchRun): Series[] {
    const names = trialNames(run);
    const passes = Map.groupBy(run.trials, (t) => t.run);
    const values = [...passes.values()]
        .filter((trials) => trials.length === names.length && trials.every((t) => t.outcome !== "skipped"))
        .map((trials) => trials.filter((t) => t.outcome === "passed").length);
    const metric = METRICS.tasks[0];
    return values.length ? [{ name: `all ${names.length} tasks`, metric, values }] : [];
}

export function seriesOf(run: BenchRun): Series[] {
    const rows = trialNames(run).flatMap((name) => {
        const trials = trialsNamed(run, name).filter((t) => t.outcome !== "unsupported");
        return METRICS[run.suite].flatMap((metric) => {
            const values = trials.flatMap((t) => (metric.key in t.values ? [t.values[metric.key]] : []));
            return values.length ? [{ name, metric, values }] : [];
        });
    });
    return run.suite === "tasks" ? [...passedPerRun(run), ...rows] : rows;
}
