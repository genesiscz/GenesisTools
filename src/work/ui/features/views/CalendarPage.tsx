/**
 * The calendar (M2-16): a month or a week of days with the items due on each, the start of a longer span, and in the
 * week every day a span covers. Overdue open items sit in a strip above, open items without a due day in a list
 * beside it; dragging a card onto a day sets its due day through `edit`, with one undo.
 */
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button } from "@ui/arc/button/button";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import {
    CALENDAR_MODES,
    type CalendarEntry,
    type CalendarMode,
    entriesByDay,
    isOpenNode,
    monthWeeks,
    overdueNodes,
    unscheduledNodes,
    weekDays,
} from "./calendar-model";
import { addDays, addMonths, localDay, monthLabel, monthOf, shortDay, WEEKDAY_LABELS, weekOf } from "./days";
import { ProjectSelect, scopeParams, useOpenItem, WithDetail } from "./parts";

/** The overdue cards the strip above the month shows; the rest are counted after them. */
const OVERDUE_SHOWN = 20;

export interface CalendarSearch {
    mode?: CalendarMode;
    /** Any day of the shown month or week; today when absent. */
    at?: string;
    project?: string;
    closed?: boolean;
    item?: string;
}

const MODE_LABEL: Record<CalendarMode, string> = { month: "Month", week: "Week" };
/** A month cell shows this many cards; the rest open with "N more". */
const CELL_CARDS = 4;
const SIDE_CARDS = 60;
const DRAG_TYPE = "application/x-work-ref";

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
    const onOpenItem = useOpenItem((item) => onSearchChange({ item }));
    const outline = useQuery({
        ...workQuery("outline", { ...scopeParams(search.project), closed: search.closed === true ? true : undefined }),
        placeholderData: keepPreviousData,
    });
    const edit = useWorkWrite("edit");
    const [failure, setFailure] = useState<string | undefined>(undefined);
    const nodes = outline.data?.nodes ?? [];
    const byRef = useMemo(() => new Map(nodes.map((node) => [node.ref, node])), [nodes]);
    const weeks = mode === "month" ? monthWeeks(monthOf(at)) : [weekDays(at)];
    const days = weeks.flat();
    const entries = useMemo(() => entriesByDay(nodes, days, mode), [nodes, days.join(), mode]);
    const overdue = overdueNodes(nodes, today);
    const unscheduled = unscheduledNodes(nodes);

    const step = (count: number) =>
        onSearchChange({ at: mode === "month" ? `${addMonths(monthOf(at), count)}-01` : addDays(at, count * 7) });

    const setDue = (ref: string, day: string) => {
        const node = byRef.get(ref);

        if (node === undefined || node.due === day) {
            return;
        }

        setFailure(undefined);
        edit.mutateAsync({
            params: { ref, due: day },
            call: { project: node.project },
            undo: `Due ${shortDay(day)}: ${node.title}`,
        }).catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)));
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
                <ProjectSelect value={search.project} onChange={(project) => onSearchChange({ project })} />
                <Checkbox
                    label="Done and dropped too"
                    checked={search.closed === true}
                    onCheckedChange={(on) => onSearchChange({ closed: on === true ? true : undefined })}
                />
                {failure !== undefined && (
                    <span role="alert" className="work-tone-danger ml-auto text-xs">
                        {failure}
                    </span>
                )}
            </div>
            <WithDetail item={search.item} onClose={() => onSearchChange({ item: undefined })} onOpenItem={onOpenItem}>
                {outline.error !== null ? (
                    <ErrorNote error={outline.error} />
                ) : outline.data === undefined ? (
                    <LoadingRows />
                ) : (
                    <div className="flex min-h-full flex-col gap-3 px-[var(--work-pad-x)] py-3">
                        {overdue.length > 0 && (
                            <section
                                aria-label="Overdue"
                                className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--work-hairline)] px-2 py-1.5"
                            >
                                <span className="work-tone-danger flex-none text-xs font-medium">
                                    {overdue.length} overdue
                                </span>
                                {overdue.slice(0, OVERDUE_SHOWN).map((node) => (
                                    <Card key={node.ref} node={node} today={today} onOpen={onOpenItem} showDay />
                                ))}
                                {overdue.length > OVERDUE_SHOWN && (
                                    <span
                                        className="work-count"
                                        title="The strip shows the oldest ones. The Overdue view of a project lists them all."
                                    >
                                        {overdue.length - OVERDUE_SHOWN} more
                                    </span>
                                )}
                            </section>
                        )}
                        <div className="flex min-h-0 flex-1 gap-3">
                            <div className="min-w-0 flex-1" role="grid" aria-label={title}>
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
                                                    entries={entries.get(day) ?? []}
                                                    onOpen={onOpenItem}
                                                    onDropRef={(ref) => setDue(ref, day)}
                                                />
                                            ))}
                                        </div>
                                    ))}
                                </div>
                            </div>
                            <aside
                                aria-label="No due day"
                                className="flex w-56 flex-none flex-col gap-1 overflow-y-auto"
                                data-calendar-unscheduled=""
                            >
                                <p className="m-0 text-xs font-medium">
                                    No due day <span className="work-count">{unscheduled.length}</span>
                                </p>
                                <p className="m-0 text-xs text-muted-foreground">Drag one onto a day to plan it.</p>
                                {unscheduled.slice(0, SIDE_CARDS).map((node) => (
                                    <Card key={node.ref} node={node} today={today} onOpen={onOpenItem} />
                                ))}
                                {unscheduled.length > SIDE_CARDS && (
                                    <p className="m-0 text-xs text-muted-foreground">
                                        and {unscheduled.length - SIDE_CARDS} more
                                    </p>
                                )}
                            </aside>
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
    entries: CalendarEntry[];
    onOpen: (ref: string) => void;
    onDropRef: (ref: string) => void;
}

