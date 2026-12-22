/**
 * The workload (M2-17, M3-25): who has how many estimated hours in each week, from the open items' estimates spread
 * over their working days. A cell turns warm from 80% of the weekly hours and red above them; a click lists the
 * items behind the number. Round 4 adds the views that need no estimate: open items per person, and the open work
 * with no estimate or no day, where both are typed in place.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { openOutlineParams } from "@app/work/ui/features/blocks/blocks-model";
import { workerLabel } from "@app/work/ui/features/filters/filters";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button } from "@ui/arc/button/button";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useMemo, useRef } from "react";
import { addDays, localDay, shortDay, weekOf } from "./days";
import { ProjectSelect, useOpenItem, WithDetail } from "./parts";
import { ItemsTable, PersonName, PlanList } from "./WorkloadViews";
import {
    cellHours,
    countRows,
    hoursLabel,
    isPersonOf,
    LATER,
    LOAD_BY,
    type LoadBy,
    type LoadShare,
    type LoadTone,
    loadTone,
    NO_DATES,
    NOBODY,
    notEstimated,
    notPlanned,
    OVERDUE,
    openWork,
    WORKLOAD_VIEW_LABEL,
    WORKLOAD_VIEWS,
    WORKLOAD_WEEKS,
    type WorkloadView,
    weekColumns,
    workloadRows,
} from "./workload-model";

export interface WorkloadSearch {
    /** The view; the setting "Workload opens with" when absent. */
    view?: WorkloadView;
    by?: LoadBy;
    /** A day of the first shown week; this week when absent. */
    from?: string;
    weeks?: number;
    /** The hours one person has in a week. */
    capacity?: number;
    project?: string;
    /** The lists: only the items of this person of the rows ("none": of nobody). */
    person?: string;
    item?: string;
}

export const DEFAULT_CAPACITY = 40;
const NO_NODES: OutlineNode[] = [];
const MIN_CAPACITY = 1;
const MAX_CAPACITY = 168;
/** A week over or near its capacity says so in a mark and in words, not by its colour alone. */
const TONE_MARK: Partial<Record<LoadTone, { mark: string; words: string }>> = {
    warn: { mark: "!", words: "near capacity" },
    danger: { mark: "!!", words: "over capacity" },
};
const BY_LABEL: Record<LoadBy, string> = { worker: "Worker", for: "For whom" };
const TONE_CLASS: Record<LoadTone, string> = {
    quiet: "text-muted-foreground",
    ok: "",
    warn: "bg-[color-mix(in_oklch,var(--warning,orange)_18%,transparent)]",
    danger: "bg-[color-mix(in_oklch,var(--destructive)_22%,transparent)] font-medium",
};

