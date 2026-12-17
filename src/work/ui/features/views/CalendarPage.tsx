/**
 * The calendar (M2-16): a month or a week of days with the items due on each, the start of a longer span, and in the
 * week every day a span covers. Overdue open items sit in a strip above, open items without a due day in a list
 * beside it, and a day's "N more" puts that day's list there instead (V-08); dragging a card onto a day sets its due
 * day through `edit`, with one undo. "Show by" (round 4) puts the
 * items on their start day instead, or on the day they were created, last changed or closed; a line over the days says
 * which, and only a planned day (due, start) takes a drop.
 */
import { InlineError, ReadError, refusalWords } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import {
    CALENDAR_DAY_KINDS,
    type CalendarDayKind,
    type CalendarListFilters,
    calendarDayKind,
    calendarListFilters,
    DAY_KIND_LABEL,
    LIST_SORT_WORD,
    type ListSortWord,
    listSortOf,
    NO_LIST_FILTERS,
} from "@app/work/ui/lib/calendar";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { namedByTitle, quotedTitle } from "@app/work/ui/lib/refusal";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { type TimeOptions, timeTip, timeVerdict } from "@app/work/ui/lib/time-tone";
import { stateFace, toneClass } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui/arc/button/button";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { ChevronLeft, ChevronRight, Play } from "lucide-react";
import { useMemo, useState } from "react";
import {
    CALENDAR_DRAG_TYPE,
    CALENDAR_MODES,
    type CalendarEntry,
    type CalendarMode,
    crowdedDay,
    crowdWords,
    dayWords,
    dropRefusal,
    entriesByKind,
    isOpenNode,
    isPlannedDay,
    monthWeeks,
    type PlannedDay,
    readsClosed,
    showByMeaning,
    weekDays,
} from "./calendar-model";
import { lateNodes } from "./calendar-time";
import { DayList } from "./DayList";
import { addDays, addMonths, localDay, monthLabel, monthOf, shortDay, WEEKDAY_LABELS, weekOf } from "./days";
import { ProjectSelect, scopeParams, useOpenItem, WithDetail } from "./parts";
import { DAY_WORDS, type ListControls, UnplannedList } from "./UnplannedList";

/** The overdue cards the strip above the month shows; the rest are counted after them. */
const OVERDUE_SHOWN = 20;

/** The calendar's address: the shown days and lens, and the list beside it (its search, filters, order, open day). */
export interface CalendarSearch extends CalendarListFilters {
    mode?: CalendarMode;
    /** Any day of the shown month or week; today when absent. */
    at?: string;
    /** The day a cell shows items by; the setting's choice when absent. */
    show?: CalendarDayKind;
    project?: string;
    closed?: boolean;
    item?: string;
    /** The order of the list beside the calendar, in the grid's words ("-updated"); the setting's when absent. */
    sort?: ListSortWord;
    /** The day whose items the list beside the calendar shows, opened by its cell's "N more" (V-08). */
    day?: string;
}

const MODE_LABEL: Record<CalendarMode, string> = { month: "Month", week: "Week" };

/** What a drop does under a lens that takes one. */
const DROP_WORDS: Record<PlannedDay, string> = {
    due: "Drag a card onto a day to change its due day.",
    start: "Drag a card onto a day to change its start day.",
};

/** Where the items with no day of the lens are, so a short month never reads as all of the work. */
const REST_WORDS: Record<CalendarDayKind, string> = {
    due: 'The items with no due day wait in the list "No due day".',
    start: 'The items with no start day wait in the list "No start day".',
    created: "Every item has a day it was created, so none is left out.",
    changed: "Every item has a day it last changed, so none is left out.",
    closed: "Open items were not closed, so they are not here.",
};

/** The two kinds of day in the "Show by" menu: the ones a person plans, and the ones that are facts. */
const PLANNED_KINDS = CALENDAR_DAY_KINDS.filter((value) => isPlannedDay(value));
const KEPT_KINDS = CALENDAR_DAY_KINDS.filter((value) => !isPlannedDay(value));

/**
 * The lines a cell has room for under its date: a month cell four, a week cell fourteen. A day with more shows one line
 * less and "N more" as the last one, which opens the day's list beside the calendar; a cell never grows past its row.
 */
const CELL_LINES: Record<CalendarMode, number> = { month: 4, week: 14 };

