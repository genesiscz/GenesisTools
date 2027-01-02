/**
 * AI usage: every AI run that worked for the owner, what it cost and what came out of it. The store answers with the
 * whole window as cells and one page of the log, so the charts follow a filter at once and the log reads again.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { useOpenItem, WithDetail } from "@app/work/ui/features/views/parts";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { workKeys } from "@app/work/ui/lib/hooks";
import { Skeleton } from "@genesiscz/utils/ui/components/skeleton";
import { AI_RUN_KINDS, type AiUsageResult } from "@genesiscz/utils/work/ai-usage/shapes";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { RefreshCw } from "lucide-react";
import {
    AI_LOG_OUTCOMES,
    AI_RANGES,
    AI_SPLITS,
    type AiSearch,
    DEFAULT_MEASURE,
    DEFAULT_RANGE,
    DEFAULT_SPLIT,
    filterCells,
    hasFilters,
    KIND_WORDS,
    NO_FILTERS,
    nameOfSplit,
    OUTCOME_WORDS,
    pageShows,
    parseAiSearch,
    RANGE_WORDS,
    rankBy,
    seriesSlots,
    stackBars,
    sumCells,
} from "./ai-usage-model";
import "./ai-usage.css";
import { Figures } from "./Figures";
import { Pauses } from "./Pauses";
import { RankList } from "./Ranks";
import { RunLog } from "./RunLog";
import { UsageChart } from "./UsageChart";

const CONTROL = "h-7 max-w-44 rounded-md border border-input bg-background px-1.5 text-xs";
/** No write marks this read as stale, so the page reads again by its own clock; a hidden tab does not. */
const READ_EVERY_MS = 120_000;

function useUsage(search: AiSearch) {
    const params = {
        since: search.range ?? DEFAULT_RANGE,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        kind: search.kind,
        source: search.source,
        account: search.account,
        model: search.model,
        outcome: search.outcome,
    };

    return useInfiniteQuery({
        queryKey: workKeys.method("aiUsage", params),
        queryFn: async ({ pageParam }) =>
            unwrapWork("aiUsage", await callWork("aiUsage", { ...params, before: pageParam })),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (last) => last.next ?? undefined,
        placeholderData: keepPreviousData,
        refetchInterval: READ_EVERY_MS,
        refetchIntervalInBackground: false,
    });
}

interface Choice {
    id: string;
    name: string;
}

function FilterSelect({
    label,
    value,
    choices,
    onChange,
}: {
    label: string;
    value: string | undefined;
    choices: readonly Choice[];
    onChange: (next: string | undefined) => void;
}) {
    // A value the address names but this window does not hold still shows as the choice.
    const listed = value !== undefined && !choices.some((choice) => choice.id === value);
    const all = listed ? [{ id: value, name: value }, ...choices] : choices;

    return (
        <select
            aria-label={label}
            className={CONTROL}
            value={value ?? ""}
            onChange={(event) => onChange(event.currentTarget.value || undefined)}
        >
            <option value="">{label}: all</option>
            {all.map((choice) => (
                <option key={choice.id} value={choice.id}>
                    {choice.name}
                </option>
            ))}
        </select>
    );
}

