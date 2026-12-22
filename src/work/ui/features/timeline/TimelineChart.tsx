/**
 * The chart of the timeline: a pinned time scale over the rows of the outline, the tree on the left, and on each row a
 * bar, a marker or a lane to draw one. Arc's gantt classes draw it. Rows are placed by index in CSS, so the row height
 * follows the density setting; only the horizontal scale is a number here, because a drag turns pixels into days. Only
 * the rows in the frame are drawn (and a few on each side), because a project outline has over a thousand rows.
 */

import gantt from "@app/work/ui/arc-pro/blocks/gantt-timeline/gantt-timeline.module.css";
import { ItemLink, openInNewTab } from "@app/work/ui/components/ItemLink";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { type TimeOptions, timeText } from "@app/work/ui/lib/time-tone";
import { stateFace, type Tone } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ChevronRight, TriangleAlert } from "lucide-react";
import {
    type CSSProperties,
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type RefObject,
    useEffect,
    useId,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import type { SprintBand } from "./Sprints";
import styles from "./timeline.module.css";
import {
    type DaySpan,
    type DependencyLink,
    type DragMode,
    dayLabel,
    dayOf,
    dragSpan,
    drawnSpan,
    edgeId,
    isoOf,
    markSpan,
    type RowWindow,
    rowWindow,
    type ScaleWindow,
    scaleMarks,
    scaleWindow,
    snapSpan,
    spanLabel,
    type TimelineRow,
    type TimelineZoom,
    ZOOM_SCALE,
} from "./timeline-model";

/** The width of the title column at first, and the range a person can drag it in, in pixels. */
export const DEFAULT_LEFT = 280;
export const MIN_LEFT = 160;
export const MAX_LEFT = 640;
/** Three tiers: the months, the Today pill, the ticks; so the pill covers no tick (W1-50). */
const HEADER = 60;
/** How close to an edge of the view a drag starts to scroll it along. */
const EDGE = 36;

/** A bar takes the tone of its state; an open item is a quiet grey. */
const TONE_VAR: Record<Tone, string> = {
    neutral: "var(--muted-foreground)",
    muted: "var(--muted-foreground)",
    info: "var(--work-tone-info)",
    progress: "var(--work-tone-progress)",
    success: "var(--work-tone-success)",
    warn: "var(--work-tone-warn)",
    danger: "var(--work-tone-danger)",
};

const dayX = (offset: number): string => `calc(${offset} * var(--gt-scale) * 1px)`;
const rowTop = (index: number): string => `calc(${index} * var(--gt-row))`;
const barTop = (index: number): string => `calc(${index} * var(--gt-row) + (var(--gt-row) - var(--gt-bar)) / 2)`;
const percent = (share: number): string => `${Math.round(share * 100)}%`;

export function clampLeft(width: number): number {
    return Math.round(Math.min(MAX_LEFT, Math.max(MIN_LEFT, width)));
}

function prefersReducedMotion(): boolean {
    return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The days the scale covers before the view is measured. */
const UNMEASURED_DAYS = 200;

/** Edge fades show where the plan goes on past the view; Arc's scroller reads these attributes. */
function markFades(box: HTMLElement): void {
    box.toggleAttribute("data-fl", box.scrollLeft > 1);
    box.toggleAttribute("data-fr", box.scrollLeft < box.scrollWidth - box.clientWidth - 1);
    box.toggleAttribute("data-ft", box.scrollTop > 1);
    box.toggleAttribute("data-fb", box.scrollTop < box.scrollHeight - box.clientHeight - 1);
}

/** The day at the middle of the view. */
function middleOf(box: HTMLElement, scale: number, origin: number, left: number): number {
    return (box.scrollLeft + (box.clientWidth - left) / 2) / scale + origin;
}

/** The scroll offset that puts today 30% into the view. */
function todayScroll(box: HTMLElement, scale: number, todayOffset: number, left: number): number {
    return (todayOffset + 0.5) * scale - (box.clientWidth - left) * 0.3;
}

/** What a row says about its dates beyond the dates: overdue, a schedule problem, dates from its children. */
function dateNotes(row: TimelineRow): string[] {
    return [
        ...(row.late ? ["overdue"] : []),
        ...(row.conflict !== undefined ? [row.conflict] : []),
        ...(row.mark.kind === "bar" && row.mark.derived === true ? ["dates from the items below"] : []),
    ];
}

export interface TimelineChartHandle {
    goToToday: () => void;
}

export interface TimelineChartProps {
    handle: RefObject<TimelineChartHandle | null>;
    rows: TimelineRow[];
    /** The day at the left edge. */
    origin: number;
    days: number;
    today: number;
    zoom: TimelineZoom;
    /** The ref of the open item. */
    selected?: string;
    /** The width of the title column, in pixels. */
    left: number;
    onLeftChange: (width: number) => void;
    /** Blocks links to draw as arrows; empty draws none. */
    links: readonly DependencyLink[];
    /** The edge ids of the critical path. */
    critical: ReadonlySet<string>;
    onOpen: (ref: string) => void;
    onToggle: (key: string) => void;
    onCommit: (row: TimelineRow, span: DaySpan) => void;
    /** The sprint that holds today, shaded behind the bars (w_jdvvcrif). */
    sprint?: SprintBand;
    /** How a time reads and takes its tone: the date at the end of each row is the shared time cell. */
    time: TimeOptions;
}

export function TimelineChart({
    handle,
    rows,
    origin,
    days,
    today,
    zoom,
    selected,
    left: savedLeft,
    onLeftChange,
    links,
    critical,
    onOpen,
    onToggle,
    onCommit,
    sprint,
    time,
}: TimelineChartProps) {
    const keysId = useId();
    const arrowId = `gt-arrow-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
    const scrollerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLDivElement>(null);
    const chartRef = useRef<HTMLDivElement>(null);
    // While the column edge is dragged, its width lives here; the drop saves it.
    const [draftLeft, setDraftLeft] = useState<number>();
    const [frameWidth, setFrameWidth] = useState(0);
    // On a narrow frame the title column takes at most 45% of it, so the chart keeps room (W1-49 at 900 px).
    const left = Math.min(
        draftLeft ?? savedLeft,
        frameWidth > 0 ? Math.max(MIN_LEFT, Math.floor(frameWidth * 0.45)) : MAX_LEFT
    );
    const scale = ZOOM_SCALE[zoom];
    const todayOffset = today - origin;
    // The plan is drawn at least as wide as the view, so a short plan zoomed out still has a scale to its right edge.
    const shownDays = Math.max(days, Math.ceil((frameWidth - left) / scale));
    // The scale is made for the days around the view only; before the first scroll, around today.
    const [view, setView] = useState<ScaleWindow>(() => scaleWindow(todayOffset, UNMEASURED_DAYS));
    const marks = useMemo(
        () => scaleMarks(origin, shownDays, zoom, { from: view.from, to: view.to }),
        [origin, shownDays, zoom, view.from, view.to]
    );
    const [focusKey, setFocusKey] = useState<string>();
    // The dates of a bar while it is dragged, or of a bar being drawn, read out in the corner (W2-45).
    const [live, setLive] = useState<string>();
    // The day in the middle of the view, kept on every scroll, so a new zoom or a wider range keeps it in place.
    const middle = useRef<number | null>(null);
    const touched = useRef(false);
    const latest = useRef({ scale, origin, todayOffset, left });
    const bodyRef = useRef<HTMLDivElement>(null);
    const count = useRef(rows.length);
    const pendingFocus = useRef<string | undefined>(undefined);
    const [win, setWin] = useState<RowWindow>(() => rowWindow(0, 0, 0, rows.length));
    const [rowPx, setRowPx] = useState(0);

    // The row height follows the density in CSS, so it is read from the drawn body.
    const rowHeight = (): number => (bodyRef.current?.offsetHeight ?? 0) / Math.max(count.current, 1);

    const placeRows = (box: HTMLElement): void => {
        const height = rowHeight();
        const next = rowWindow(box.scrollTop, box.clientHeight - HEADER, height, count.current);
        setWin((was) => (was.first === next.first && was.last === next.last ? was : next));
        setRowPx((was) => (Math.abs(was - height) < 0.01 ? was : height));
    };

    const placeScale = (box: HTMLElement, perDay: number): void => {
        const next = scaleWindow(box.scrollLeft / perDay, box.clientWidth / perDay);
        setView((was) => (was.from === next.from && was.to === next.to ? was : next));
    };

    // A bar label keeps to the left edge of the view when its bar starts before it (W1-49).
    const markView = (box: HTMLElement): void => {
        canvasRef.current?.style.setProperty("--gt-view", `${box.scrollLeft}px`);
    };

    const barOf = (key: string): HTMLElement | null =>
        scrollerRef.current?.querySelector<HTMLElement>(`[data-bar="${CSS.escape(key)}"]`) ?? null;

    // A plan narrower than the view cannot scroll, and its clamped offset says nothing about where the person
    // looked; the day they looked at stays for the next zoom.
    const remember = (box: HTMLElement, atScale: number, atOrigin: number): void => {
        if (box.scrollWidth > box.clientWidth + 1) {
            middle.current = middleOf(box, atScale, atOrigin, latest.current.left);
        }
    };

    useLayoutEffect(() => {
        latest.current = { scale, origin, todayOffset, left };
        count.current = rows.length;
    });

    // A fold or a filter changes which rows the frame holds.
    useLayoutEffect(() => {
        const box = scrollerRef.current;

        if (box !== null) {
            placeRows(box);
        }
    }, [rows.length]);

    // A bar that the arrow keys reach outside the drawn rows gets the focus once its row is drawn.
    useLayoutEffect(() => {
        const key = pendingFocus.current;

        if (key === undefined) {
            return;
        }

        const bar = barOf(key);

        if (bar !== null) {
            pendingFocus.current = undefined;
            bar.focus();
        }
    });

    // The first placing puts today 30% into the view; a later zoom or range keeps the middle day where it was.
    useLayoutEffect(() => {
        const box = scrollerRef.current;

        if (box === null) {
            return;
        }

        box.scrollLeft =
            middle.current === null
                ? todayScroll(box, scale, todayOffset, left)
                : (middle.current - origin) * scale - (box.clientWidth - left) / 2;
        remember(box, scale, origin);
        placeScale(box, scale);
        markFades(box);
        markView(box);
    }, [scale, origin, todayOffset]);

    // The frame can settle on its real size after the first paint, so today is placed again on a resize until the
    // person scrolls.
    useEffect(() => {
        const box = scrollerRef.current;

        if (box === null) {
            return;
        }

        const observer = new ResizeObserver(() => {
            const now = latest.current;
            setFrameWidth(box.clientWidth);

            if (!touched.current) {
                box.scrollLeft = todayScroll(box, now.scale, now.todayOffset, now.left);
                remember(box, now.scale, now.origin);
            }

            placeScale(box, now.scale);

            markFades(box);
            markView(box);
            placeRows(box);
        });
        observer.observe(box);

        // A new density changes the height of the body, not of the frame.
        if (bodyRef.current !== null) {
            observer.observe(bodyRef.current);
        }

        return () => observer.disconnect();
    }, []);

    // An item opened elsewhere (the J and K keys, the command menu) comes into the frame when its row is off it.
    useEffect(() => {
        const box = scrollerRef.current;
        const index = rows.findIndex((row) => row.node.ref === selected);
        const height = rowHeight();

        if (box === null || index < 0 || height <= 0) {
            return;
        }

        const top = index * height;
        const frame = box.clientHeight - HEADER;

        if (top < box.scrollTop || top + height > box.scrollTop + frame) {
            box.scrollTop = Math.max(0, top - frame / 2);
            placeRows(box);
        }
    }, [selected]);

    useImperativeHandle(handle, () => ({
        goToToday() {
            const box = scrollerRef.current;

            if (box !== null) {
                touched.current = true;
                box.scrollTo({
                    left: todayScroll(box, scale, todayOffset, left),
                    behavior: prefersReducedMotion() ? "auto" : "smooth",
                });
            }
        },
    }));

    const step = (from: HTMLElement, direction: 1 | -1): void => {
        const at = rows.findIndex((row) => row.node.key === from.dataset.bar);
        let index = at + direction;

        while (index >= 0 && index < rows.length && rows[index]?.mark.kind === "none") {
            index += direction;
        }

        const target = rows[index];
        const box = scrollerRef.current;

        if (at < 0 || target === undefined || box === null) {
            return;
        }

        const drawn = barOf(target.node.key);

        if (drawn !== null) {
            drawn.focus();
            return;
        }

        // The next bar is outside the drawn rows: its row comes into the frame, and the focus follows the draw.
        pendingFocus.current = target.node.key;
        box.scrollTop = Math.max(0, index * rowHeight() - (box.clientHeight - HEADER) / 2);
        placeRows(box);
    };

    const focusIndex = focusKey === undefined ? -1 : rows.findIndex((row) => row.node.key === focusKey);
    const focusRow = focusIndex < win.first || focusIndex > win.last ? rows[focusIndex] : undefined;
    const shown = rows.slice(win.first, win.last + 1).map((row, offset) => ({ row, index: win.first + offset }));

    // The bar with the focus stays drawn when it scrolls out, so the focus is not lost.
    if (focusRow !== undefined) {
        shown.push({ row: focusRow, index: focusIndex });
    }

    const drawnBars = shown.filter(({ row }) => row.mark.kind !== "none").map(({ row }) => row.node.key);

    const firstBar = rows.find((row) => row.mark.kind !== "none")?.node.key;
    const selectedKey = rows.find((row) => row.node.ref === selected && row.mark.kind !== "none")?.node.key;
    const shownKeys = new Set(rows.map((row) => row.node.key));
    const wantedTab = focusKey !== undefined && shownKeys.has(focusKey) ? focusKey : (selectedKey ?? firstBar);
    // Tab enters the chart at a bar that is drawn.
    const tabKey = wantedTab !== undefined && drawnBars.includes(wantedTab) ? wantedTab : drawnBars[0];
    const selectedIndex = rows.findIndex((row) => row.node.ref === selected);
    const canvasStyle = {
        "--gt-left": `${left}px`,
        "--gt-days": shownDays,
        "--gt-scale": scale,
        "--gt-header": `${HEADER}px`,
    } as CSSProperties;
    const todayShown = todayOffset >= 0 && todayOffset < shownDays;
    // The sprint band, cut to the drawn days.
    const sprintFrom = sprint === undefined ? 0 : Math.max(sprint.start - origin, 0);
    const sprintTo = sprint === undefined ? -1 : Math.min(sprint.end - origin, shownDays - 1);
    const sprintStyle = { "--d": sprintFrom, "--len": sprintTo - sprintFrom + 1 } as CSSProperties;
    const edges = useMemo(
        () => dependencyEdges(rows, links, critical, origin, scale, rowPx),
        [rows, links, critical, origin, scale, rowPx]
    );

    const resize = {
        width: left,
        onDraft: setDraftLeft,
        onDone: (width: number) => {
            setDraftLeft(undefined);
            onLeftChange(width);
        },
    };

    return (
        <div
            ref={scrollerRef}
            className={gantt.scroller}
            style={{ "--m-left": `${left}px`, "--m-head": `${HEADER}px` } as CSSProperties}
            onScroll={(event) => {
                remember(event.currentTarget, scale, origin);
                placeScale(event.currentTarget, scale);
                markFades(event.currentTarget);
                markView(event.currentTarget);
                placeRows(event.currentTarget);
            }}
            onWheel={() => {
                touched.current = true;
            }}
            onPointerDown={() => {
                touched.current = true;
            }}
        >
            <div ref={canvasRef} className={gantt.canvas} style={canvasStyle}>
                <div className={gantt.headRow}>
                    <div className={gantt.corner}>
                        <span aria-live="polite" className={cn(live !== undefined && styles.live)}>
                            {live ?? `${rows.length} ${rows.length === 1 ? "item" : "items"}`}
                        </span>
                        <ColumnEdge {...resize} focusable />
                    </div>
                    <div className={gantt.scale} aria-hidden="true">
                        <div className={gantt.tiers} data-zoom={zoom}>
                            {marks.coarse.map((entry) => (
                                <span
                                    key={`c${entry.day}`}
                                    className={cn(gantt.coarse, styles.coarse)}
                                    style={{ "--d": entry.day } as CSSProperties}
                                >
                                    {entry.text}
                                </span>
                            ))}
                            {marks.fine.map((entry) => (
                                <span
                                    key={`f${entry.day}`}
                                    className={cn(gantt.fine, styles.fine)}
                                    data-soft={entry.soft || undefined}
                                    style={{ "--d": entry.day } as CSSProperties}
                                >
                                    {entry.text}
                                </span>
                            ))}
                        </div>
                        {todayShown && (
                            <span
                                className={cn(gantt.todayTag, styles.todayTag)}
                                style={{ "--d": todayOffset } as CSSProperties}
                            >
                                Today
                            </span>
                        )}
                        {sprint !== undefined && sprintTo >= sprintFrom && (
                            <span
                                className={styles.sprintStrip}
                                style={sprintStyle}
                                title={`${sprint.name}: ${dayLabel(sprint.start)} to ${dayLabel(sprint.end)}`}
                                data-sprint-strip={sprint.name}
                            />
                        )}
                    </div>
                </div>

                <div
                    ref={bodyRef}
                    className={gantt.body}
                    style={{ height: `calc(${Math.max(rows.length, 1)} * var(--gt-row))` }}
                >
                    <div className={gantt.names}>
                        {selectedIndex >= 0 && (
                            <span
                                className={gantt.nameBand}
                                style={{ top: rowTop(selectedIndex) }}
                                aria-hidden="true"
                            />
                        )}
                        {shown.map(({ row, index }) => (
                            <NameRow
                                key={row.node.key}
                                row={row}
                                index={index}
                                selected={row.node.ref === selected}
                                time={time}
                                onOpen={onOpen}
                                onToggle={onToggle}
                            />
                        ))}
                        <ColumnEdge {...resize} />
                    </div>

                    <div ref={chartRef} className={gantt.chart}>
                        <div className={gantt.grid} aria-hidden="true">
                            {marks.weekends.map((day) => (
                                <span
                                    key={`w${day}`}
                                    className={gantt.weekend}
                                    style={{ "--d": day } as CSSProperties}
                                />
                            ))}
                            {marks.lines.map((line) => (
                                <span
                                    key={`l${line.day}`}
                                    className={gantt.line}
                                    data-strong={line.strong || undefined}
                                    style={{ "--d": line.day } as CSSProperties}
                                />
                            ))}
                        </div>
                        {selectedIndex >= 0 && (
                            <span className={gantt.band} style={{ top: rowTop(selectedIndex) }} aria-hidden="true" />
                        )}
                        {shown.map(({ row, index }) =>
                            row.mark.kind !== "none" || row.node.type === "project" ? null : (
                                <DrawLane
                                    key={`d${row.node.key}`}
                                    row={row}
                                    index={index}
                                    origin={origin}
                                    days={shownDays}
                                    scale={scale}
                                    chart={() => chartRef.current}
                                    onLive={setLive}
                                    onCommit={onCommit}
                                />
                            )
                        )}
                        {shown.map(({ row, index }) =>
                            row.span === undefined ? null : (
                                <span
                                    key={`s${row.node.key}`}
                                    className={cn(gantt.summary, styles.summary)}
                                    title={`The dated items below: ${dayLabel(row.span.start)} to ${dayLabel(row.span.end)}, ${percent(row.done)} done`}
                                    style={{
                                        left: dayX(row.span.start - origin),
                                        width: dayX(row.span.end - row.span.start + 1),
                                        top: `calc(${index} * var(--gt-row) + (var(--gt-row) - 5px) / 2)`,
                                    }}
                                >
                                    <span className={gantt.summaryFill} style={{ width: percent(row.done) }} />
                                </span>
                            )
                        )}
                        {edges.length > 0 && (
                            <svg
                                className={styles.links}
                                width={shownDays * scale}
                                height={rows.length * rowPx}
                                aria-hidden="true"
                            >
                                <defs>
                                    {(["plain", "late", "critical"] as const).map((kind) => (
                                        <marker
                                            key={kind}
                                            id={`${arrowId}-${kind}`}
                                            viewBox="0 0 6 6"
                                            refX="5"
                                            refY="3"
                                            markerWidth="6"
                                            markerHeight="6"
                                            orient="auto"
                                        >
                                            <path d="M0,0 L6,3 L0,6 z" className={styles.arrowHead} data-kind={kind} />
                                        </marker>
                                    ))}
                                </defs>
                                {edges.map((edge) => (
                                    <path
                                        key={edge.id}
                                        d={edge.path}
                                        className={styles.link}
                                        data-kind={edge.kind}
                                        markerEnd={`url(#${arrowId}-${edge.kind})`}
                                    />
                                ))}
                            </svg>
                        )}
                        {sprint !== undefined && sprintTo >= sprintFrom && (
                            <span
                                className={styles.sprintBand}
                                style={sprintStyle}
                                aria-hidden="true"
                                data-sprint-band={sprint.name}
                            />
                        )}
                        {todayShown && (
                            <span
                                className={gantt.today}
                                style={{ "--d": todayOffset } as CSSProperties}
                                aria-hidden="true"
                            />
                        )}
                        {shown.map(({ row, index }) => {
                            const span = markSpan(row.mark, origin);

                            return span === undefined ? null : (
                                <Bar
                                    key={`b${row.node.key}`}
                                    row={row}
                                    span={span}
                                    index={index}
                                    origin={origin}
                                    days={shownDays}
                                    scale={scale}
                                    selected={row.node.ref === selected}
                                    tabbable={row.node.key === tabKey}
                                    describedBy={keysId}
                                    scroller={() => scrollerRef.current}
                                    left={left}
                                    onOpen={onOpen}
                                    onCommit={onCommit}
                                    onLive={setLive}
                                    onFocusBar={setFocusKey}
                                    onStep={step}
                                />
                            );
                        })}
                    </div>
                </div>
                {/* Room under the last row, so it scrolls clear of the Undo note in the corner (W2-44). */}
                <div className={styles.room} aria-hidden="true" />
            </div>
            <p id={keysId} className={styles.srOnly}>
                Alt and the left or right arrow moves the item by a day. Add Shift to change its due day. The up and
                down arrows move between bars. Enter opens the item.
            </p>
        </div>
    );
}

