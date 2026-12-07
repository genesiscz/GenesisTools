/**
 * The chart of the timeline: a pinned time scale over the rows of the outline, the tree on the left, and on each row a
 * bar, a marker or nothing. Arc's gantt classes draw it. Rows are placed by index in CSS, so the row height follows the
 * density setting; only the horizontal scale is a number here, because a drag turns pixels into days. Only the rows in
 * the frame are drawn (and a few on each side), because a project outline has over a thousand rows.
 */
import gantt from "@app/work/ui/arc-pro/blocks/gantt-timeline/gantt-timeline.module.css";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { stateFace, type Tone } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ChevronRight } from "lucide-react";
import {
    type CSSProperties,
    type KeyboardEvent,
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
import styles from "./timeline.module.css";
import {
    type DaySpan,
    type DragMode,
    dayLabel,
    dragSpan,
    markSpan,
    type RowWindow,
    rowWindow,
    scaleMarks,
    snapSpan,
    spanLabel,
    type TimelineRow,
    type TimelineZoom,
    ZOOM_SCALE,
} from "./timeline-model";

/** The width of the tree column, in pixels: the scroll arithmetic needs it as a number. */
const LEFT = 280;
const HEADER = 52;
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

function prefersReducedMotion(): boolean {
    return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Edge fades show where the plan goes on past the view; Arc's scroller reads these attributes. */
function markFades(box: HTMLElement): void {
    box.toggleAttribute("data-fl", box.scrollLeft > 1);
    box.toggleAttribute("data-fr", box.scrollLeft < box.scrollWidth - box.clientWidth - 1);
    box.toggleAttribute("data-ft", box.scrollTop > 1);
    box.toggleAttribute("data-fb", box.scrollTop < box.scrollHeight - box.clientHeight - 1);
}

/** The day at the middle of the view. */
function middleOf(box: HTMLElement, scale: number, origin: number): number {
    return (box.scrollLeft + (box.clientWidth - LEFT) / 2) / scale + origin;
}

/** The scroll offset that puts today 30% into the view. */
function todayScroll(box: HTMLElement, scale: number, todayOffset: number): number {
    return (todayOffset + 0.5) * scale - (box.clientWidth - LEFT) * 0.3;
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
    onOpen: (ref: string) => void;
    onToggle: (key: string) => void;
    onCommit: (row: TimelineRow, span: DaySpan) => void;
}

export function TimelineChart({
    handle,
    rows,
    origin,
    days,
    today,
    zoom,
    selected,
    onOpen,
    onToggle,
    onCommit,
}: TimelineChartProps) {
    const keysId = useId();
    const scrollerRef = useRef<HTMLDivElement>(null);
    const scale = ZOOM_SCALE[zoom];
    const todayOffset = today - origin;
    // The plan is drawn at least as wide as the view, so a short plan zoomed out still has a scale to its right edge.
    const [viewWidth, setViewWidth] = useState(0);
    const shownDays = Math.max(days, Math.ceil(viewWidth / scale));
    const marks = useMemo(() => scaleMarks(origin, shownDays, zoom), [origin, shownDays, zoom]);
    const [focusKey, setFocusKey] = useState<string>();
    // The day in the middle of the view, kept on every scroll, so a new zoom or a wider range keeps it in place.
    const middle = useRef<number | null>(null);
    const touched = useRef(false);
    const latest = useRef({ scale, origin, todayOffset });
    const bodyRef = useRef<HTMLDivElement>(null);
    const count = useRef(rows.length);
    const pendingFocus = useRef<string | undefined>(undefined);
    const [win, setWin] = useState<RowWindow>(() => rowWindow(0, 0, 0, rows.length));

    // The row height follows the density in CSS, so it is read from the drawn body.
    const rowHeight = (): number => (bodyRef.current?.offsetHeight ?? 0) / Math.max(count.current, 1);

    const placeRows = (box: HTMLElement): void => {
        const next = rowWindow(box.scrollTop, box.clientHeight - HEADER, rowHeight(), count.current);
        setWin((was) => (was.first === next.first && was.last === next.last ? was : next));
    };

    const barOf = (key: string): HTMLElement | null =>
        scrollerRef.current?.querySelector<HTMLElement>(`[data-bar="${CSS.escape(key)}"]`) ?? null;

    // A plan narrower than the view cannot scroll, and its clamped offset says nothing about where the person
    // looked; the day they looked at stays for the next zoom.
    const remember = (box: HTMLElement, atScale: number, atOrigin: number): void => {
        if (box.scrollWidth > box.clientWidth + 1) {
            middle.current = middleOf(box, atScale, atOrigin);
        }
    };

    useLayoutEffect(() => {
        latest.current = { scale, origin, todayOffset };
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
                ? todayScroll(box, scale, todayOffset)
                : (middle.current - origin) * scale - (box.clientWidth - LEFT) / 2;
        remember(box, scale, origin);
        markFades(box);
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
            setViewWidth(box.clientWidth - LEFT);

            if (!touched.current) {
                box.scrollLeft = todayScroll(box, now.scale, now.todayOffset);
                remember(box, now.scale, now.origin);
            }

            markFades(box);
            placeRows(box);
        });
        observer.observe(box);

        // A new density changes the height of the body, not of the frame.
        if (bodyRef.current !== null) {
            observer.observe(bodyRef.current);
        }

        return () => observer.disconnect();
    }, []);

    useImperativeHandle(handle, () => ({
        goToToday() {
            const box = scrollerRef.current;

            if (box !== null) {
                touched.current = true;
                box.scrollTo({
                    left: todayScroll(box, scale, todayOffset),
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
        "--gt-left": `${LEFT}px`,
        "--gt-days": shownDays,
        "--gt-scale": scale,
        "--gt-header": `${HEADER}px`,
    } as CSSProperties;
    const todayShown = todayOffset >= 0 && todayOffset < shownDays;

    return (
        <div
            ref={scrollerRef}
            className={gantt.scroller}
            style={{ "--m-left": `${LEFT}px`, "--m-head": `${HEADER}px` } as CSSProperties}
            onScroll={(event) => {
                remember(event.currentTarget, scale, origin);
                markFades(event.currentTarget);
                placeRows(event.currentTarget);
            }}
            onWheel={() => {
                touched.current = true;
            }}
            onPointerDown={() => {
                touched.current = true;
            }}
        >
            <div className={gantt.canvas} style={canvasStyle}>
                <div className={gantt.headRow}>
                    <div className={gantt.corner}>
                        <span>
                            {rows.length} {rows.length === 1 ? "item" : "items"}
                        </span>
                    </div>
                    <div className={gantt.scale} aria-hidden="true">
                        <div className={gantt.tiers} data-zoom={zoom}>
                            {marks.coarse.map((entry) => (
                                <span
                                    key={`c${entry.day}`}
                                    className={gantt.coarse}
                                    style={{ "--d": entry.day } as CSSProperties}
                                >
                                    {entry.text}
                                </span>
                            ))}
                            {marks.fine.map((entry) => (
                                <span
                                    key={`f${entry.day}`}
                                    className={gantt.fine}
                                    data-soft={entry.soft || undefined}
                                    style={{ "--d": entry.day } as CSSProperties}
                                >
                                    {entry.text}
                                </span>
                            ))}
                        </div>
                        {todayShown && (
                            <span className={gantt.todayTag} style={{ "--d": todayOffset } as CSSProperties}>
                                Today
                            </span>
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
                                onOpen={onOpen}
                                onToggle={onToggle}
                            />
                        ))}
                    </div>

                    <div className={gantt.chart}>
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
                            row.span === undefined ? null : (
                                <span
                                    key={`s${row.node.key}`}
                                    className={gantt.summary}
                                    style={{
                                        left: dayX(row.span.start - origin),
                                        width: dayX(row.span.end - row.span.start + 1),
                                        top: `calc(${index} * var(--gt-row) + (var(--gt-row) - 5px) / 2)`,
                                    }}
                                    aria-hidden="true"
                                >
                                    <span className={gantt.summaryFill} style={{ width: percent(row.done) }} />
                                </span>
                            )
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
                                    onOpen={onOpen}
                                    onCommit={onCommit}
                                    onFocusBar={setFocusKey}
                                    onStep={step}
                                />
                            );
                        })}
                    </div>
                </div>
            </div>
            <p id={keysId} className={styles.srOnly}>
                Alt and the left or right arrow moves the item by a day. Add Shift to change its due day. The up and
                down arrows move between bars. Enter opens the item.
            </p>
        </div>
    );
}

interface NameRowProps {
    row: TimelineRow;
    index: number;
    selected: boolean;
    onOpen: (ref: string) => void;
    onToggle: (key: string) => void;
}

function NameRow({ row, index, selected, onOpen, onToggle }: NameRowProps) {
    const { node, mark } = row;
    const date = mark.kind === "bar" ? mark.end : mark.kind === "marker" ? mark.day : undefined;

    return (
        <div
            className={cn(gantt.taskRow, styles.row)}
            data-selected={selected || undefined}
            data-match={node.match ? undefined : "false"}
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
            <StateGlyph state={node.state} />
            <button
                type="button"
                className={cn(styles.title, row.parent && styles.parent)}
                title={node.title}
                onClick={() => onOpen(node.ref)}
            >
                {node.title}
            </button>
            {date !== undefined && <span className={styles.date}>{dayLabel(date)}</span>}
        </div>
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
    onOpen: (ref: string) => void;
    onCommit: (row: TimelineRow, span: DaySpan) => void;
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
    onOpen,
    onCommit,
    onFocusBar,
    onStep,
}: BarProps) {
    const { node } = row;
    const marker = span.len === 0;
    const session = useRef<DragSession | null>(null);
    const [drag, setDrag] = useState<{ mode: DragMode; span: DaySpan } | null>(null);
    const shown = drag?.span ?? span;
    const landing = snapSpan(shown);
    const label = spanLabel(origin, landing);
    const top = barTop(index);
    const tone = { "--tone": TONE_VAR[stateFace(node.state).tone] } as CSSProperties;

    const begin = (event: PointerEvent<HTMLButtonElement>): void => {
        if (event.button !== 0 || session.current !== null) {
            return;
        }

        event.currentTarget.setPointerCapture(event.pointerId);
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

        if (live === null || live.pointer !== event.pointerId || box === null) {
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
        } else if (event.clientX < frame.left + LEFT + EDGE) {
            box.scrollLeft -= 10;
        }

        const delta = (event.clientX - live.x + box.scrollLeft - live.scroll) / scale;
        live.span = dragSpan(span, live.mode, delta, days);
        setDrag({ mode: live.mode, span: live.span });
    };

    const end = (event: PointerEvent<HTMLButtonElement>): void => {
        const live = session.current;

        if (live === null || live.pointer !== event.pointerId) {
            return;
        }

        session.current = null;
        setDrag(null);

        if (!live.moved) {
            onOpen(node.ref);
            return;
        }

        const next = snapSpan(live.span);

        if (next.start !== span.start || next.len !== span.len) {
            onCommit(row, next);
        }
    };

    const cancel = (event: PointerEvent<HTMLButtonElement>): void => {
        if (session.current?.pointer === event.pointerId) {
            session.current = null;
            setDrag(null);
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        const direction = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;

        if (direction !== 0 && event.altKey) {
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
            return;
        }

        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpen(node.ref);
        }
    };

    const tip =
        drag === null ? null : (
            <span className={gantt.tip} data-below={index === 0 || undefined}>
                {label}
            </span>
        );
    const handlers = {
        onPointerDown: begin,
        onPointerMove: move,
        onPointerUp: end,
        onPointerCancel: cancel,
        onKeyDown,
        onFocus: () => onFocusBar(node.key),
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
                    aria-roledescription="Marker"
                    aria-label={`${node.title}, ${label}`}
                    aria-describedby={describedBy}
                    className={gantt.milestone}
                    data-selected={selected || undefined}
                    data-drag={drag?.mode}
                    style={{ left: dayX(shown.start + 0.5), top, ...tone }}
                    {...handlers}
                >
                    <span className={gantt.diamond} />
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
                aria-label={`${node.title}, ${label}`}
                aria-describedby={describedBy}
                className={gantt.bar}
                data-selected={selected || undefined}
                data-drag={drag?.mode}
                style={{ left: dayX(shown.start), width: dayX(shown.len), top, ...tone }}
                {...handlers}
            >
                <span className={gantt.track}>
                    <span className={gantt.fill} style={{ width: percent(row.done) }} />
                    <span className={gantt.barLabel}>
                        <span className={gantt.barName}>{node.title}</span>
                    </span>
                </span>
                <span className={gantt.handle} data-edge="start" aria-hidden="true" />
                <span className={gantt.handle} data-edge="end" aria-hidden="true" />
                {tip}
            </button>
        </>
    );
}
