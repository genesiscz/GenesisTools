/**
 * The timeline view: the rows of the outline on a time scale. A node with a start and a due day is a bar, a node with
 * only a due day is a marker, the others are listed without one, and a parent shows the span of its children as a
 * quiet range. Dragging a bar, or an end of it, writes `start` and `due` through `edit`; the bar stays where it
 * was dropped until the store answers, and goes back when the store refuses.
 */
import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { CreateAction } from "@app/work/ui/features/create";
import { WorkCallError } from "@app/work/ui/lib/api";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { useOutline, useWorkWrite } from "@app/work/ui/lib/hooks";
import { patchOutline } from "@app/work/ui/lib/outline";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { TimelineChart, type TimelineChartHandle } from "./TimelineChart";
import styles from "./timeline.module.css";
import {
    buildRows,
    type DaySpan,
    datedNodes,
    isoOf,
    localToday,
    markOf,
    type PlanDates,
    spanDates,
    spanLabel,
    TIMELINE_ZOOMS,
    type TimelineRow,
    type TimelineZoom,
    timelineRange,
} from "./timeline-model";

export type TimelineViewProps = WorkViewProps;

const ZOOM_LABEL: Record<TimelineZoom, string> = { day: "Day", week: "Week", month: "Month" };

/** A dropped bar's dates, until the store's answer is in the cache. The token tells two drops of one item apart. */
interface PendingDates {
    dates: PlanDates;
    token: number;
}

function withPending(nodes: readonly OutlineNode[], pending: ReadonlyMap<string, PendingDates>): OutlineNode[] {
    if (pending.size === 0) {
        return nodes.slice();
    }

    return nodes.map((node) => {
        const drop = pending.get(node.ref);
        return drop === undefined ? node : { ...node, ...drop.dates };
    });
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
}

/** The store's own words for a refused write. */
function refusal(error: unknown): string {
    if (error instanceof WorkCallError) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ") || error.message;
    }

    return error instanceof Error ? error.message : String(error);
}

