/**
 * The workload (M2-17, M3-25): who has how many estimated hours in each week, from the open items' estimates spread
 * over their working days. A cell turns warm from 80% of the weekly hours and red above them; a click lists the
 * items behind the number.
 */
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { workerLabel } from "@app/work/ui/features/filters/filters";
import { workQuery } from "@app/work/ui/lib/hooks";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button } from "@ui/arc/button/button";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo } from "react";
import { addDays, localDay, shortDay, weekOf } from "./days";
import { ProjectSelect, scopeParams, useOpenItem, WithDetail } from "./parts";
import {
    cellHours,
    hoursLabel,
    LATER,
    LOAD_BY,
    type LoadBy,
    type LoadShare,
    type LoadTone,
    loadTone,
    NO_DATES,
    OVERDUE,
    WORKLOAD_WEEKS,
    weekColumns,
    workloadRows,
} from "./workload-model";

export interface WorkloadSearch {
    by?: LoadBy;
    /** A day of the first shown week; this week when absent. */
    from?: string;
    weeks?: number;
    /** The hours one person has in a week. */
    capacity?: number;
    project?: string;
    item?: string;
}

export const DEFAULT_CAPACITY = 40;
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
    const by = search.by ?? "worker";
    const count = search.weeks ?? 8;
    const capacity = search.capacity ?? DEFAULT_CAPACITY;
    const from = weekOf(search.from ?? localDay());
    const weeks = weekColumns(from, count);
    const onOpenItem = useOpenItem((item) => onSearchChange({ item }));
    const outline = useQuery({
        ...workQuery("outline", scopeParams(search.project)),
        placeholderData: keepPreviousData,
    });
    const rows = useMemo(
        () => (outline.data === undefined ? [] : workloadRows(outline.data.nodes, by, weeks)),
        [outline.data, by, from, count]
    );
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
                <SegmentedControl
                    label="Rows"
                    value={by}
                    onValueChange={(next) => {
                        const picked = LOAD_BY.find((value) => value === next);

                        if (picked !== undefined) {
                            onSearchChange({ by: picked === "worker" ? undefined : picked });
                        }
                    }}
                    options={LOAD_BY.map((value) => ({ value, label: BY_LABEL[value] }))}
                />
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
                <button type="button" className="work-link" onClick={() => onSearchChange({ from: undefined })}>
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
                        // A new value from the address (Back, a link) draws a new field.
                        key={capacity}
                        type="number"
                        min={MIN_CAPACITY}
                        max={MAX_CAPACITY}
                        className="h-7 w-16 rounded-md border border-input bg-background px-1.5 text-xs"
                        defaultValue={capacity}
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
                <ProjectSelect value={search.project} onChange={(project) => onSearchChange({ project })} />
            </div>
            <WithDetail item={search.item} onClose={() => onSearchChange({ item: undefined })} onOpenItem={onOpenItem}>
                {outline.error !== null ? (
                    <ErrorNote error={outline.error} />
                ) : outline.data === undefined ? (
                    <LoadingRows />
                ) : rows.length === 0 ? (
                    <p className="work-note">
                        No open item has an estimate yet. Give items an estimate (and a start or due day) to see who
                        holds how many hours.
                    </p>
                ) : (
                    <div className="overflow-x-auto px-[var(--work-pad-x)] py-3">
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
                                        <th
                                            scope="row"
                                            className="max-w-[14rem] truncate py-1 pr-3 text-left font-medium"
                                        >
                                            {personLabel(row.person)}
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
                            const type = typeFace(share.node.type);
                            const TypeIcon = type.icon;
                            return (
                                <li key={share.node.ref}>
                                    <ItemLink
                                        itemRef={share.node.ref}
                                        onOpen={onOpen}
                                        className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs hover:bg-[var(--work-wash)]"
                                        data-peek-ref={share.node.ref}
                                    >
                                        <TypeIcon className={cn("size-3 flex-none", toneClass(type.tone))} />
                                        <span className="min-w-0 flex-1 truncate">{share.node.title}</span>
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