interface EdgePath {
    id: string;
    path: string;
    kind: "plain" | "late" | "critical";
}

/**
 * The arrows of the blocks links (M3-26), in pixels of the chart: from the end of the blocker to the start of the item
 * it blocks. An arrow that runs backwards (the blocked item starts before its blocker ends) is late.
 */
function dependencyEdges(
    rows: readonly TimelineRow[],
    links: readonly DependencyLink[],
    critical: ReadonlySet<string>,
    origin: number,
    scale: number,
    rowPx: number
): EdgePath[] {
    if (links.length === 0 || rowPx <= 0) {
        return [];
    }

    const indexOf = new Map<string, number>();

    rows.forEach((row, index) => {
        if (row.mark.kind !== "none" && !indexOf.has(row.node.ref)) {
            indexOf.set(row.node.ref, index);
        }
    });

    return links.flatMap((link) => {
        const from = indexOf.get(link.from);
        const to = indexOf.get(link.to);
        const a = from === undefined ? undefined : markSpan(rows[from].mark, origin);
        const b = to === undefined ? undefined : markSpan(rows[to].mark, origin);

        if (from === undefined || to === undefined || a === undefined || b === undefined) {
            return [];
        }

        const x1 = a.len === 0 ? (a.start + 0.5) * scale + 7 : (a.start + a.len) * scale;
        const x2 = b.len === 0 ? (b.start + 0.5) * scale - 8 : b.start * scale - 1;
        const y1 = (from + 0.5) * rowPx;
        const y2 = (to + 0.5) * rowPx;
        const bend = x1 + 8;
        const id = edgeId(link);
        const kind = x2 < x1 ? "late" : critical.has(id) ? "critical" : "plain";

        return [{ id, kind, path: `M${x1} ${y1} H${bend} V${y2} H${x2}` }];
    });
}