export function CalendarPage({
    search,
    onSearchChange,
}: {
    search: CalendarSearch;
    onSearchChange: (patch: Partial<CalendarSearch>) => void;
}) {
    const today = localDay();
    const at = search.at ?? today;
    const mode = search.mode ?? "month";
    const { settings } = useWorkSettings(search.project);
    const kind = search.show ?? settings.calendar.showBy;
    const closedShown = readsClosed(kind, search.closed === true);
    const onOpenItem = useOpenItem((item) => onSearchChange({ item }));
    const outline = useQuery({
        ...workQuery("outline", { ...scopeParams(search.project), closed: closedShown ? true : undefined }),
        placeholderData: keepPreviousData,
    });
    const edit = useWorkWrite("edit");
    // A drop the store did not save: what stayed, the store's reason, and the same write again behind Retry.
    const [failure, setFailure] = useState<{ words: string; retry: () => void } | undefined>(undefined);
    const [allOverdue, setAllOverdue] = useState(false);
    const refusal = dropRefusal(kind);
    const time = settings.time;
    const meaning = showByMeaning(kind, closedShown);
    const nodes = outline.data?.nodes ?? [];
    const byRef = useMemo(() => new Map(nodes.map((node) => [node.ref, node])), [nodes]);
    const weeks = mode === "month" ? monthWeeks(monthOf(at)) : [weekDays(at)];
    const days = weeks.flat();
    const entries = useMemo(() => entriesByKind({ nodes, days, mode, kind }), [nodes, days.join(), mode, kind]);
    // Overdue is about due days, so the strip shows only while the cells do.
    const overdue = kind === "due" ? lateNodes(nodes, time) : [];
    const overdueShown = allOverdue ? overdue : overdue.slice(0, OVERDUE_SHOWN);
    // When one day holds most of the shown items (made in one go, changed by one sweep), the line says so (V-08).
    const crowd = crowdedDay(entries);
    // The list beside the calendar keeps its search, filters and order in the address (V-15).
    const listFilters = useMemo(() => calendarListFilters(search), [search]);
    const controls: ListControls = {
        filters: listFilters,
        sort: listSortOf(search.sort) ?? settings.calendar.listSort,
        onFilters: (next) => onSearchChange({ ...NO_LIST_FILTERS, ...next }),
        onSort: (sort) => onSearchChange({ sort: LIST_SORT_WORD[sort] }),
    };

    const step = (count: number) =>
        onSearchChange({ at: mode === "month" ? `${addMonths(monthOf(at), count)}-01` : addDays(at, count * 7) });

    const setDay = (ref: string, day: string) => {
        if (!isPlannedDay(kind)) {
            return;
        }

        // A row of the list beside the calendar comes from its own read, so the outline may not hold it.
        const node = byRef.get(ref);

        if (node?.[kind] === day) {
            return;
        }

        setFailure(undefined);
        edit.mutateAsync({
            params: kind === "due" ? { ref, due: day } : { ref, start: day },
            call: node === undefined ? {} : { project: node.project },
            undo: `${kind === "due" ? "Due" : "Start"} ${shortDay(day)}: ${node?.title ?? ref}`,
        }).catch((error: unknown) => {
            // What stayed as it was first, the item named by its title; the store's reason after it. Retry sends the same drop.
            const title = node?.title ?? ref;
            setFailure({
                words: `Not saved: ${quotedTitle(title)} keeps its ${kind} day. ${namedByTitle(refusalWords(error), ref, title)}`,
                retry: () => setDay(ref, day),
            });
        });
    };

    const title = mode === "month" ? monthLabel(monthOf(at)) : `Week of ${shortDay(weekOf(at))}`;

    return (
        <div className="work-page">
            <h1 className="sr-only">Calendar</h1>
            <div className="work-bar">
                <SegmentedControl
                    label="Calendar"
                    value={mode}
                    onValueChange={(next) => {
                        const picked = CALENDAR_MODES.find((value) => value === next);

                        if (picked !== undefined) {
                            onSearchChange({ mode: picked === "month" ? undefined : picked });
                        }
                    }}
                    options={CALENDAR_MODES.map((value) => ({ value, label: MODE_LABEL[value] }))}
                />
                <span className="flex items-center gap-1">
                    <Button variant="ghost" size="sm" aria-label={`Previous ${mode}`} onClick={() => step(-1)}>
                        <ChevronLeft className="size-4" />
                    </Button>
                    <span className="min-w-[9rem] text-center text-[0.8125rem] font-medium" aria-live="polite">
                        {title}
                    </span>
                    <Button variant="ghost" size="sm" aria-label={`Next ${mode}`} onClick={() => step(1)}>
                        <ChevronRight className="size-4" />
                    </Button>
                </span>
                <button type="button" className="work-link" onClick={() => onSearchChange({ at: undefined })}>
                    Today
                </button>
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    Show by
                    <select
                        className="h-7 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                        value={kind}
                        title="The day each item sits on. A drag moves an item only on a day you plan: the day it is due or the day it starts."
                        data-calendar-show-by=""
                        onChange={(event) => {
                            const show = calendarDayKind(event.currentTarget.value);

                            if (show !== undefined) {
                                onSearchChange({ show });
                            }
                        }}
                    >
                        <optgroup label="Days you plan: a drag moves the item">
                            {PLANNED_KINDS.map((value) => (
                                <option key={value} value={value}>
                                    {DAY_KIND_LABEL[value]}
                                </option>
                            ))}
                        </optgroup>
                        <optgroup label="Days that are facts: a drag cannot move them">
                            {KEPT_KINDS.map((value) => (
                                <option key={value} value={value}>
                                    {DAY_KIND_LABEL[value]}
                                </option>
                            ))}
                        </optgroup>
                    </select>
                </label>
                <ProjectSelect value={search.project} onChange={(project) => onSearchChange({ project })} />
                {kind !== "closed" && (
                    <Checkbox
                        label="Done and dropped too"
                        checked={search.closed === true}
                        onCheckedChange={(on) => onSearchChange({ closed: on === true ? true : undefined })}
                    />
                )}
                {failure !== undefined && (
                    <InlineError error={failure.words} onRetry={failure.retry} typed={false} className="m-0 ml-auto" />
                )}
            </div>
            <WithDetail item={search.item} onClose={() => onSearchChange({ item: undefined })} onOpenItem={onOpenItem}>
                {outline.data === undefined ? (
                    outline.error !== null ? (
                        <ReadError what="The calendar" error={outline.error} onRetry={() => void outline.refetch()} />
                    ) : (
                        <LoadingRows />
                    )
                ) : (
                    <div className="@container flex min-h-full flex-col gap-3 px-[var(--work-pad-x)] py-3">
                        {outline.error !== null && (
                            <ReadError
                                what="The calendar"
                                error={outline.error}
                                onRetry={() => void outline.refetch()}
                                kept
                                className="px-0"
                            />
                        )}
                        {/* The lens in words: which day places the cards, what a drop does, and where the rest are. */}
                        <p className="m-0 text-xs text-muted-foreground" data-calendar-meaning="">
                            <span className="font-medium text-foreground">{meaning}.</span>{" "}
                            {isPlannedDay(kind) ? DROP_WORDS[kind] : refusal} {REST_WORDS[kind]}
                        </p>
                        {crowd !== undefined && (
                            <p className="m-0 text-xs text-foreground" data-calendar-crowd={crowd.day}>
                                {crowdWords(kind, crowd, mode)}{" "}
                                <Link to="/calendar" search={{ ...search, day: crowd.day }} className="work-link">
                                    List {dayWords(crowd.day)}
                                </Link>
                            </p>
                        )}
                        {overdue.length > 0 && (
                            <section
                                aria-label="Overdue"
                                className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--work-hairline)] px-2 py-1.5"
                            >
                                <span className="work-tone-danger flex-none text-xs font-medium">
                                    {overdue.length} overdue
                                </span>
                                {overdueShown.map((node) => (
                                    <Card
                                        key={node.ref}
                                        node={node}
                                        time={time}
                                        draggable={isPlannedDay(kind)}
                                        onOpen={onOpenItem}
                                        showDay
                                    />
                                ))}
                                {overdue.length > OVERDUE_SHOWN && (
                                    <button
                                        type="button"
                                        className="work-link text-xs"
                                        aria-expanded={allOverdue}
                                        onClick={() => setAllOverdue((open) => !open)}
                                    >
                                        {allOverdue ? "Show fewer" : `Show ${overdue.length - OVERDUE_SHOWN} more`}
                                    </button>
                                )}
                            </section>
                        )}
                        {/* The list beside the month needs 16rem; it moves under the month when the days would get less
                            than about 6rem each (W-12), at 720 px and beside an open detail alike. */}
                        <div className="flex min-h-0 flex-1 flex-col gap-3 @min-[58rem]:flex-row [&>aside]:w-full @min-[58rem]:[&>aside]:w-64">
                            <div
                                className="min-w-0 @min-[58rem]:flex-1"
                                role="grid"
                                aria-label={`${title}: ${meaning}`}
                            >
                                <div role="row" className="grid grid-cols-7 gap-px pb-1">
                                    {WEEKDAY_LABELS.map((label) => (
                                        <span role="columnheader" key={label} className="text-xs text-muted-foreground">
                                            {label}
                                        </span>
                                    ))}
                                </div>
                                <div className="grid gap-px overflow-hidden rounded-md border border-[var(--work-hairline)] bg-[var(--work-hairline)]">
                                    {weeks.map((week) => (
                                        <div role="row" key={week[0]} className="grid grid-cols-7 gap-px">
                                            {week.map((day) => (
                                                <DayCell
                                                    key={day}
                                                    day={day}
                                                    today={today}
                                                    outside={mode === "month" && monthOf(day) !== monthOf(at)}
                                                    tall={mode === "week"}
                                                    lines={CELL_LINES[mode]}
                                                    dayLink={{ ...search, day }}
                                                    entries={entries.get(day) ?? []}
                                                    time={time}
                                                    plannable={isPlannedDay(kind)}
                                                    onOpen={onOpenItem}
                                                    onDropRef={(ref) => setDay(ref, day)}
                                                />
                                            ))}
                                        </div>
                                    ))}
                                </div>
                            </div>
                            {search.day !== undefined ? (
                                <DayList
                                    day={search.day}
                                    kind={kind}
                                    mode={mode}
                                    nodes={nodes}
                                    project={search.project}
                                    controls={controls}
                                    plannable={isPlannedDay(kind)}
                                    back={
                                        isPlannedDay(kind) ? `Back to "${DAY_WORDS[kind].heading}"` : "Close this list"
                                    }
                                    onClose={() => onSearchChange({ day: undefined })}
                                    onOpen={onOpenItem}
                                />
                            ) : isPlannedDay(kind) ? (
                                <UnplannedList
                                    day={kind}
                                    project={search.project}
                                    controls={controls}
                                    onOpen={onOpenItem}
                                />
                            ) : null}
                        </div>
                    </div>
                )}
            </WithDetail>
        </div>
    );
}

