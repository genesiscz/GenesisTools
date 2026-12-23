import { summarizeSample } from "@genesiscz/utils/math";
import { formatTable } from "@genesiscz/utils/table";
import { ARENA_GAMES } from "./arena-games";
import { type Comparison, compareRuns, comparisonWarnings } from "./compare";
import { DOT_MODES, DOT_SECONDS, dotTask } from "./dots";
import { PUBLISHED, publishedFor } from "./published";
import type { BenchRun, BenchTrial } from "./run-format";
import { type Metric, seriesOf, trialNames, trialsNamed } from "./series";
import { DESKTOP_TASKS } from "./tasks";
import type { SuiteName } from "./types";

const WIDE = 90;

export function show(value: number, unit: Metric["unit"]): string {
    const text = String(Math.round(value * 10) / 10);
    return unit === "ms" ? `${Math.round(value)} ms` : text;
}

function spread(min: number, max: number, unit: Metric["unit"]): string {
    return min === max ? "none" : `${show(min, "")} to ${show(max, unit)}`;
}

function skydive(suite: SuiteName, metric: string, name?: string): string {
    const row = publishedFor(suite, metric, name);
    return row ? `${row.value}${row.thirdParty ? " [third party]" : ""}` : "";
}

function loads(values: number[]): string {
    return values.map((n) => n.toFixed(0)).join(" ");
}

function sourceLine({ source }: BenchRun): string {
    const state = source.dirty === null ? "exported copy" : source.dirty ? "with uncommitted changes" : "clean";
    return `commit ${source.commit.slice(0, 10)} (${state}), live ${source.live}, native ${source.native}`;
}

function facts(run: BenchRun): string[] {
    return [
        `Run ${run.id}: ${run.executor} with ${run.model === "none" ? "no model" : run.model}, ${run.options.runs} ${run.options.runs === 1 ? "run" : "runs"}${run.complete ? "" : ", INTERRUPTED"}`,
        `Code: ${sourceLine(run)}`,
        `Load average (1, 5, 15 min): ${loads(run.load.before)} before, ${loads(run.load.after)} after, on ${run.machine.chip}`,
    ];
}

function dotScore(run: BenchRun): string {
    const parts = trialNames(run).map((name) => {
        const trials = trialsNamed(run, name).filter((t) => t.outcome === "measured");
        const hits = trials.reduce((sum, t) => sum + (t.values.hits ?? 0), 0);
        const dots = trials.reduce((sum, t) => sum + (t.values.hits ?? 0) + (t.values.misses ?? 0), 0);
        return `${name} ${hits} of ${dots} dots hit`;
    });
    return `Score: ${parts.join(", ")}`;
}

function dotRows(run: BenchRun): string[][] {
    return trialNames(run).flatMap((name) => {
        const trials = trialsNamed(run, name);
        if (trials.every((t) => t.outcome !== "measured")) {
            const { outcome, why = "" } = trials[0];
            const said = `${outcome}: ${why}`;
            return [[name, "visible to click", said, "", "0 runs", skydive("dots", "reactionMs", name)]];
        }

        const series = seriesOf(run).filter((s) => s.name === name);
        // A failed game keeps its samples and counts for nothing, here as in the score.
        const measured = trials.filter((t) => t.outcome === "measured");
        const all = summarizeSample(measured.flatMap((t) => t.samples?.reactionMs ?? []));
        const reaction = all
            ? [
                  [
                      name,
                      "visible to click",
                      `${show(all.median, "ms")} (p90 ${show(all.p90, "ms")})`,
                      spread(all.min, all.max, "ms"),
                      `${all.n} hits`,
                      skydive("dots", "reactionMs", name),
                  ],
              ]
            : [[name, "visible to click", "no hit", "", "0 hits", skydive("dots", "reactionMs", name)]];
        const counts = series
            .filter((s) => s.metric.key !== "medianMs")
            .flatMap(({ metric, values }) => {
                const s = summarizeSample(values);
                return s
                    ? [
                          [
                              name,
                              `${metric.label} in ${DOT_SECONDS} s`,
                              show(s.median, metric.unit),
                              spread(s.min, s.max, metric.unit),
                              `${s.n} runs`,
                              skydive("dots", metric.key, name),
                          ],
                      ]
                    : [];
            });
        return [...reaction, ...counts];
    });
}

function outcome(trials: BenchTrial[]): string {
    const played = trials.filter((t) => t.outcome === "passed" || t.outcome === "failed");
    if (!played.length) {
        return trials[0].outcome;
    }

    return `${trials.filter((t) => t.outcome === "passed").length} of ${played.length} passed`;
}

function taskRows(run: BenchRun): string[][] {
    return trialNames(run).map((name) => {
        const trials = trialsNamed(run, name);
        const took = summarizeSample(trials.flatMap((t) => (t.outcome === "passed" ? [t.values.tookMs] : [])));
        const last = trials.findLast((t) => t.outcome !== "passed");
        const said = last?.report?.reason;
        const why = [last?.why, said && said !== last?.why ? `it said: ${said}` : undefined].filter(Boolean).join("; ");
        return [
            name,
            outcome(trials),
            took ? show(took.median, "ms") : "",
            took ? spread(took.min, took.max, "ms") : "",
            String(trials.length),
            why,
        ];
    });
}