interface ColumnEdgeProps {
    width: number;
    onDraft: (width: number) => void;
    onDone: (width: number) => void;
    /** The one in the head takes the focus; the one along the rows is for the pointer only. */
    focusable?: boolean;
}

/** The right edge of the title column: drag it, or focus it and use the arrows; a double click goes back (W1-51). */
function ColumnEdge({ width, onDraft, onDone, focusable = false }: ColumnEdgeProps) {
    const drag = useRef<{ pointer: number; x: number; width: number; now: number } | null>(null);

    return (
        <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Width of the title column"
            aria-valuenow={width}
            aria-valuemin={MIN_LEFT}
            aria-valuemax={MAX_LEFT}
            aria-hidden={focusable ? undefined : true}
            tabIndex={focusable ? 0 : -1}
            title="Drag to resize the title column; double-click to reset"
            className={cn(styles.edge, !focusable && styles.edgeRows)}
            onPointerDown={(event) => {
                if (event.button !== 0) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { pointer: event.pointerId, x: event.clientX, width, now: width };
            }}
            onPointerMove={(event) => {
                const live = drag.current;

                if (live === null || live.pointer !== event.pointerId) {
                    return;
                }

                live.now = clampLeft(live.width + event.clientX - live.x);
                onDraft(live.now);
            }}
            onPointerUp={(event) => {
                const live = drag.current;

                if (live !== null && live.pointer === event.pointerId) {
                    drag.current = null;
                    onDone(live.now);
                }
            }}
            onPointerCancel={() => {
                const live = drag.current;
                drag.current = null;

                if (live !== null) {
                    onDone(live.width);
                }
            }}
            onDoubleClick={() => onDone(DEFAULT_LEFT)}
            onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                const by = event.shiftKey ? 64 : 16;
                const next =
                    event.key === "ArrowLeft"
                        ? width - by
                        : event.key === "ArrowRight"
                          ? width + by
                          : event.key === "Home"
                            ? MIN_LEFT
                            : event.key === "End"
                              ? MAX_LEFT
                              : undefined;

                if (next !== undefined) {
                    event.preventDefault();
                    onDone(clampLeft(next));
                }
            }}
        />
    );
}