export function AiUsagePage({
    search,
    onSearchChange,
}: {
    search: AiSearch;
    onSearchChange: (patch: Partial<AiSearch>) => void;
}) {
    const usage = useUsage(search);
    const data = usage.data?.pages[0];
    const setItem = (item: string | undefined): void => onSearchChange({ item });
    const open = useOpenItem(setItem);
    const models = [...new Set((data?.cells ?? []).map((cell) => cell.model))].sort();
    const runs = usage.data?.pages.flatMap((page) => page.runs) ?? [];

    return (
        <div className="work-page">
            <h1 className="sr-only">AI usage</h1>
            <div className="work-bar">
                <select
                    aria-label="Range"
                    className={CONTROL}
                    value={search.range ?? DEFAULT_RANGE}
                    onChange={(event) =>
                        onSearchChange({ range: parseAiSearch({ range: event.currentTarget.value }).range })
                    }
                >
                    {AI_RANGES.map((range) => (
                        <option key={range} value={range}>
                            Last {RANGE_WORDS[range]}
                        </option>
                    ))}
                </select>
                <FilterSelect
                    label="Kind"
                    value={search.kind}
                    choices={AI_RUN_KINDS.map((kind) => ({ id: kind, name: KIND_WORDS[kind] }))}
                    onChange={(kind) => onSearchChange({ kind: parseAiSearch({ kind }).kind })}
                />
                <FilterSelect
                    label="Source"
                    value={search.source}
                    choices={(data?.sources ?? []).map(({ id, title }) => ({ id, name: title }))}
                    onChange={(source) => onSearchChange({ source })}
                />
                <FilterSelect
                    label="Account"
                    value={search.account}
                    choices={data?.accounts ?? []}
                    onChange={(account) => onSearchChange({ account })}
                />
                <FilterSelect
                    label="Model"
                    value={search.model}
                    choices={models.map((model) => ({ id: model, name: model }))}
                    onChange={(model) => onSearchChange({ model })}
                />
                <FilterSelect
                    label="Outcome"
                    value={search.outcome}
                    choices={AI_LOG_OUTCOMES.map((outcome) => ({ id: outcome, name: OUTCOME_WORDS[outcome] }))}
                    onChange={(outcome) => onSearchChange({ outcome: parseAiSearch({ outcome }).outcome })}
                />
                {hasFilters(search) && (
                    <button type="button" className="work-link" onClick={() => onSearchChange(NO_FILTERS)}>
                        Clear
                    </button>
                )}
                <span className="ms-auto flex items-center gap-1 text-xs text-muted-foreground">
                    {usage.dataUpdatedAt > 0 && (
                        <span>Read {formatDate(new Date(usage.dataUpdatedAt).toISOString(), "dayTime")}</span>
                    )}
                    <IconButton
                        size="sm"
                        aria-label="Read again"
                        title="Read again"
                        aria-busy={usage.isFetching}
                        icon={<RefreshCw className={usage.isFetching ? "size-3.5 animate-spin" : "size-3.5"} />}
                        onClick={() => void usage.refetch()}
                    />
                </span>
            </div>
            <WithDetail item={search.item} onClose={() => setItem(undefined)} onOpenItem={open}>
                <div className="mx-auto flex max-w-[100rem] flex-col gap-3 px-[var(--work-pad-x)] py-3">
                    {usage.isError && (
                        <ReadError
                            what="The AI usage"
                            error={usage.error}
                            kept={data !== undefined}
                            onRetry={() => void usage.refetch()}
                            className="px-0"
                        />
                    )}
                    {data === undefined ? (
                        usage.isError ? null : (
                            <Loading />
                        )
                    ) : (
                        <Body
                            data={data}
                            search={search}
                            onSearchChange={onSearchChange}
                            onOpenItem={open}
                            runs={runs}
                            stale={usage.isPlaceholderData}
                            more={
                                usage.hasNextPage
                                    ? { busy: usage.isFetchingNextPage, run: () => void usage.fetchNextPage() }
                                    : undefined
                            }
                        />
                    )}
                </div>
            </WithDetail>
        </div>
    );
}

function Loading() {
    return (
        <div aria-busy="true" aria-label="Reading the AI usage" className="flex flex-col gap-3">
            <Skeleton className="h-24" />
            <Skeleton className="h-96" />
            <Skeleton className="h-48" />
        </div>
    );
}

