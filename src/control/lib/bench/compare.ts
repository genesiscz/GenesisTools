import { maxOf } from "@genesiscz/utils/math";
import type { BenchRun } from "./run-format";
import { type Metric, type Series, seriesOf } from "./series";

/** Fewer runs than this on a side show what happened, not what is usual. */
export const RUNS_FOR_A_VERDICT = 3;

export type Verdict = "better" | "worse" | "no difference shown" | "too few runs" | "only one side";

export interface Comparison {
    name: string;
    metric: Metric;
    before: number[];
    after: number[];
    /** How `after` stands against `before`. */
    verdict: Verdict;
}

function range(values: number[]) {
    return { min: -maxOf(values.map((v) => -v)), max: maxOf(values) };
}

export function judge(before: number[], after: number[], better: Metric["better"]): Verdict {
    if (!before.length || !after.length) {
        return "only one side";
    }

    const a = range(before);
    const b = range(after);
    if (a.min <= b.max && b.min <= a.max) {
        return "no difference shown";
    }

    if (Math.min(before.length, after.length) < RUNS_FOR_A_VERDICT) {
        return "too few runs";
    }

    const lower = b.max < a.min;
    return lower === (better === "lower") ? "better" : "worse";
}

/** True when both runs have a total and they are over other tasks, such as two different `--only`. */
function totalsDiffer(before: Series[], after: Series[]): boolean {
    const [a, b] = [before, after].map((list) => list.find((s) => s.over)?.over?.join("\0"));
    return a !== undefined && b !== undefined && a !== b;
}

export function compareRuns(before: BenchRun, after: BenchRun): Comparison[] {
    if (before.suite !== after.suite) {
        throw new Error(`${before.id} is a ${before.suite} run and ${after.id} is a ${after.suite} run.`);
    }

    const key = (s: Series) => `${s.name}\0${s.metric.key}`;
    const [a, b] = [seriesOf(before), seriesOf(after)];
    const differ = totalsDiffer(a, b);
    const [left, right] = [a, b].map((list) => new Map(list.filter((s) => !differ || !s.over).map((s) => [key(s), s])));
    return [...new Set([...left.keys(), ...right.keys()])].map((id) => {
        const a = left.get(id);
        const b = right.get(id);
        const { name, metric } = (a ?? b) as Series;
        const values = [a?.values ?? [], b?.values ?? []];
        return {
            name,
            metric,
            before: values[0],
            after: values[1],
            verdict: judge(values[0], values[1], metric.better),
        };
    });
}

/** Reasons to distrust the comparison as a whole, in words for the reader. */
export function comparisonWarnings(before: BenchRun, after: BenchRun): string[] {
    const load = (run: BenchRun) => Math.max(run.load.before[0] ?? 0, run.load.after[0] ?? 0, 1);
    const ratio = load(after) / load(before);
    return [
        ...(before.source.bench !== after.source.bench
            ? ["The bench itself changed between the runs, so the tasks may not be the same."]
            : []),
        ...(before.source.arena !== after.source.arena
            ? ["The arena folder changed between the runs, so the games may not be the same."]
            : []),
        ...(totalsDiffer(seriesOf(before), seriesOf(after))
            ? ["The runs played different tasks, so there is no total over them."]
            : []),
        ...(ratio > 2 || ratio < 0.5 ? ["The load of the Mac differs by more than 2x between the runs."] : []),
        ...(before.machine.chip !== after.machine.chip ? ["The runs are from different machines."] : []),
        ...(before.executor !== after.executor || before.model !== after.model
            ? [`Different executors: ${before.executor} with ${before.model}, ${after.executor} with ${after.model}.`]
            : []),
        ...[before, after].filter((run) => !run.complete).map((run) => `${run.id} was interrupted.`),
    ];
}
