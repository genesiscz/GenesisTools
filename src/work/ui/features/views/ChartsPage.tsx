/**
 * Flow charts from the journal (M3-28): items made and finished per week, and how many days the finished ones took
 * from their claim (cycle time) and from their creation (lead time). The page reads the `changes` feed back to the
 * first shown week, 500 changes per read, at most 20 reads.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@genesiscz/utils/ui/components/card";
import { useQuery } from "@tanstack/react-query";
import {
    Bar,
    BarChart,
    CartesianGrid,
    ChartContainer,
    chartAxisProps,
    chartColors,
    chartGridProps,
    chartTooltipStyle,
    Legend,
    Line,
    LineChart,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "@ui/graphs";
import { axisStep, CHART_WEEKS, daysLabel, FLOW_KINDS, flowWeeks, type JournalRow } from "./charts-model";
import { addDays, localDay, shortDay, weekOf } from "./days";
import { ProjectSelect } from "./parts";
import { weekColumns } from "./workload-model";

export interface ChartsSearch {
    weeks?: number;
    project?: string;
}

const PAGE = 500;
const MAX_READS = 20;

interface FlowRead {
    rows: JournalRow[];
    /** The reads stopped at MAX_READS before they reached the first week. */
    cut: boolean;
}

async function readFlow(project: string | undefined, since: string): Promise<FlowRead> {
    const rows: JournalRow[] = [];
    let before: number | undefined;

    for (let read = 0; read < MAX_READS; read += 1) {
        const reply = await callWork("changes", {
            kinds: [...FLOW_KINDS],
            since,
            limit: PAGE,
            ...(project === undefined ? {} : { project }),
            ...(before === undefined ? {} : { before }),
        });
        const page = unwrapWork("changes", reply).changes;
        rows.push(...page);

        if (page.length < PAGE) {
            return { rows, cut: false };
        }

        before = Math.min(...page.map((row) => row.seq));
    }

    return { rows, cut: true };
}