interface NameRowProps {
    row: TimelineRow;
    index: number;
    selected: boolean;
    time: TimeOptions;
    onOpen: (ref: string) => void;
    onToggle: (key: string) => void;
}

function NameRow({ row, index, selected, time, onOpen, onToggle }: NameRowProps) {
    const { node, mark } = row;
    const date = mark.kind === "bar" ? mark.end : mark.kind === "marker" ? mark.day : undefined;
    const notes = dateNotes(row);
    const derived = mark.kind === "bar" && mark.derived === true;
    // The row's own due day is a time of the item, so the shared cell draws it with its tone and tooltip; a parent's
    // dates from the items below are no time of its own, so they read as plain text with the note why.
    const ownDue = !derived && node.due !== undefined && dayOf(node.due) === date;
    // A head row: a project of the all-projects outline, or a worker when the rows are grouped by worker.
    const head = node.type === "project";
    const projectHead = head && !node.ref.startsWith("worker:");

    return (
        <div
            className={cn(gantt.taskRow, styles.row, head && styles.head)}
            data-selected={selected || undefined}
            data-match={node.match || head ? undefined : "false"}
            data-task-id={head ? undefined : node.ref}
            style={{ top: rowTop(index), paddingLeft: `calc(0.5rem + ${row.indent} * 1rem)` }}
        >
            {row.parent ? (
                <button
                    type="button"
                    className={styles.toggle}
                    aria-expanded={!row.collapsed}
                    aria-label={row.collapsed ? `Unfold ${node.title}` : `Fold ${node.title}`}
                    onClick={() => onToggle(node.key)}
                >
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                </button>
            ) : (
                <span className={styles.spacer} aria-hidden="true" />
            )}
            {head ? null : <StateGlyph state={node.state} />}
            {projectHead && <LabelIcon kind="project" value={node.project} className="size-3.5" />}
            {projectHead ? (
                <Link
                    to="/p/$project"
                    params={{ project: node.project }}
                    search={{ view: "timeline" }}
                    className={cn(styles.title, styles.parent)}
                    title={`Open the timeline of ${node.title}`}
                >
                    {node.title}
                </Link>
            ) : head ? (
                <span className={cn(styles.title, styles.parent)} title={node.title}>
                    {node.title}
                    <span className={styles.headCount}> {node.rollup.total}</span>
                </span>
            ) : (
                <ItemLink
                    itemRef={node.ref}
                    onOpen={onOpen}
                    className={cn(styles.title, row.parent && styles.parent)}
                    title={node.title}
                    data-peek-ref={node.ref}
                >
                    {node.title}
                </ItemLink>
            )}
            {date !== undefined && (
                <span
                    className={styles.date}
                    data-conflict={row.conflict !== undefined || undefined}
                    data-derived={derived || undefined}
                    title={!ownDue && notes.length > 0 ? `${dayLabel(date)}: ${notes.join("; ")}` : undefined}
                >
                    {ownDue ? (
                        <TimeCell at={node.due} kind="due" state={node.state} options={time} />
                    ) : (
                        timeText({ kind: "due", at: isoOf(date), text: time.text })
                    )}
                    {ownDue && row.conflict !== undefined && (
                        <span role="img" aria-label={row.conflict} title={row.conflict} className="ml-1 inline-flex">
                            <TriangleAlert aria-hidden="true" className="size-3" />
                        </span>
                    )}
                </span>
            )}
        </div>
    );
}

