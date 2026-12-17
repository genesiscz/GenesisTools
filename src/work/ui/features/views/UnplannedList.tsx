/**
 * The lists beside the calendar (round 4). Both are one SideList: a heading with the count of what matches and of all
 * ("12 of 203"), the order, a search field for the title or the ref, the filters of the other lists, the rows and more
 * rows on demand. UnplannedList reads the open items without the planned day from the store, so a project with 1,200
 * of them puts one page on the screen; DayList (DayList.tsx) holds one day's items, the ones its cell has no room for.
 * The search, the filters and the order live in the address (V-15), so a reload and a pasted address give the same
 * list. Rows with the same title differ by their ref, and across projects by their project.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { LoadingRows } from "@app/work/ui/components/notes";
import { AddFilter } from "@app/work/ui/features/filters/AddFilter";
import { toolbarChips } from "@app/work/ui/features/filters/FilterValue";
import type { FilterFieldSpec } from "@app/work/ui/features/filters/fields";
import {
    chipRemoval,
    clearChips,
    type FilterValueFace,
    filterChips,
    isFilterChipId,
    parseQueryOperators,
    severityLabel,
    toggleIn,
    withOperators,
} from "@app/work/ui/features/filters/filters";
import {
    CALENDAR_LIST_SORTS,
    type CalendarListFilters,
    type CalendarListSort,
    calendarListFilters,
    isNarrowed,
    LIST_SORT_LABEL,
} from "@app/work/ui/lib/calendar";
import { workQuery } from "@app/work/ui/lib/hooks";
import { parseWorkSearch, patchWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";
import { stateFace, toneClass, typeFace, type VocabFace } from "@app/work/ui/lib/vocab";
import { SafeJSON } from "@genesiscz/utils/json";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_STATES, ITEM_TYPES, isOpenState, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button } from "@ui/arc/button/button";
import { FilterToolbar } from "@ui/arc/filter-toolbar/filter-toolbar";
import { SearchField } from "@ui/arc/search-field/search-field";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    CALENDAR_DRAG_TYPE,
    countWords,
    LIST_STEP,
    listableFilters,
    listCountWords,
    type PlannedDay,
    type UnplannedRow,
    unplannedCount,
    unplannedCountParams,
    unplannedParams,
    unplannedRows,
} from "./calendar-model";

const TYPE_PAUSE_MS = 250;
const PROJECTS_CHIP = "projects";

export const DAY_WORDS: Record<PlannedDay, { heading: string; empty: string }> = {
    due: { heading: "No due day", empty: "Every open item here has a due day." },
    start: { heading: "No start day", empty: "Every open item here has a start day." },
};

/** The list's search, filters and order, which the page keeps in the address. */
export interface ListControls {
    filters: CalendarListFilters;
    sort: CalendarListSort;
    onFilters: (next: CalendarListFilters) => void;
    onSort: (sort: CalendarListSort) => void;
}

/** How many rows a list shows: one step more with each "Show more", from the first step again when its query changes. */
export function useListPaging(query: string): { limit: number; more: () => void } {
    const [paging, setPaging] = useState({ query, limit: LIST_STEP });
    const limit = paging.query === query ? paging.limit : LIST_STEP;
    return { limit, more: () => setPaging({ query, limit: limit + LIST_STEP }) };
}

export interface SideListProps {
    /** The list's name: its heading, and its name for a screen reader. */
    heading: string;
    /** "203", or "12 of 203" when a search or a filter narrows it; undefined while it reads. */
    count?: string;
    controls: ListControls;
    /** One project; absent: every project, and the list offers a project filter. */
    project?: string;
    /** A control over the heading: the way back to the list this one stands in for. */
    lead?: ReactNode;
    /** A line over the rows: what a drag does with them. */
    hint?: string;
    /** Undefined while the first read runs. */
    rows: UnplannedRow[] | undefined;
    error: unknown;
    /** Reads the rows again after a failed read. */
    onRetry?: () => void;
    /** A newer read runs while the rows of the last one show. */
    busy: boolean;
    /** What the list says when it is empty and nothing narrows it. */
    empty: string;
    /** The next step from that empty list: a control beside its words. */
    emptyAction?: ReactNode;
    /** More rows than show: how many show, and how many the button adds. */
    more?: { shown: number; next: number; onMore: () => void };
    /** The rows can be dragged onto a day. */
    draggable: boolean;
    onOpen: (ref: string) => void;
    /** The list's mark for the page and for tests: `data-calendar-<mark>`. */
    mark: string;
}