export function ChartsPage({
    search,
    onSearchChange,
}: {
    search: ChartsSearch;
    onSearchChange: (patch: Partial<ChartsSearch>) => void;
}) {
    const count = search.weeks ?? 12;
    const weeks = weekColumns(addDays(weekOf(localDay()), -7 * (count - 1)), count);
    const since = `${weeks[0]}T00:00:00.000Z`;
    const flow = useQuery({
        queryKey: ["work", "views", "flow", search.project ?? "", since],
        queryFn: () => readFlow(search.project, since),
    });
    const result = flow.data === undefined ? undefined : flowWeeks(flow.data.rows, weeks);
    const data = (result?.weeks ?? []).map((week) => ({ ...week, label: shortDay(week.week) }));
    // Both charts print a label every step-th week from the first, so no week label goes missing by chance (W-17).
    const labelEvery = axisStep(count) - 1;

    return (
        <div className="work-page">
            <h1 className="sr-only">Charts</h1>
            <div className="work-bar">
                <select
                    aria-label="Weeks"
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                    value={count}
                    onChange={(event) => {
                        const picked = Number(event.currentTarget.value);
                        onSearchChange({ weeks: picked === 12 ? undefined : picked });
                    }}
                >
                    {CHART_WEEKS.map((value) => (
                        <option key={value} value={value}>
                            Last {value} weeks
                        </option>
                    ))}
                </select>
                <ProjectSelect value={search.project} onChange={(project) => onSearchChange({ project })} />
                {flow.data !== undefined && (
                    <span className="work-count">
                        {flow.data.rows.length} changes read{flow.data.cut ? ", cut at the read limit" : ""}
                    </span>
                )}
            </div>
            <div className="work-main">
                {result === undefined ? (
                    flow.error !== null ? (
                        <ReadError what="The charts" error={flow.error} onRetry={() => void flow.refetch()} />
                    ) : (
                        <LoadingRows />
                    )
                ) : (
                    <div className="flex flex-col gap-4 px-[var(--work-pad-x)] py-3" data-charts="">
                        {flow.error !== null && (
                            <ReadError
                                what="The charts"
                                error={flow.error}
                                onRetry={() => void flow.refetch()}
                                kept
                                className="px-0"
                            />
                        )}
                        <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                            <Figure label="Made" value={String(result.summary.created)} />
                            <Figure label="Finished" value={String(result.summary.finished)} />
                            <Figure label="Dropped" value={String(result.summary.dropped)} />
                            <Figure label="Cycle time, median" value={daysLabel(result.summary.cycleMedian)} />
                            <Figure label="Cycle time, 85%" value={daysLabel(result.summary.cycleP85)} />
                            <Figure label="Lead time, median" value={daysLabel(result.summary.leadMedian)} />
                        </dl>
                        <div className="grid gap-4 xl:grid-cols-2">
                            <ChartContainer
                                title="Made and finished per week"
                                description="Made counts every new item, spotted ones too; finished is the first move to fixed or done."
                                height={260}
                            >
                                <ResponsiveContainer width="100%" height="100%">
                                    <BarChart data={data}>
                                        <CartesianGrid {...chartGridProps} />
                                        <XAxis dataKey="label" {...chartAxisProps} interval={labelEvery} />
                                        <YAxis allowDecimals={false} {...chartAxisProps} width={32} />
                                        <Tooltip contentStyle={chartTooltipStyle} />
                                        <Legend wrapperStyle={{ fontSize: 12 }} />
                                        <Bar
                                            dataKey="created"
                                            name="Made"
                                            fill={chartColors.cyan}
                                            radius={[3, 3, 0, 0]}
                                        />
                                        <Bar
                                            dataKey="spotted"
                                            name="Spotted"
                                            fill={chartColors.amber}
                                            radius={[3, 3, 0, 0]}
                                        />
                                        <Bar
                                            dataKey="finished"
                                            name="Finished"
                                            fill={chartColors.emerald}
                                            radius={[3, 3, 0, 0]}
                                        />
                                        <Bar
                                            dataKey="dropped"
                                            name="Dropped"
                                            fill={chartColors.slate}
                                            radius={[3, 3, 0, 0]}
                                        />
                                    </BarChart>
                                </ResponsiveContainer>
                            </ChartContainer>
                            {data.some((week) => typeof week.cycle === "number" || typeof week.lead === "number") ? (
                                <ChartContainer
                                    title={DAYS_TITLE}
                                    description={`Cycle time runs from the first claim, lead time from the creation. Only items whose claim or creation is in these weeks count (${result.summary.cycleCounted} of ${result.summary.finished} finished had a claim).`}
                                    height={DAYS_HEIGHT}
                                >
                                    <ResponsiveContainer width="100%" height="100%">
                                        <LineChart data={data}>
                                            <CartesianGrid {...chartGridProps} />
                                            <XAxis dataKey="label" {...chartAxisProps} interval={labelEvery} />
                                            <YAxis {...chartAxisProps} width={32} />
                                            <Tooltip contentStyle={chartTooltipStyle} />
                                            <Legend wrapperStyle={{ fontSize: 12 }} />
                                            <Line
                                                dataKey="cycle"
                                                name="Cycle time (days)"
                                                stroke={chartColors.violet}
                                                connectNulls
                                            />
                                            <Line
                                                dataKey="lead"
                                                name="Lead time (days)"
                                                stroke={chartColors.cyan}
                                                connectNulls
                                            />
                                        </LineChart>
                                    </ResponsiveContainer>
                                </ChartContainer>
                            ) : (
                                <NoDays
                                    description={`Cycle time runs from the first claim, lead time from the creation. Only items whose claim or creation is in these weeks count (${result.summary.cycleCounted} of ${result.summary.finished} finished had a claim).`}
                                />
                            )}
                        </div>
                        <table className="w-full border-collapse text-[0.8125rem]" data-flow-table="">
                            <caption className="pb-1 text-left text-xs text-muted-foreground">
                                The numbers behind the charts
                            </caption>
                            <thead>
                                <tr className="border-b border-[var(--work-hairline)] text-xs text-muted-foreground">
                                    {[
                                        "Week of",
                                        "Made",
                                        "Spotted",
                                        "Finished",
                                        "Dropped",
                                        "Cycle time",
                                        "Lead time",
                                    ].map((head) => (
                                        <th key={head} scope="col" className="py-1 pr-3 text-left font-normal">
                                            {head}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {result.weeks.map((week) => (
                                    <tr key={week.week} className="border-b border-[var(--work-hairline)] tabular-nums">
                                        <th scope="row" className="py-1 pr-3 text-left font-normal">
                                            {shortDay(week.week)}
                                        </th>
                                        <td className="pr-3">{week.created}</td>
                                        <td className="pr-3">{week.spotted}</td>
                                        <td className="pr-3">{week.finished}</td>
                                        <td className="pr-3">{week.dropped}</td>
                                        <td className="pr-3">{daysLabel(week.cycle)}</td>
                                        <td className="pr-3">{daysLabel(week.lead)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </div>
    );
}

const DAYS_TITLE = "Days to finish, median per week";
const DAYS_HEIGHT = 260;

/**
 * The days chart with no finished item to measure: the same card and height as the chart, with a note in place of the
 * empty axes. A plain child of the chart box gets no size (the box sizes only charts), so this is a card of its own.
 */
function NoDays({ description }: { description: string }) {
    return (
        <Card className="min-w-0 overflow-hidden">
            <CardHeader className="gap-1">
                <CardTitle>{DAYS_TITLE}</CardTitle>
                <CardDescription>{description}</CardDescription>
            </CardHeader>
            <CardContent className="min-w-0 pt-0">
                <div style={{ height: DAYS_HEIGHT }} className="flex items-center justify-center px-6">
                    <p className="max-w-sm text-center text-[0.8125rem] leading-5 text-muted-foreground">
                        No item finished in these weeks after a claim or a creation in them, so there are no days to
                        show. Pick more weeks, or finish a claimed item.
                    </p>
                </div>
            </CardContent>
        </Card>
    );
}

function Figure({ label, value }: { label: string; value: string }) {
    return (
        <div className="rounded-md border border-[var(--work-hairline)] px-3 py-2">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="m-0 text-lg font-medium tabular-nums">{value}</dd>
        </div>
    );
}