function Body({
    data,
    search,
    onSearchChange,
    onOpenItem,
    runs,
    stale,
    more,
}: {
    data: AiUsageResult;
    search: AiSearch;
    onSearchChange: (patch: Partial<AiSearch>) => void;
    onOpenItem: (ref: string) => void;
    runs: AiUsageResult["runs"];
    stale: boolean;
    more: { busy: boolean; run: () => void } | undefined;
}) {
    const measure = search.measure ?? DEFAULT_MEASURE;
    const rangeWords = `last ${RANGE_WORDS[search.range ?? DEFAULT_RANGE]}`;
    const split = search.split ?? DEFAULT_SPLIT;
    const cells = filterCells(data.cells, data.sources, search);
    const slots = {
        account: seriesSlots(data.cells, "account"),
        model: seriesSlots(data.cells, "model"),
        source: seriesSlots(data.cells, "source"),
    };
    const chart = stackBars({
        cells,
        filter: search,
        buckets: data.window.buckets,
        split,
        measure,
        slots: slots[split],
        nameOf: nameOfSplit(data, split),
    });

    const shows = pageShows(data);

    return (
        <>
            <Pauses pauses={data.pauses} held={data.held} />
            {shows === "nothing" ? (
                <div className="work-note px-0">
                    <p className="m-0 font-medium text-foreground">No AI run in the {rangeWords}</p>
                    <p className="m-0">
                        A run shows here when an integration reads with a model, an agent works on items, or a model
                        writes a text for you. A longer range can hold older ones.
                    </p>
                </div>
            ) : (
                <>
                    {shows === "log" ? (
                        <p className="m-0 text-xs text-muted-foreground">
                            No model was called in the {rangeWords}, so there is nothing to sum or to draw.
                        </p>
                    ) : (
                        <>
                            <Figures total={sumCells(cells, search)} />
                            {search.outcome !== undefined && (
                                <p className="m-0 text-xs text-muted-foreground">
                                    The outcome filter changes the log only. The figures and charts count every outcome.
                                </p>
                            )}
                            <UsageChart
                                series={chart.series}
                                bars={chart.bars}
                                overlaps={chart.overlaps}
                                grain={data.window.grain}
                                rangeLabel={`the ${rangeWords}`}
                                measure={measure}
                                split={split}
                                table={search.view === "table"}
                                onMeasure={(next) =>
                                    onSearchChange({ measure: parseAiSearch({ measure: next }).measure })
                                }
                                onSplit={(next) => onSearchChange({ split: parseAiSearch({ split: next }).split })}
                                onTable={(next) => onSearchChange({ view: next ? "table" : undefined })}
                            />
                            <div className="grid gap-3 md:grid-cols-3">
                                {AI_SPLITS.map((by) => (
                                    <RankList
                                        key={by}
                                        split={by}
                                        // Its own filter is left out, so the other rows stay there to pick.
                                        rows={rankBy(
                                            filterCells(data.cells, data.sources, { ...search, [by]: undefined }),
                                            search,
                                            by,
                                            measure
                                        )}
                                        measure={measure}
                                        picked={search[by]}
                                        slots={slots[by]}
                                        nameOf={nameOfSplit(data, by)}
                                        onPick={(id) => onSearchChange({ [by]: id })}
                                    />
                                ))}
                            </div>
                        </>
                    )}
                    <section className={stale ? "opacity-60" : undefined} aria-busy={stale}>
                        <div className="flex items-baseline gap-2 pb-1">
                            <h2 className="m-0 text-sm font-medium">Log</h2>
                            <span className="text-xs text-muted-foreground" aria-live="polite">
                                {/* Rows, not runs: a time in which an integration stood still has a row, and it is no run. */}
                                {runs.length} of {data.matching} {data.matching === 1 ? "row" : "rows"}
                            </span>
                        </div>
                        {data.matching === 0 && hasFilters(search) ? (
                            <div className="work-note px-0">
                                <p className="m-0">No run matches these filters.</p>
                                <button
                                    type="button"
                                    className="work-link self-start px-0 underline"
                                    onClick={() => onSearchChange(NO_FILTERS)}
                                >
                                    Clear the filters
                                </button>
                            </div>
                        ) : (
                            <RunLog data={data} runs={runs} onOpenItem={onOpenItem} />
                        )}
                        {more !== undefined && (
                            <Button
                                size="sm"
                                className="mt-2"
                                aria-busy={more.busy}
                                disabled={more.busy || stale}
                                onClick={more.run}
                            >
                                {more.busy ? "Reading…" : "Show more"}
                            </Button>
                        )}
                    </section>
                </>
            )}
            {data.notes.length > 0 && (
                <footer className="border-t border-[var(--work-hairline)] pt-2 text-xs text-muted-foreground">
                    {data.notes.map((note) => (
                        <p key={note} className="m-0">
                            {note}
                        </p>
                    ))}
                </footer>
            )}
        </>
    );
}