export function TimelineView({ project, search, onSearchChange, onOpenItem }: TimelineViewProps) {
    const outline = useOutline(project, search);
    const edit = useWorkWrite("edit");
    const chart = useRef<TimelineChartHandle>(null);
    const drops = useRef(0);
    // The scale is part of the URL, so a reload and a shared link keep it.
    const zoom: TimelineZoom = search.zoom ?? "week";
    const setZoom = (next: string): void => {
        const picked = TIMELINE_ZOOMS.find((value) => value === next);

        if (picked !== undefined) {
            onSearchChange({ zoom: picked });
        }
    };
    // On a real project most items have no day, so the chart can show only the dated ones and the path to each.
    const datedOnly = search.dated === true;
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
    const [pending, setPending] = useState<ReadonlyMap<string, PendingDates>>(() => new Map());
    const [failure, setFailure] = useState<string>();
    const [today] = useState(() => localToday());

    const nodes = useMemo(() => {
        if (outline.data === undefined) {
            return [];
        }

        const all = withPending(outline.data.nodes, pending);
        return datedOnly ? datedNodes(all) : all;
    }, [outline.data, pending, datedOnly]);
    const rows = useMemo(() => buildRows(nodes, collapsed), [nodes, collapsed]);
    const marks = useMemo(() => nodes.map((node) => markOf(node)), [nodes]);
    const range = useMemo(() => timelineRange(marks, today), [marks, today]);

    if (outline.isPending) {
        return <LoadingRows />;
    }

    if (outline.isError) {
        return <ErrorNote error={outline.error} />;
    }

    const due = isoOf(today + 4);

    if (nodes.length === 0) {
        return (
            <div className="work-note">
                <p className="font-medium text-foreground">Nothing to place on the timeline</p>
                {datedOnly ? (
                    <p>
                        No item of this view has a start or a due day.{" "}
                        <button
                            type="button"
                            className="work-link"
                            onClick={() => onSearchChange({ dated: undefined })}
                        >
                            Show the items without a day
                        </button>
                    </p>
                ) : (
                    <>
                        <p>No item matches this view. Clear a filter, or add an item with a due day.</p>
                        <div className="flex flex-wrap items-center gap-2">
                            <CreateAction label="New item" prefill={{ project, parent: search.under, due }} />
                            <button
                                type="button"
                                className="work-link"
                                onClick={() =>
                                    onSearchChange({
                                        state: undefined,
                                        type: undefined,
                                        severity: undefined,
                                        tag: undefined,
                                        worker: undefined,
                                        for: undefined,
                                        q: undefined,
                                        dueFrom: undefined,
                                        dueTo: undefined,
                                    })
                                }
                            >
                                Clear the filters
                            </button>
                        </div>
                    </>
                )}
            </div>
        );
    }

    const bars = marks.filter((mark) => mark.kind === "bar").length;
    const markers = marks.filter((mark) => mark.kind === "marker").length;
    const undated = marks.length - bars - markers;

    const toggle = (key: string): void => {
        setCollapsed((previous) => {
            const next = new Set(previous);

            if (!next.delete(key)) {
                next.add(key);
            }

            return next;
        });
    };

    const commit = (row: TimelineRow, span: DaySpan): void => {
        const ref = row.node.ref;
        const dates = spanDates(range.origin, span);
        const before = { start: row.node.start ?? null, due: row.node.due ?? null };
        drops.current += 1;
        const token = drops.current;
        setFailure(undefined);
        setPending((previous) => new Map(previous).set(ref, { dates, token }));

        edit.mutateAsync({
            params: { ref, ...dates },
            call: { project },
            optimistic: (cached) => patchOutline(cached, [ref], dates),
        })
            .then(() => {
                // A drag is easy to make by mistake, so the note that confirms it also takes it back.
                toast(`${row.node.title}: ${spanLabel(range.origin, span)}`, {
                    id: `work-dates-${ref}`,
                    duration: 6000,
                    action: {
                        label: "Undo",
                        onClick: () => {
                            edit.mutateAsync({
                                params: { ref, ...before },
                                call: { project },
                                optimistic: (cached) =>
                                    patchOutline(cached, [ref], {
                                        start: before.start ?? undefined,
                                        due: before.due ?? undefined,
                                    }),
                            }).catch((error: unknown) => {
                                console.debug("timeline: the store refused the undo of new dates for", ref, error);
                                setFailure(refusal(error));
                            });
                        },
                    },
                });
            })
            .catch((error: unknown) => {
                // The cached rows are already back; the person reads the store's reason in the bar above.
                console.debug("timeline: the store refused new dates for", ref, error);
                setFailure(refusal(error));
            })
            .finally(() => {
                setPending((previous) => {
                    if (previous.get(ref)?.token !== token) {
                        return previous;
                    }

                    const next = new Map(previous);
                    next.delete(ref);
                    return next;
                });
            });
    };

    return (
        <div className={styles.frame}>
            <div className="work-bar">
                <SegmentedControl
                    label="Zoom"
                    value={zoom}
                    onValueChange={setZoom}
                    options={TIMELINE_ZOOMS.map((value) => ({ value, label: ZOOM_LABEL[value] }))}
                />
                <button type="button" className="work-link" onClick={() => chart.current?.goToToday()}>
                    Today
                </button>
                <button
                    type="button"
                    className="work-link"
                    aria-pressed={datedOnly}
                    data-e2e="work-timeline-dated"
                    onClick={() => onSearchChange({ dated: datedOnly ? undefined : true })}
                >
                    Dated only
                </button>
                <span className="work-count">
                    {plural(bars, "bar", "bars")}, {plural(markers, "marker", "markers")}, {undated} without dates
                    {outline.data.truncated ? ", the outline is cut short" : ""}
                </span>
                {pending.size > 0 && <span className="work-count">Saving</span>}
                {failure !== undefined && (
                    <span role="alert" className="work-tone-danger ml-auto text-xs">
                        {failure}
                    </span>
                )}
            </div>
            {bars + markers === 0 && (
                <p className={styles.notice}>
                    None of these items has a due day yet. A bar needs a start and a due day, a marker only a due day;
                    open an item and set them in its detail.
                </p>
            )}
            <div className={styles.chart}>
                <TimelineChart
                    handle={chart}
                    rows={rows}
                    origin={range.origin}
                    days={range.days}
                    today={today}
                    zoom={zoom}
                    selected={search.item}
                    onOpen={onOpenItem}
                    onToggle={toggle}
                    onCommit={commit}
                />
            </div>
        </div>
    );
}
