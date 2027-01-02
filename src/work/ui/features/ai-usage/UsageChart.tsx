/** The stacked bars of the range, one bar for each hour, day or week, or the same numbers as a table. */
import type { AiUsageResult } from "@genesiscz/utils/work/ai-usage/shapes";
import { isOneOf } from "@genesiscz/utils/work/model/vocab";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import {
    Bar,
    BarChart,
    CartesianGrid,
    chartAxisProps,
    chartGridProps,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "@ui/graphs";
import {
    AI_MEASURES,
    AI_SPLITS,
    type AiBar,
    type AiMeasure,
    type AiSeries,
    type AiSplit,
    bucketLabel,
    formatMeasure,
    MEASURE_WORDS,
    SPLIT_WORDS,
} from "./ai-usage-model";
import { seriesColor } from "./series";

const HEIGHT = 280;

interface BarRow {
    label: string;
    bar: AiBar;
}

/** A part with no calls has no time to name, and a count or a sum of nothing is zero. */
function cellWords(value: number | null | undefined, measure: AiMeasure): string {
    if (value === undefined) {
        return measure === "time" ? "" : formatMeasure(0, measure);
    }

    return formatMeasure(value, measure);
}

function Swatch({ slot }: { slot: number | null }) {
    return (
        <span aria-hidden="true" className="size-2.5 flex-none rounded-sm" style={{ background: seriesColor(slot) }} />
    );
}

function BarTip({
    active,
    payload,
    series,
    measure,
}: {
    active?: boolean;
    payload?: readonly { payload: BarRow }[];
    series: readonly AiSeries[];
    measure: AiMeasure;
}) {
    const row = payload?.[0]?.payload;

    if (!active || row === undefined) {
        return null;
    }

    return (
        <div className="rounded-md border border-[var(--work-hairline)] bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
            <p className="m-0 font-medium">{row.label}</p>
            {series
                .filter((part) => row.bar.parts[part.key] !== undefined && row.bar.parts[part.key] !== 0)
                .map((part) => (
                    <p key={part.key} className="m-0 flex items-center gap-1.5">
                        <Swatch slot={part.slot} />
                        <span className="min-w-0 flex-1">{part.name}</span>
                        <span className="ps-3 tabular-nums">{formatMeasure(row.bar.parts[part.key], measure)}</span>
                    </p>
                ))}
            <p className="m-0 flex justify-between gap-4 border-t border-[var(--work-hairline)] pt-1">
                <span>{Object.keys(row.bar.parts).length === 0 ? "No calls" : "Sum"}</span>
                <span className="tabular-nums">
                    {Object.keys(row.bar.parts).length === 0 ? "" : formatMeasure(row.bar.total, measure)}
                </span>
            </p>
        </div>
    );
}

export function UsageChart({
    series,
    bars,
    overlaps,
    grain,
    rangeLabel,
    measure,
    split,
    table,
    onMeasure,
    onSplit,
    onTable,
}: {
    series: readonly AiSeries[];
    bars: readonly AiBar[];
    /** The parts of a bar can add up to more than its sum. */
    overlaps: boolean;
    grain: AiUsageResult["window"]["grain"];
    rangeLabel: string;
    measure: AiMeasure;
    split: AiSplit;
    table: boolean;
    onMeasure: (next: AiMeasure) => void;
    onSplit: (next: AiSplit) => void;
    onTable: (next: boolean) => void;
}) {
    const rows: BarRow[] = bars.map((bar) => ({ label: bucketLabel(bar.t, grain), bar }));
    const empty = bars.every((bar) => !bar.total && !Object.values(bar.parts).some(Boolean));

    return (
        <section className="rounded-md border border-[var(--work-hairline)] p-3" data-ai-chart="">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pb-2">
                <h2 className="m-0 flex-1 whitespace-nowrap text-sm font-medium">
                    {MEASURE_WORDS[measure]} by {SPLIT_WORDS[split].toLowerCase()}
                </h2>
                <SegmentedControl
                    label="What the chart measures"
                    value={measure}
                    onValueChange={(next) => isOneOf(AI_MEASURES, next) && onMeasure(next)}
                    options={AI_MEASURES.map((value) => ({ value, label: MEASURE_WORDS[value] }))}
                />
                <SegmentedControl
                    label="How the chart is split"
                    value={split}
                    onValueChange={(next) => isOneOf(AI_SPLITS, next) && onSplit(next)}
                    options={AI_SPLITS.map((value) => ({ value, label: SPLIT_WORDS[value] }))}
                />
                <button type="button" className="work-link" aria-pressed={table} onClick={() => onTable(!table)}>
                    Table
                </button>
            </div>
            <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 pb-2 text-xs" aria-label="Colours">
                {series.map((part) => (
                    <li key={part.key} className="flex items-center gap-1.5">
                        <Swatch slot={part.slot} />
                        {part.name}
                    </li>
                ))}
            </ul>
            {overlaps && (
                <p className="m-0 pb-2 text-xs text-muted-foreground">
                    The parts do not add up to the sum. A run counts once in the sum, when it began, and once under each{" "}
                    {SPLIT_WORDS[split].toLowerCase()} that it used.
                </p>
            )}
            {table ? (
                <div className="overflow-auto" style={{ maxHeight: HEIGHT }}>
                    <table className="w-full border-collapse text-xs tabular-nums">
                        <caption className="sr-only">
                            {MEASURE_WORDS[measure]} by {SPLIT_WORDS[split].toLowerCase()}, {rangeLabel}
                        </caption>
                        <thead>
                            <tr className="border-b border-[var(--work-hairline)] text-muted-foreground">
                                <th scope="col" className="py-1 pr-3 text-left font-normal">
                                    When
                                </th>
                                {series.map((part) => (
                                    <th key={part.key} scope="col" className="py-1 pr-3 text-right font-normal">
                                        {part.name}
                                    </th>
                                ))}
                                <th scope="col" className="py-1 text-right font-normal">
                                    Sum
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map(({ label, bar }) => (
                                <tr key={bar.t} className="border-b border-[var(--work-hairline)]">
                                    <th scope="row" className="py-1 pr-3 text-left font-normal">
                                        {label}
                                    </th>
                                    {series.map((part) => (
                                        <td key={part.key} className="pr-3 text-right">
                                            {cellWords(bar.parts[part.key], measure)}
                                        </td>
                                    ))}
                                    <td className="text-right">
                                        {Object.keys(bar.parts).length === 0
                                            ? cellWords(undefined, measure)
                                            : formatMeasure(bar.total, measure)}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : empty ? (
                <div className="flex items-center justify-center px-6" style={{ height: HEIGHT }}>
                    <p className="m-0 text-center text-[0.8125rem] text-muted-foreground">
                        {measure === "paid"
                            ? "Nothing was paid here: every call was covered or had no price."
                            : measure === "time"
                              ? "No call here says how long it took."
                              : `No ${MEASURE_WORDS[measure].toLowerCase()} to show here.`}
                    </p>
                </div>
            ) : (
                <div style={{ height: HEIGHT }} className="min-w-0">
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={rows} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
                            <CartesianGrid {...chartGridProps} />
                            <XAxis dataKey="label" {...chartAxisProps} interval="preserveStartEnd" minTickGap={16} />
                            <YAxis
                                {...chartAxisProps}
                                width={56}
                                tickFormatter={(value: number) => formatMeasure(value, measure)}
                            />
                            <Tooltip
                                cursor={{ fill: "var(--work-wash-strong)" }}
                                content={<BarTip series={series} measure={measure} />}
                            />
                            {series.map((part) => (
                                <Bar
                                    key={part.key}
                                    dataKey={(row: BarRow) => row.bar.parts[part.key] ?? 0}
                                    name={part.name}
                                    stackId="usage"
                                    fill={seriesColor(part.slot)}
                                    stroke="var(--background)"
                                    strokeWidth={1}
                                    maxBarSize={48}
                                    isAnimationActive={false}
                                />
                            ))}
                        </BarChart>
                    </ResponsiveContainer>
                </div>
            )}
        </section>
    );
}