interface DayCellProps {
    day: string;
    today: string;
    outside: boolean;
    tall: boolean;
    /** The lines the cell has room for under its date. */
    lines: number;
    /** The address of this day's list, which "N more" opens. */
    dayLink: CalendarSearch;
    /** The day takes a drop: the calendar shows items by a day a person plans. */
    plannable: boolean;
    entries: CalendarEntry[];
    time: TimeOptions;
    onOpen: (ref: string) => void;
    onDropRef: (ref: string) => void;
}

function DayCell({
    day,
    today,
    outside,
    tall,
    lines,
    dayLink,
    plannable,
    entries,
    time,
    onOpen,
    onDropRef,
}: DayCellProps) {
    const [over, setOver] = useState(false);
    // Past its room the cell shows one card less and "N more": it never grows, so nothing moves under the pointer.
    const shown = entries.length > lines ? entries.slice(0, lines - 1) : entries;
    const hidden = entries.length - shown.length;

    return (
        <div
            role="gridcell"
            aria-label={`${shortDay(day)}, ${entries.length === 1 ? "1 item" : `${entries.length} items`}`}
            data-day={day}
            className={cn(
                "flex min-w-0 flex-col gap-0.5 bg-background p-1",
                tall ? "min-h-[24rem]" : "min-h-[6.5rem]",
                outside && "opacity-60",
                over && "outline outline-2 -outline-offset-2 outline-[var(--primary)]"
            )}
            onDragOver={(event) => {
                // Without preventDefault the browser refuses the drop; the bar says why.
                if (plannable && event.dataTransfer.types.includes(CALENDAR_DRAG_TYPE)) {
                    event.preventDefault();
                    setOver(true);
                }
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(event) => {
                setOver(false);
                const ref = event.dataTransfer.getData(CALENDAR_DRAG_TYPE);

                if (plannable && ref !== "") {
                    event.preventDefault();
                    onDropRef(ref);
                }
            }}
        >
            <span
                className={cn(
                    "self-start rounded px-1 text-xs tabular-nums",
                    day === today ? "bg-[var(--primary)] text-[var(--primary-foreground)]" : "text-muted-foreground"
                )}
            >
                {Number(day.slice(8))}
            </span>
            {shown.map((entry) => (
                <Card
                    key={`${entry.role}:${entry.node.ref}`}
                    node={entry.node}
                    role={entry.role}
                    time={time}
                    draggable={plannable}
                    onOpen={onOpen}
                />
            ))}
            {hidden > 0 && (
                <Link
                    to="/calendar"
                    search={dayLink}
                    className="work-link self-start text-xs"
                    title={`All ${entries.length} items of ${dayWords(day)}, in the list beside the calendar`}
                    data-calendar-more={day}
                >
                    {hidden} more
                </Link>
            )}
        </div>
    );
}

interface CardProps {
    node: OutlineNode;
    role?: CalendarEntry["role"];
    time: TimeOptions;
    /** The lens takes a drop, so the card can be dragged; a fixed day (created, changed, closed) cannot move. */
    draggable: boolean;
    onOpen: (ref: string) => void;
    /** Print the due day on the card (the overdue strip). */
    showDay?: boolean;
}

function Card({ node, role = "due", time, draggable, onOpen, showDay = false }: CardProps) {
    const closed = !isOpenNode(node);
    const due =
        node.due === undefined
            ? undefined
            : timeVerdict({ kind: "due", at: node.due, state: node.state, options: time });
    const start =
        node.start === undefined
            ? undefined
            : timeVerdict({ kind: "start", at: node.start, state: node.state, options: time });
    // The card speaks for the day it stands on: a start card for its start, every other one for its due day.
    const verdict = role === "span" ? undefined : role === "start" ? start : due;
    const danger = verdict?.tone === "danger";
    const words = [
        node.title,
        stateFace(node.state).label,
        node.start === undefined || start === undefined
            ? ""
            : timeTip({ kind: "start", at: node.start, verdict: start }),
        node.due === undefined || due === undefined ? "" : timeTip({ kind: "due", at: node.due, verdict: due }),
        node.project,
    ].filter((word) => word !== "");

    return (
        <ItemLink
            itemRef={node.ref}
            onOpen={onOpen}
            draggable={draggable && role !== "span" && !closed}
            data-peek-ref={node.ref}
            data-calendar-card={role}
            data-time-status={verdict?.status}
            title={words.join(" · ")}
            className={cn(
                "flex min-w-0 flex-none items-center gap-1 rounded border border-[var(--work-hairline)] px-1 py-0.5 text-left text-xs",
                role === "span" ? "border-dashed text-muted-foreground" : "bg-[var(--work-wash,transparent)]",
                danger && "border-[color-mix(in_oklch,var(--work-tone-danger)_60%,transparent)]",
                closed && "line-through opacity-70"
            )}
            onDragStart={(event) => {
                event.dataTransfer.setData(CALENDAR_DRAG_TYPE, node.ref);
                event.dataTransfer.effectAllowed = "move";
            }}
        >
            <LabelIcon kind="type" value={node.type} className="size-3" />
            {role === "start" && (
                // The day an item starts is a glyph, its word in the tooltip and the accessible name, so the title keeps
                // the card's room (X-15); "starts R…" left one letter of it.
                <span
                    role="img"
                    aria-label="Starts"
                    title="Starts on this day"
                    className="flex flex-none text-muted-foreground"
                    data-calendar-starts=""
                >
                    <Play aria-hidden="true" className="size-3" />
                </span>
            )}
            <span className={cn("min-w-0 truncate", verdict?.tone !== undefined && !closed && toneClass(verdict.tone))}>
                {node.title}
            </span>
            {verdict?.words !== undefined && <span className="sr-only"> ({verdict.words})</span>}
            {showDay && <TimeCell at={node.due} kind="due" state={node.state} options={time} className="flex-none" />}
        </ItemLink>
    );
}