function taskScore(run: BenchRun): string[] {
    const count = (kind: BenchTrial["outcome"]) => run.trials.filter((t) => t.outcome === kind).length;
    const wrong = run.trials.filter((t) => t.outcome === "failed" && t.report?.status === "done").length;
    const skipped = count("skipped");
    return [
        `Score: ${count("passed")} of ${run.trials.length} passed, ${count("failed")} failed, ${count("unsupported")} unsupported${skipped ? `, ${skipped} SKIPPED (no model answered)` : ""}`,
        ...(wrong ? [`In ${wrong} of the failed trials the executor said it was done.`] : []),
    ];
}

function arenaRows(run: BenchRun): string[][] {
    return trialNames(run).map((name) => {
        const trials = trialsNamed(run, name);
        const game = ARENA_GAMES.find((g) => g.id === name);
        const score = summarizeSample(trials.flatMap((t) => ("score" in t.values ? [t.values.score] : [])));
        const why = trials.findLast((t) => t.why)?.why ?? "";
        return [
            `${game?.code ?? ""} ${name}`,
            score ? show(score.median, "") : trials[0].outcome,
            score ? spread(score.min, score.max, "") : "",
            String(score?.n ?? 0),
            skydive("arena", "score", name),
            why,
        ];
    });
}

function arenaScore(run: BenchRun): string {
    const medians = trialNames(run).flatMap((name) => {
        const values = trialsNamed(run, name).flatMap((t) => ("score" in t.values ? [t.values.score] : []));
        const median = summarizeSample(values)?.median;
        return median === undefined ? [] : [median];
    });
    const sum = medians.reduce((a, b) => a + b, 0);
    const played = `${medians.length} of ${ARENA_GAMES.length} games played`;
    const average = medians.length ? `, average ${show(sum / medians.length, "")} of 1000 over those` : "";
    return `Score: ${played}${average}. Skydive over all 13: ${skydive("arena", "score")}`;
}

function sources(suite: SuiteName): string[] {
    const rows = PUBLISHED.filter((row) => row.suite === suite);
    if (!rows.length) {
        return ["Nobody has published Skydive's result on these tasks."];
    }

    return [
        "Skydive's numbers come from other machines and other targets. Sources:",
        ...[...new Set(rows.map((row) => row.source))].map((source) => `  ${source}`),
    ];
}

const SUITE_TEXT: Record<SuiteName, (run: BenchRun) => string[]> = {
    dots: (run) => [
        dotScore(run),
        "",
        formatTable(dotRows(run), ["DOTS", "METRIC", "MEDIAN", "SPREAD", "N", "SKYDIVE"], { maxColWidth: WIDE }),
    ],
    tasks: (run) => [
        ...taskScore(run),
        "",
        formatTable(taskRows(run), ["TASK", "RESULT", "MEDIAN", "SPREAD", "N", "WHY NOT"], { maxColWidth: WIDE }),
    ],
    arena: (run) => [
        arenaScore(run),
        "",
        formatTable(arenaRows(run), ["GAME", "MEDIAN", "SPREAD", "N", "SKYDIVE", "NOTE"], { maxColWidth: WIDE }),
    ],
};

export function renderRun(run: BenchRun): string {
    return [...facts(run), ...SUITE_TEXT[run.suite](run), "", ...sources(run.suite)].join("\n");
}

function side(values: number[], unit: Metric["unit"]): string {
    const s = summarizeSample(values);
    if (!s) {
        return "none";
    }

    return s.min === s.max
        ? `${show(s.median, unit)} (n ${s.n})`
        : `${show(s.median, unit)} (${spread(s.min, s.max, unit)}, n ${s.n})`;
}

export function renderComparison(
    before: BenchRun,
    after: BenchRun,
    rows: Comparison[] = compareRuns(before, after)
): string {
    return [
        "BEFORE",
        ...facts(before).map((line) => `  ${line}`),
        "AFTER",
        ...facts(after).map((line) => `  ${line}`),
        "",
        formatTable(
            rows.map((r) => [
                r.name,
                r.metric.label,
                side(r.before, r.metric.unit),
                side(r.after, r.metric.unit),
                r.verdict,
            ]),
            ["NAME", "METRIC", "BEFORE", "AFTER", "AFTER IS"],
            { maxColWidth: WIDE }
        ),
        "",
        "One value is one run. Ranges that overlap show no difference, whatever the medians say.",
        ...comparisonWarnings(before, after),
    ].join("\n");
}

/** `executors` has one line for each: its name and what it is. */
export function renderList(runs: BenchRun[], executors: readonly string[]): string {
    const tasks = DESKTOP_TASKS.map((t) => [t.name, t.needs.join(", "), t.goal]);
    const games = ARENA_GAMES.map((g) => [g.id, g.needs.join(", "), `${g.code} ${g.title}`, String(g.skydive)]);
    const stored = runs
        .slice(0, 15)
        .map((r) => [r.id, r.source.commit.slice(0, 10), r.executor, r.model, String(r.options.runs)]);
    return [
        "Executors:",
        ...executors.map((line) => `  ${line}`),
        "",
        `dots: ${DOT_MODES.join(", ")}. Goal: ${dotTask("still").goal}`,
        "",
        "tasks:",
        formatTable(tasks, ["NAME", "NEEDS", "GOAL"], { maxColWidth: 120 }),
        "",
        "arena:",
        formatTable(games, ["NAME", "NEEDS", "GAME", "SKYDIVE"]),
        "",
        runs.length ? `Stored runs (newest 15 of ${runs.length}):` : "Stored runs: none yet.",
        ...(stored.length ? [formatTable(stored, ["ID", "COMMIT", "EXECUTOR", "MODEL", "RUNS"])] : []),
    ].join("\n");
}