export function SideList({
    heading,
    count,
    controls,
    project,
    lead,
    hint,
    rows,
    error,
    onRetry,
    busy,
    empty,
    emptyAction,
    more,
    draggable,
    onOpen,
    mark,
}: SideListProps) {
    const filters = useMemo(() => parseWorkSearch(controls.filters), [controls.filters]);
    const [text, setText] = useState(filters.q ?? "");
    const [adding, setAdding] = useState(false);
    const projects = useQuery({ ...workQuery("projects", {}), enabled: project === undefined });
    // The latest controls for the typing pause, so a new render of the page does not restart its timer.
    const latest = useRef(controls);
    useLayoutEffect(() => {
        latest.current = controls;
    });
    const change = (next: WorkSearch) => latest.current.onFilters(calendarListFilters(listableFilters(next)));
    // The words this field last put in the address; other words there (Back, a pasted address) replace the field's.
    const sent = useRef(filters.q);

    useEffect(() => {
        if (filters.q !== sent.current) {
            sent.current = filters.q;
            setText(filters.q ?? "");
        }
    }, [filters.q]);

    // The address follows the field after a short pause; typed operators (type:bug, tag:ui) become filters.
    useEffect(() => {
        const { patch, rest } = parseQueryOperators(text);
        const typedFilter = Object.keys(patch).length > 0;

        if (!typedFilter && rest === (filters.q ?? "")) {
            return;
        }

        const timer = window.setTimeout(() => {
            const q = rest.length === 0 ? undefined : rest;
            sent.current = q;
            latest.current.onFilters(
                calendarListFilters(listableFilters(patchWorkSearch(filters, { ...withOperators(filters, patch), q })))
            );

            if (typedFilter) {
                setText(rest);
            }
        }, TYPE_PAUSE_MS);
        return () => window.clearTimeout(timer);
    }, [text, filters]);

    const specs: FilterFieldSpec[] = [
        ...(project === undefined
            ? [
                  vocabField({
                      id: PROJECTS_CHIP,
                      label: "Project",
                      values: projects.data ?? [],
                      picked: filters.projects,
                      name: (value) => value,
                      patch: (next) => ({ projects: next }),
                  }),
              ]
            : []),
        vocabField({
            id: "state",
            label: "State",
            values: ITEM_STATES,
            picked: filters.state,
            name: (value) => stateFace(value).label,
            face: stateFace,
            patch: (next) => ({ state: next }),
        }),
        vocabField({
            id: "type",
            label: "Type",
            values: ITEM_TYPES,
            picked: filters.type,
            name: (value) => typeFace(value).label,
            face: typeFace,
            patch: (next) => ({ type: next }),
        }),
        vocabField({
            id: "severity",
            label: "Severity",
            values: SEVERITIES,
            picked: filters.severity,
            name: severityLabel,
            patch: (next) => ({ severity: next }),
        }),
    ];
    const chips: { id: string; label: string; value: string; faces?: FilterValueFace[] }[] = [
        ...(project === undefined && filters.projects !== undefined
            ? [
                  {
                      id: PROJECTS_CHIP,
                      label: "Project",
                      value: filters.projects.join(", "),
                      faces: filters.projects.map((name): FilterValueFace => ({ kind: "project", value: name })),
                  },
              ]
            : []),
        ...filterChips(filters),
    ];
    const narrowed = filters.q !== undefined || chips.length > 0;

    return (
        <aside
            aria-label={heading}
            className="flex w-64 flex-none flex-col gap-1.5 overflow-y-auto"
            {...{ [`data-calendar-${mark}`]: "" }}
        >
            {lead}
            <div className="flex items-center gap-2">
                <p className="m-0 min-w-0 flex-1 text-xs font-medium" aria-live="polite">
                    {heading} {count !== undefined && <span className="work-count">{count}</span>}
                </p>
                <select
                    aria-label="Order of the list"
                    title="The order of this list. Settings keeps the order it opens with."
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                    value={controls.sort}
                    onChange={(event) => {
                        const next = CALENDAR_LIST_SORTS.find((value) => value === event.currentTarget.value);

                        if (next !== undefined) {
                            controls.onSort(next);
                        }
                    }}
                >
                    {CALENDAR_LIST_SORTS.map((value) => (
                        <option key={value} value={value}>
                            {LIST_SORT_LABEL[value]}
                        </option>
                    ))}
                </select>
            </div>
            {/* The add-filter menu sits beside the field, so the chips get the list's whole width (V-15). */}
            <div className="flex min-w-0 items-center gap-1.5">
                <SearchField
                    label="Search the list"
                    placeholder="Title or ref"
                    title="Words of the title, or a part of the ref. Narrow with words like type:bug or tag:ui."
                    value={text}
                    onValueChange={setText}
                    className="min-w-0 flex-1"
                    data-calendar-search=""
                />
                <AddFilter
                    specs={specs}
                    open={adding}
                    onOpenChange={setAdding}
                    onSearchChange={(patch) => change(patchWorkSearch(filters, patch))}
                />
            </div>
            {chips.length > 0 && (
                // A chip cuts a long value with an ellipsis; the whole of every filter is one hover away.
                <div title={chips.map((chip) => `${chip.label}: ${chip.value}`).join("\n")}>
                    <FilterToolbar
                        label="Filters of the list"
                        filters={toolbarChips(chips)}
                        onRemove={(id) => {
                            if (id === PROJECTS_CHIP) {
                                change(patchWorkSearch(filters, { projects: undefined }));
                            } else if (isFilterChipId(id)) {
                                change(patchWorkSearch(filters, chipRemoval(id)));
                            }
                        }}
                        onClearAll={() => change(patchWorkSearch(filters, { ...clearChips(), projects: undefined }))}
                    />
                </div>
            )}
            {hint !== undefined && <p className="m-0 text-xs text-muted-foreground">{hint}</p>}
            {/* A failed read again keeps the rows of the last one under the failure; only a first read shows it alone (Y-01). */}
            {error !== null && rows !== undefined && (
                <ReadError error={error} onRetry={onRetry} kept className="px-0" />
            )}
            {rows === undefined ? (
                error !== null ? (
                    <ReadError error={error} onRetry={onRetry} />
                ) : (
                    <LoadingRows />
                )
            ) : rows.length === 0 ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <p className="m-0 text-xs text-muted-foreground">
                        {narrowed ? "Nothing here matches the search and the filters." : empty}
                    </p>
                    {!narrowed && emptyAction}
                </div>
            ) : (
                <div className={cn("flex flex-col gap-1", busy && "opacity-60")} aria-busy={busy}>
                    {rows.map((row) => (
                        <Row
                            key={row.ref}
                            row={row}
                            showProject={project === undefined}
                            draggable={draggable}
                            onOpen={onOpen}
                        />
                    ))}
                </div>
            )}
            {more !== undefined && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>{more.shown} shown</span>
                    <Button variant="ghost" size="sm" onClick={more.onMore}>
                        Show {more.next} more
                    </Button>
                </div>
            )}
        </aside>
    );
}