function DayCell({ day, today, outside, tall, entries, onOpen, onDropRef }: DayCellProps) {
    const [all, setAll] = useState(false);
    const [over, setOver] = useState(false);
    const shown = all || tall ? entries : entries.slice(0, CELL_CARDS);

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
                if (event.dataTransfer.types.includes(DRAG_TYPE)) {
                    event.preventDefault();
                    setOver(true);
                }
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(event) => {
                setOver(false);
                const ref = event.dataTransfer.getData(DRAG_TYPE);

                if (ref !== "") {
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
                    today={today}
                    onOpen={onOpen}
                />
            ))}
            {!all && !tall && entries.length > CELL_CARDS && (
                <button type="button" className="work-link self-start text-xs" onClick={() => setAll(true)}>
                    {entries.length - CELL_CARDS} more
                </button>
            )}
        </div>
    );
}

interface CardProps {
    node: OutlineNode;
    role?: CalendarEntry["role"];
    today: string;
    onOpen: (ref: string) => void;
    /** Print the due day on the card (the overdue strip). */
    showDay?: boolean;
}

function Card({ node, role = "due", today, onOpen, showDay = false }: CardProps) {
    const type = typeFace(node.type);
    const TypeIcon = type.icon;
    const late = isOpenNode(node) && node.due !== undefined && node.due < today;
    const closed = !isOpenNode(node);
    const words = [
        node.title,
        stateFace(node.state).label,
        node.start !== undefined && node.due !== undefined ? `${node.start} to ${node.due}` : (node.due ?? ""),
        node.project,
    ].filter((word) => word !== "");

    return (
        <ItemLink
            itemRef={node.ref}
            onOpen={onOpen}
            draggable={role !== "span" && !closed}
            data-peek-ref={node.ref}
            data-calendar-card={role}
            title={words.join(" · ")}
            className={cn(
                "flex min-w-0 flex-none items-center gap-1 rounded border border-[var(--work-hairline)] px-1 py-0.5 text-left text-xs",
                role === "span" ? "border-dashed text-muted-foreground" : "bg-[var(--work-wash,transparent)]",
                late && "border-[color-mix(in_oklch,var(--destructive)_60%,transparent)]",
                closed && "line-through opacity-70"
            )}
            onDragStart={(event) => {
                event.dataTransfer.setData(DRAG_TYPE, node.ref);
                event.dataTransfer.effectAllowed = "move";
            }}
        >
            <TypeIcon className={cn("size-3 flex-none", toneClass(type.tone))} />
            {role === "start" && <span className="flex-none text-muted-foreground">starts</span>}
            <span className={cn("min-w-0 truncate", late && "work-tone-danger")}>{node.title}</span>
            {showDay && node.due !== undefined && (
                <span className="flex-none text-muted-foreground">{shortDay(node.due)}</span>
            )}
        </ItemLink>
    );
}