interface DrawLaneProps {
    row: TimelineRow;
    index: number;
    origin: number;
    days: number;
    scale: number;
    chart: () => HTMLDivElement | null;
    onLive: (label: string | undefined) => void;
    onCommit: (row: TimelineRow, span: DaySpan) => void;
}

/**
 * The empty row of an item without dates (W3-37): a drag across it draws a bar from the first day to the last, a double
 * click makes it a one-day milestone.
 */
function DrawLane({ row, index, origin, days, scale, chart, onLive, onCommit }: DrawLaneProps) {
    const session = useRef<{ pointer: number; x: number; from: number; moved: boolean } | null>(null);
    const [draft, setDraft] = useState<DaySpan | null>(null);

    const dayAt = (clientX: number): number => {
        const box = chart()?.getBoundingClientRect();
        const offset = box === undefined ? 0 : Math.floor((clientX - box.left) / scale);
        return Math.min(Math.max(offset, 0), days - 1);
    };

    const top = barTop(index);
    const label = draft === null ? undefined : spanLabel(origin, draft);

    return (
        <>
            <div
                className={styles.lane}
                style={{ top: rowTop(index) }}
                title="Drag across the row to give it a start and a due day; double-click for one day"
                onPointerDown={(event) => {
                    if (event.button !== 0) {
                        return;
                    }

                    event.currentTarget.setPointerCapture(event.pointerId);
                    session.current = {
                        pointer: event.pointerId,
                        x: event.clientX,
                        from: dayAt(event.clientX),
                        moved: false,
                    };
                }}
                onPointerMove={(event) => {
                    const live = session.current;

                    if (live === null || live.pointer !== event.pointerId) {
                        return;
                    }

                    if (!live.moved && Math.abs(event.clientX - live.x) < 3) {
                        return;
                    }

                    live.moved = true;
                    const next = drawnSpan(live.from, dayAt(event.clientX));
                    setDraft(next);
                    onLive(`${row.node.title}: ${spanLabel(origin, next)}`);
                }}
                onPointerUp={(event) => {
                    const live = session.current;

                    if (live === null || live.pointer !== event.pointerId) {
                        return;
                    }

                    session.current = null;
                    setDraft(null);
                    onLive(undefined);

                    if (live.moved) {
                        onCommit(row, drawnSpan(live.from, dayAt(event.clientX)));
                    }
                }}
                onPointerCancel={() => {
                    session.current = null;
                    setDraft(null);
                    onLive(undefined);
                }}
                onDoubleClick={(event) => onCommit(row, { start: dayAt(event.clientX), len: 0 })}
            />
            {draft !== null && (
                <span
                    className={cn(gantt.snap, styles.drawn)}
                    style={{ left: dayX(draft.start), width: dayX(draft.len), top }}
                    aria-hidden="true"
                >
                    <span className={gantt.tip} data-below={index === 0 || undefined}>
                        {label}
                    </span>
                </span>
            )}
        </>
    );
}