interface UnplannedListProps {
    day: PlannedDay;
    /** One project; absent: every project, and the list offers a project filter. */
    project?: string;
    controls: ListControls;
    onOpen: (ref: string) => void;
}

export function UnplannedList({ day, project, controls, onOpen }: UnplannedListProps) {
    const filters = useMemo(() => parseWorkSearch(controls.filters), [controls.filters]);
    const sort = controls.sort;
    const paging = useListPaging(SafeJSON.stringify([day, project, controls.filters, sort]));
    const limit = paging.limit;
    const params = unplannedParams({ day, project, filters, sort, limit });
    const page = useQuery({ ...workQuery("list", params), placeholderData: keepPreviousData });
    const full = page.data !== undefined && page.data.length >= limit;
    // Only a full page needs the count read; a shorter one is the whole answer.
    const counted = useQuery({ ...workQuery("count", unplannedCountParams(params)), enabled: full });
    // With a search or a filter on, the count of all the items without the day too, so "12" reads "12 of 203".
    const narrowed = isNarrowed(controls.filters);
    const everything = unplannedParams({ day, project, filters: parseWorkSearch({}), sort, limit: LIST_STEP });
    const all = useQuery({ ...workQuery("count", unplannedCountParams(everything)), enabled: narrowed });
    const rows = page.data === undefined ? undefined : unplannedRows(page.data);
    const total =
        page.data === undefined
            ? undefined
            : unplannedCount({ page: page.data.length, limit, counted: full ? counted.data?.count : undefined });
    const shown = rows?.length ?? 0;
    const left = total?.count !== undefined ? total.count - shown : LIST_STEP;

    return (
        <SideList
            heading={DAY_WORDS[day].heading}
            count={
                total === undefined || page.data === undefined
                    ? undefined
                    : listCountWords({
                          matching: countWords(total, page.data.length),
                          all: narrowed ? all.data?.count : undefined,
                      })
            }
            controls={controls}
            project={project}
            hint="Drag one onto a day to plan it."
            rows={rows}
            error={page.error}
            onRetry={() => void page.refetch()}
            busy={page.isFetching && page.isPlaceholderData}
            empty={DAY_WORDS[day].empty}
            more={
                total?.more === true
                    ? { shown, next: Math.min(LIST_STEP, Math.max(left, 1)), onMore: paging.more }
                    : undefined
            }
            draggable
            onOpen={onOpen}
            mark="unscheduled"
        />
    );
}