export function WorkloadPage({
    search,
    onSearchChange,
}: {
    search: WorkloadSearch;
    onSearchChange: (patch: Partial<WorkloadSearch>) => void;
}) {
    const { settings } = useWorkSettings();
    const view = search.view ?? settings.workload.view;
    const by = search.by ?? "worker";
    const count = search.weeks ?? 8;
    const capacity = search.capacity ?? DEFAULT_CAPACITY;
    const from = weekOf(search.from ?? localDay());
    const weeks = weekColumns(from, count);
    const onOpenItem = useOpenItem((item) => onSearchChange({ item }));
    // The read of every open item, every level, that the overview and the blocks make too.
    const outline = useQuery({
        ...workQuery("outline", openOutlineParams(search.project)),
        placeholderData: keepPreviousData,
    });
    const nodes = outline.data?.nodes ?? NO_NODES;
    const rows = useMemo(() => workloadRows(nodes, by, weeks), [nodes, by, from, count]);
    const counts = useMemo(
        () => ({
            open: openWork(nodes).length,
            unestimated: notEstimated(nodes).length,
            unplanned: notPlanned(nodes).length,
        }),
        [nodes]
    );
    const people = useMemo(() => (view === "items" ? countRows(nodes, by) : []), [nodes, by, view]);
    // An item estimated or given a day here stays in the list until the list changes, so the row does not jump away.
    const keptKey = `${view}|${search.project ?? ""}|${search.person ?? ""}|${by}`;
    const kept = useRef({ key: keptKey, refs: new Set<string>() });

    if (kept.current.key !== keptKey) {
        kept.current = { key: keptKey, refs: new Set<string>() };
    }

    const listed = useMemo(() => {
        if (view !== "unestimated" && view !== "unplanned") {
            return NO_NODES;
        }

        const person = search.person;
        const base = (view === "unestimated" ? notEstimated(nodes) : notPlanned(nodes)).filter(
            (node) => person === undefined || isPersonOf(node, by, person)
        );
        const refs = new Set(base.map((node) => node.ref));
        const still = openWork(nodes).filter((node) => kept.current.refs.has(node.ref) && !refs.has(node.ref));

        for (const node of base) {
            kept.current.refs.add(node.ref);
        }

        return [...base, ...still];
    }, [nodes, view, by, search.person]);
    const columns = [OVERDUE, ...weeks, LATER, NO_DATES];
    const shownColumns = columns.filter(
        (column) => weeks.includes(column) || rows.some((row) => cellHours(row.cells.get(column)) > 0)
    );
    const personLabel = (person: string) =>
        person === ""
            ? by === "worker"
                ? "Nobody claimed"
                : "Nobody named"
            : by === "worker"
              ? workerLabel(person)
              : person;
    const pickView = (next: WorkloadView) =>
        onSearchChange({ view: next === settings.workload.view ? undefined : next, person: undefined });
    const listView = view === "unestimated" || view === "unplanned";
    const columnLabel = (column: string) =>
        column === OVERDUE
            ? "Overdue"
            : column === LATER
              ? "Later"
              : column === NO_DATES
                ? "No dates"
                : shortDay(column);

    return (
        <div className="work-page">
            <h1 className="sr-only">Workload</h1>
            <div className="work-bar">
                {/* Too narrow for the four views (the side panel), the control scrolls inside itself with faded edges. */}
                <SegmentedControl
                    label="View"
                    value={view}
                    className="min-w-0 max-w-full"
                    onValueChange={(next) => {
                        const picked = WORKLOAD_VIEWS.find((value) => value === next);

                        if (picked !== undefined) {
                            pickView(picked);
                        }
                    }}
                    options={WORKLOAD_VIEWS.map((value) => ({
                        value,
                        label: WORKLOAD_VIEW_LABEL[value],
                        ...(outline.data === undefined || (value !== "unestimated" && value !== "unplanned")
                            ? {}
                            : {
                                  accessory: <span className="work-count ml-1.5">{counts[value]}</span>,
                              }),
                    }))}
                />
                <SegmentedControl
                    label="Rows"
                    value={by}
                    onValueChange={(next) => {
                        const picked = LOAD_BY.find((value) => value === next);

                        if (picked !== undefined) {
                            onSearchChange({ by: picked === "worker" ? undefined : picked, person: undefined });
                        }
                    }}
                    options={LOAD_BY.map((value) => ({ value, label: BY_LABEL[value] }))}
                />
                <ProjectSelect value={search.project} onChange={(project) => onSearchChange({ project })} />
                {listView && search.person !== undefined && (
                    <span className="flex items-center gap-1 rounded-md bg-[var(--work-wash)] py-0.5 pr-1 pl-2 text-xs">
                        {BY_LABEL[by]}:{" "}
                        <PersonName
                            person={search.person === NOBODY ? "" : search.person}
                            words={personLabel(search.person === NOBODY ? "" : search.person)}
                        />
                        <button
                            type="button"
                            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                            aria-label="Show everyone's items"
                            onClick={() => onSearchChange({ person: undefined })}
                        >
                            <X className="size-3" />
                        </button>
                    </span>
                )}
            </div>
            <WithDetail item={search.item} onClose={() => onSearchChange({ item: undefined })} onOpenItem={onOpenItem}>
                {outline.data !== undefined && outline.error !== null && (
                    <ReadError what="The workload" error={outline.error} onRetry={() => void outline.refetch()} kept />
                )}
                {outline.data === undefined ? (
                    outline.error !== null ? (
                        <ReadError what="The workload" error={outline.error} onRetry={() => void outline.refetch()} />
                    ) : (
                        <LoadingRows />
                    )
                ) : view === "items" ? (
                    <ItemsTable
                        rows={people}
                        byLabel={BY_LABEL[by]}
                        personLabel={personLabel}
                        onPick={(next, person) => onSearchChange({ view: next, person })}
                    />
                ) : listView ? (
                    <PlanList
                        nodes={nodes}
                        listed={listed}
                        by={by}
                        byLabel={BY_LABEL[by]}
                        personLabel={personLabel}
                        project={search.project}
                        empty={
                            view === "unestimated"
                                ? "Every open item at the bottom of the tree has an estimate."
                                : "Every open item at the bottom of the tree has a start or a due day."
                        }
                        onOpenItem={onOpenItem}
                    />
                ) : rows.length === 0 ? (
                    <NoHours
                        open={counts.open}
                        unestimated={counts.unestimated}
                        onView={(next) => onSearchChange({ view: next, person: undefined })}
                    />
                ) : (
                    <div className="overflow-x-auto px-[var(--work-pad-x)] py-3">
                        {/* The weeks and the hours of a week belong to this table, so their controls sit over it. */}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2" data-workload-weeks="">
                            <span className="flex items-center gap-1">
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    aria-label="Earlier weeks"
                                    onClick={() => onSearchChange({ from: addDays(from, -7 * count) })}
                                >
                                    <ChevronLeft className="size-4" />
                                </Button>
                                <span className="text-[0.8125rem] font-medium">
                                    {shortDay(from)} to {shortDay(addDays(from, count * 7 - 1))}
                                </span>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    aria-label="Later weeks"
                                    onClick={() => onSearchChange({ from: addDays(from, 7 * count) })}
                                >
                                    <ChevronRight className="size-4" />
                                </Button>
                            </span>
                            <button
                                type="button"
                                className="work-link"
                                onClick={() => onSearchChange({ from: undefined })}
                            >
                                This week
                            </button>
                            <select
                                aria-label="Weeks"
                                className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                                value={count}
                                onChange={(event) => {
                                    const weeksPicked = Number(event.currentTarget.value);
                                    onSearchChange({ weeks: weeksPicked === 8 ? undefined : weeksPicked });
                                }}
                            >
                                {WORKLOAD_WEEKS.map((value) => (
                                    <option key={value} value={value}>
                                        {value} weeks
                                    </option>
                                ))}
                            </select>
                            <label className="flex items-center gap-1.5 text-xs">
                                Hours a week
                                <input
                                    // A new address (Back, a link) puts its value in the field; the field writes on leave and Enter.
                                    key={capacity}
                                    type="number"
                                    min={MIN_CAPACITY}
                                    max={MAX_CAPACITY}
                                    className="h-7 w-16 rounded-md border border-input bg-background px-1.5 text-xs"
                                    defaultValue={capacity}
                                    onKeyDown={(event) => {
                                        if (event.key === "Enter") {
                                            event.currentTarget.blur();
                                        }
                                    }}
                                    onBlur={(event) => {
                                        const value = Number(event.currentTarget.value);

                                        // Hours outside the field's own bounds are not saved; the field goes back.
                                        if (!(value >= MIN_CAPACITY && value <= MAX_CAPACITY)) {
                                            event.currentTarget.value = String(capacity);
                                            return;
                                        }

                                        onSearchChange({ capacity: value === DEFAULT_CAPACITY ? undefined : value });
                                    }}
                                />
                            </label>
                        </div>
                        {counts.unestimated > 0 && (
                            <p className="m-0 pb-2 text-xs text-muted-foreground" data-unestimated-note="">
                                {counts.unestimated === 1
                                    ? "1 open item has no estimate, so it is not in these hours."
                                    : `${counts.unestimated} open items have no estimate, so they are not in these hours.`}{" "}
                                <button
                                    type="button"
                                    className="work-link inline px-0 py-0 underline"
                                    onClick={() => onSearchChange({ view: "unestimated", person: undefined })}
                                >
                                    Estimate them
                                </button>
                            </p>
                        )}
                        <table className="w-full border-collapse text-[0.8125rem]" data-workload="">
                            <caption className="pb-2 text-left text-xs text-muted-foreground">
                                Estimated hours of open items. An item with a start and a due day spreads them over the
                                working days between; a parent's own estimate counts only when nothing below it has one.
                                Over {capacity} h is red and marked !!, from {Math.round(capacity * 0.8)} h warm and
                                marked !.
                            </caption>
                            <thead>
                                <tr className="border-b border-[var(--work-hairline)] text-xs text-muted-foreground">
                                    <th scope="col" className="py-1 pr-3 text-left font-normal">
                                        {BY_LABEL[by]}
                                    </th>
                                    {shownColumns.map((column) => (
                                        <th
                                            scope="col"
                                            key={column}
                                            className={cn(
                                                "px-1 py-1 text-right font-normal tabular-nums",
                                                column === weekOf(localDay()) && "text-foreground"
                                            )}
                                        >
                                            {columnLabel(column)}
                                        </th>
                                    ))}
                                    <th scope="col" className="py-1 pl-3 text-right font-normal">
                                        Total
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map((row) => (
                                    <tr
                                        key={row.person}
                                        className="border-b border-[var(--work-hairline)]"
                                        data-person={row.person}
                                    >
                                        <th scope="row" className="max-w-[14rem] py-1 pr-3 text-left font-medium">
                                            <PersonName person={row.person} words={personLabel(row.person)} />
                                        </th>
                                        {shownColumns.map((column) => (
                                            <td key={column} className="px-0.5 py-0.5 text-right">
                                                <LoadCell
                                                    shares={row.cells.get(column) ?? []}
                                                    tone={
                                                        // Nobody's work is no one person's week, so it gets no capacity colour.
                                                        weeks.includes(column) && row.person !== ""
                                                            ? loadTone(cellHours(row.cells.get(column)), capacity)
                                                            : cellHours(row.cells.get(column)) > 0
                                                              ? "ok"
                                                              : "quiet"
                                                    }
                                                    label={`${personLabel(row.person)}, ${columnLabel(column)}`}
                                                    onOpen={onOpenItem}
                                                />
                                            </td>
                                        ))}
                                        <td className="py-1 pl-3 text-right tabular-nums">{hoursLabel(row.total)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </WithDetail>
        </div>
    );
}

/** The hours view with no estimate at all: what is missing, the views that work without it, and where it is set. */
function NoHours({
    open,
    unestimated,
    onView,
}: {
    open: number;
    unestimated: number;
    onView: (view: WorkloadView) => void;
}) {
    return (
        <div className="work-note" data-no-hours="">
            <p className="font-medium text-foreground">No open item has an estimate yet</p>
            <p>
                {open === 1 ? "1 open item, with no hours." : `${open} open items, none with hours.`}{" "}
                {unestimated > 0 && `${unestimated} of them have nothing open below them and wait for an estimate. `}
                These views work without hours:
            </p>
            <p className="flex flex-wrap gap-x-3">
                <button type="button" className="work-link inline px-0 py-0 underline" onClick={() => onView("items")}>
                    Items per person
                </button>
                <button
                    type="button"
                    className="work-link inline px-0 py-0 underline"
                    onClick={() => onView("unestimated")}
                >
                    Estimate the open items in place
                </button>
                <button
                    type="button"
                    className="work-link inline px-0 py-0 underline"
                    onClick={() => onView("unplanned")}
                >
                    Give them a day
                </button>
            </p>
            <p>
                An estimate and a start or due day come from the create dialog, the item's Plan rows, the grid's
                Estimate, Start and Due columns, and for agents {toolCommand("work add")} and {toolCommand("work edit")}{" "}
                with --estimate, --start and --due.
            </p>
        </div>
    );
}

function LoadCell({
    shares,
    tone,
    label,
    onOpen,
}: {
    shares: LoadShare[];
    tone: LoadTone;
    label: string;
    onOpen: (ref: string) => void;
}) {
    const hours = cellHours(shares);
    const status = TONE_MARK[tone];

    if (hours <= 0) {
        return <span className="block px-1.5 py-0.5 text-muted-foreground">·</span>;
    }

    return (
        <Popover>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    aria-label={`${label}: ${hoursLabel(hours)} from ${shares.length === 1 ? "1 item" : `${shares.length} items`}${status === undefined ? "" : `, ${status.words}`}`}
                    className={cn(
                        "w-full rounded px-1.5 py-0.5 text-right tabular-nums hover:underline",
                        TONE_CLASS[tone]
                    )}
                    data-load={tone}
                    title={status?.words}
                >
                    {status !== undefined && (
                        <span aria-hidden="true" className="mr-1 font-semibold">
                            {status.mark}
                        </span>
                    )}
                    {hoursLabel(hours)}
                </button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 p-2">
                <p className="m-0 pb-1 text-xs text-muted-foreground">{label}</p>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                    {[...shares]
                        .sort((a, b) => b.hours - a.hours)
                        .map((share) => {
                            return (
                                <li key={share.node.ref}>
                                    <ItemLink
                                        itemRef={share.node.ref}
                                        onOpen={onOpen}
                                        className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs hover:bg-[var(--work-wash)]"
                                        data-peek-ref={share.node.ref}
                                    >
                                        <LabelIcon kind="type" value={share.node.type} className="size-3" />
                                        <span className="min-w-0 flex-1 truncate" title={share.node.title}>
                                            {share.node.title}
                                        </span>
                                        <span className="flex-none tabular-nums text-muted-foreground">
                                            {hoursLabel(share.hours)}
                                        </span>
                                    </ItemLink>
                                </li>
                            );
                        })}
                </ul>
            </PopoverContent>
        </Popover>
    );
}