interface BarProps {
    row: TimelineRow;
    /** Where the store has it, as offsets from the origin. */
    span: DaySpan;
    index: number;
    origin: number;
    days: number;
    scale: number;
    selected: boolean;
    tabbable: boolean;
    describedBy: string;
    scroller: () => HTMLDivElement | null;
    /** The width of the title column, where a drag starts to scroll back. */
    left: number;
    onOpen: (ref: string) => void;
    onCommit: (row: TimelineRow, span: DaySpan) => void;
    onLive: (label: string | undefined) => void;
    onFocusBar: (key: string) => void;
    onStep: (from: HTMLElement, direction: 1 | -1) => void;
}

interface DragSession {
    pointer: number;
    mode: DragMode;
    x: number;
    scroll: number;
    moved: boolean;
    span: DaySpan;
}

/** The part of a bar a press starts on: an end handle resizes, the rest moves. */
function modeAt(target: EventTarget): DragMode {
    const edge = target instanceof HTMLElement ? target.dataset.edge : undefined;
    return edge === "start" || edge === "end" ? edge : "move";
}

function Bar({
    row,
    span,
    index,
    origin,
    days,
    scale,
    selected,
    tabbable,
    describedBy,
    scroller,
    left,
    onOpen,
    onCommit,
    onLive,
    onFocusBar,
    onStep,
}: BarProps) {
    const { node, mark } = row;
    const marker = span.len === 0;
    const both = mark.kind === "marker" && mark.both === true;
    // An epic's dates from its children are not its own: it opens on a click and is not dragged.
    const derived = mark.kind === "bar" && mark.derived === true;
    const session = useRef<DragSession | null>(null);
    const [drag, setDrag] = useState<{ mode: DragMode; span: DaySpan } | null>(null);
    // A drag ends with a click too; that one opens nothing.
    const dragged = useRef(false);
    const shown = drag?.span ?? span;
    const landing = snapSpan(shown);
    const label = spanLabel(origin, landing, both);
    const notes = dateNotes(row);
    const top = barTop(index);
    const tone = { "--tone": TONE_VAR[stateFace(node.state).tone], "--gt-x": shown.start } as CSSProperties;
    const describe = [label, ...notes].join(", ");

    const begin = (event: PointerEvent<HTMLButtonElement>): void => {
        if (event.button !== 0 || session.current !== null) {
            return;
        }

        event.currentTarget.setPointerCapture(event.pointerId);
        dragged.current = false;
        session.current = {
            pointer: event.pointerId,
            mode: marker ? "move" : modeAt(event.target),
            x: event.clientX,
            scroll: scroller()?.scrollLeft ?? 0,
            moved: false,
            span,
        };
    };

    const move = (event: PointerEvent<HTMLButtonElement>): void => {
        const live = session.current;
        const box = scroller();

        if (live === null || live.pointer !== event.pointerId || box === null || derived) {
            return;
        }

        // A press that does not travel three pixels is a click: it opens the item.
        if (!live.moved) {
            if (Math.abs(event.clientX - live.x) < 3) {
                return;
            }

            live.moved = true;
        }

        // Near an edge the view scrolls along, and the scrolled distance counts toward the drag.
        const frame = box.getBoundingClientRect();

        if (event.clientX > frame.right - EDGE) {
            box.scrollLeft += 10;
        } else if (event.clientX < frame.left + left + EDGE) {
            box.scrollLeft -= 10;
        }

        const delta = (event.clientX - live.x + box.scrollLeft - live.scroll) / scale;
        live.span = dragSpan(span, live.mode, delta, days);
        setDrag({ mode: live.mode, span: live.span });
        onLive(`${node.title}: ${spanLabel(origin, snapSpan(live.span), both)}`);
    };

    const end = (event: PointerEvent<HTMLButtonElement>): void => {
        const live = session.current;

        if (live === null || live.pointer !== event.pointerId) {
            return;
        }

        session.current = null;
        setDrag(null);
        onLive(undefined);

        // A press that did not travel is a click, and the click opens the item.
        if (!live.moved) {
            return;
        }

        dragged.current = true;
        const next = snapSpan(live.span);

        if (next.start !== span.start || next.len !== span.len) {
            onCommit(row, next);
        }
    };

    const cancel = (event: PointerEvent<HTMLButtonElement>): void => {
        if (session.current?.pointer === event.pointerId) {
            session.current = null;
            setDrag(null);
            onLive(undefined);
        }
    };

    // Every way to activate a button ends in a click: the pointer, Enter, Space and assistive technology.
    const open = (event: MouseEvent<HTMLButtonElement>): void => {
        // `detail` is 0 for a click no pointer made, which never belongs to a drag.
        if (dragged.current && event.detail !== 0) {
            dragged.current = false;
            return;
        }

        if (!openInNewTab(event, node.ref)) {
            onOpen(node.ref);
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        const direction = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;

        if (direction !== 0 && event.altKey && !derived) {
            event.preventDefault();
            const next = dragSpan(span, event.shiftKey && !marker ? "end" : "move", direction, days);

            if (next.start !== span.start || next.len !== span.len) {
                onCommit(row, next);
            }

            return;
        }

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            onStep(event.currentTarget, event.key === "ArrowDown" ? 1 : -1);
        }
    };

    const tip =
        drag === null ? null : (
            <span className={cn(gantt.tip, styles.tip)} data-below={index === 0 || undefined}>
                {label}
            </span>
        );
    const handlers = {
        onPointerDown: begin,
        onPointerMove: move,
        onPointerUp: end,
        onPointerCancel: cancel,
        onKeyDown,
        onClick: open,
        onFocus: () => onFocusBar(node.key),
    };
    const flags = {
        "data-selected": selected || undefined,
        "data-drag": drag?.mode,
        "data-late": row.late || undefined,
        "data-conflict": row.conflict !== undefined || undefined,
        "data-derived": derived || undefined,
    };

    if (marker) {
        return (
            <>
                {drag !== null && (
                    <span
                        className={gantt.snap}
                        data-milestone=""
                        style={{ left: dayX(landing.start + 0.5), top }}
                        aria-hidden="true"
                    />
                )}
                <button
                    type="button"
                    data-bar={node.key}
                    tabIndex={tabbable ? 0 : -1}
                    aria-pressed={selected}
                    aria-roledescription={both ? "Milestone" : "Marker"}
                    aria-label={`${node.title}, ${describe}`}
                    aria-describedby={describedBy}
                    title={drag === null ? `${node.title}: ${describe}` : undefined}
                    className={cn(gantt.milestone, styles.mark)}
                    style={{ left: dayX(shown.start + 0.5), top, ...tone }}
                    {...flags}
                    {...handlers}
                >
                    <span className={cn(gantt.diamond, both && styles.milestone)} />
                    <span className={gantt.milestoneLabel}>
                        {node.title}
                        <span className={gantt.milestoneDate}>{dayLabel(origin + landing.start)}</span>
                    </span>
                    {tip}
                </button>
            </>
        );
    }

    return (
        <>
            {drag !== null && (
                <span
                    className={gantt.snap}
                    style={{ left: dayX(landing.start), width: dayX(landing.len), top }}
                    aria-hidden="true"
                />
            )}
            <button
                type="button"
                data-bar={node.key}
                tabIndex={tabbable ? 0 : -1}
                aria-pressed={selected}
                aria-roledescription="Bar"
                aria-label={`${node.title}, ${describe}`}
                aria-describedby={describedBy}
                title={drag === null ? `${node.title}: ${describe}` : undefined}
                className={cn(gantt.bar, styles.mark)}
                style={{ left: dayX(shown.start), width: dayX(shown.len), top, ...tone }}
                {...flags}
                {...(derived ? { onClick: open, onKeyDown, onFocus: handlers.onFocus } : handlers)}
            >
                <span className={gantt.track}>
                    <span className={gantt.fill} style={{ width: percent(row.done) }} />
                    <span className={cn(gantt.barLabel, styles.barLabel)}>
                        <span className={gantt.barName}>{node.title}</span>
                    </span>
                </span>
                <span className={styles.barOutside} aria-hidden="true">
                    {node.title}
                </span>
                {derived ? null : (
                    <>
                        <span className={gantt.handle} data-edge="start" aria-hidden="true" />
                        <span className={gantt.handle} data-edge="end" aria-hidden="true" />
                    </>
                )}
                {tip}
            </button>
        </>
    );
}