interface VocabField<T extends string> {
    id: string;
    label: string;
    values: readonly T[];
    picked: readonly string[] | undefined;
    name: (value: T) => string;
    face?: (value: T) => VocabFace;
    patch: (next: T[] | undefined) => Partial<WorkSearch>;
}

/** One field of the add-filter menu over a fixed list of values, as the other lists build theirs. */
function vocabField<T extends string>(field: VocabField<T>): FilterFieldSpec {
    const on = field.values.filter((value) => field.picked?.includes(value) === true);

    return {
        id: field.id,
        label: field.label,
        multi: true,
        options: field.values.map((value) => {
            const face = field.face?.(value);
            const Icon = face?.icon;
            return {
                value,
                label: field.name(value),
                icon:
                    Icon === undefined || face === undefined ? undefined : (
                        <Icon className={cn("size-3.5", toneClass(face.tone))} />
                    ),
                on: on.includes(value),
            };
        }),
        toggle: (raw) => {
            const value = field.values.find((entry) => entry === raw);
            return value === undefined ? {} : field.patch(toggleIn(on, value));
        },
    };
}

function Row({
    row,
    showProject,
    draggable,
    onOpen,
}: {
    row: UnplannedRow;
    showProject: boolean;
    draggable: boolean;
    onOpen: (ref: string) => void;
}) {
    const type = typeFace(row.type ?? "task");
    const TypeIcon = type.icon;
    const open = row.state === undefined || isOpenState(row.state);
    const words = [
        row.title,
        row.note ?? "",
        row.ref,
        row.state === undefined ? "" : stateFace(row.state).label,
        row.project ?? "",
    ];

    return (
        <ItemLink
            itemRef={row.ref}
            onOpen={onOpen}
            draggable={draggable && open}
            data-peek-ref={row.ref}
            data-calendar-card="unplanned"
            title={words.filter((word) => word !== "").join(" · ")}
            className={cn(
                "flex min-w-0 flex-none flex-col gap-px rounded border border-[var(--work-hairline)] bg-[var(--work-wash,transparent)] px-1 py-0.5 text-left text-xs",
                !open && "line-through opacity-70"
            )}
            onDragStart={(event) => {
                event.dataTransfer.setData(CALENDAR_DRAG_TYPE, row.ref);
                event.dataTransfer.effectAllowed = "move";
            }}
        >
            <span className="flex min-w-0 items-center gap-1">
                <TypeIcon className={cn("size-3 flex-none", toneClass(type.tone))} />
                {row.note !== undefined && <span className="flex-none text-muted-foreground">{row.note}</span>}
                <span className="min-w-0 truncate">{row.title}</span>
            </span>
            <span className="flex min-w-0 gap-1.5 ps-4 text-[0.6875rem] text-muted-foreground">
                <span className="flex-none tabular-nums">{row.ref}</span>
                {showProject && row.project !== undefined && <span className="min-w-0 truncate">{row.project}</span>}
            </span>
        </ItemLink>
    );
}
