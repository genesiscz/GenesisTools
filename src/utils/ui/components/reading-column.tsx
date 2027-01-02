/**
 * A centred reading column with a grip on each edge, like the Genesis Markdown viewer's column: a drag resizes it from
 * either edge, the arrow keys move it by 20 px (60 with Shift), and a double-click or Enter gives the default width
 * back. The host keeps the width wherever it keeps its settings: the column hands it each new width. `ResizeGrip` is
 * the same grip alone, for any other boundary.
 *
 * A host colours the grips with `--reading-grip-line` and `--reading-grip-accent`, and can hold its own transitions
 * while a grip drags: the body carries `data-grip-resizing` then.
 */

import { cn } from "@ui/lib/utils";
import {
    type CSSProperties,
    type KeyboardEvent,
    type PointerEvent,
    type ReactNode,
    useLayoutEffect,
    useRef,
    useState,
} from "react";
import styles from "./reading-column.module.css";

const KEY_STEP = 20;
const KEY_STEP_LARGE = 60;
/** How far a grip reaches past the column's edge when the parent has the room (px); the grip is 12 px wide. */
const GRIP_REACH = 14;

/**
 * How far the grips reach past the column's edges (px): their usual 14 where the parent has that room beside the
 * column, else only the room there is, down to 0 (the grip inside the column's edge). A grip never sticks out of the
 * parent, so a column as wide as its parent gives the page no sideways scroll.
 */
export function gripReach(room: number): number {
    return Math.max(0, Math.min(GRIP_REACH, Math.floor(room)));
}

/** A width in whole pixels inside the bounds; a max under the min gives the min. */
export function clampWidth(value: number, bounds: { min: number; max: number }): number {
    return Math.round(Math.max(bounds.min, Math.min(Math.max(bounds.min, bounds.max), value)));
}

/** The line of a grip at rest: a hairline that widens under the pointer, or a bar as wide as under the pointer. */
export type GripLine = "hairline" | "bar";

export interface ResizeGripProps {
    /** The grip's accessible name, such as "Reading width". */
    label: string;
    /** The size the grip changes, in pixels, as it shows now. */
    value: number;
    min: number;
    max: number;
    /** How much the size changes for each pixel the pointer moves right: 1 grows it, -1 shrinks it, 2 for a centred column. */
    rate: number;
    /** The size while a drag runs, and null once the drag ends (kept or not): for a host that follows it live. */
    onDrag?: (value: number | null) => void;
    /** The size a drag ended on, or an arrow key moved it to. */
    onResize: (value: number) => void;
    /** A double-click or Enter: the default size back. */
    onReset: () => void;
    title?: string;
    line?: GripLine;
    className?: string;
    style?: CSSProperties;
}

export function ResizeGrip({
    label,
    value,
    min,
    max,
    rate,
    onDrag,
    onResize,
    onReset,
    title = "Drag to resize, double-click for the default width",
    line = "hairline",
    className,
    style,
}: ResizeGripProps) {
    const drag = useRef<{ x: number; start: number; last: number | null } | null>(null);
    const [active, setActive] = useState(false);
    const bounds = { min, max };

    const end = (keep: boolean): void => {
        const run = drag.current;

        if (run === null) {
            return;
        }

        drag.current = null;
        setActive(false);
        document.body.classList.remove(styles.resizing);
        delete document.body.dataset.gripResizing;
        onDrag?.(null);

        if (keep && run.last !== null) {
            onResize(run.last);
        }
    };

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.button !== 0) {
            return;
        }

        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, start: value, last: null };
        setActive(true);
        document.body.classList.add(styles.resizing);
        document.body.dataset.gripResizing = "";
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        const run = drag.current;

        if (run === null) {
            return;
        }

        run.last = clampWidth(run.start + rate * (event.clientX - run.x), bounds);
        onDrag?.(run.last);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === "Enter") {
            event.preventDefault();
            onReset();
            return;
        }

        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
            return;
        }

        event.preventDefault();
        const step = (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? KEY_STEP_LARGE : KEY_STEP);
        onResize(clampWidth(value + rate * step, bounds));
    };

    return (
        <div
            role="separator"
            aria-orientation="vertical"
            aria-label={label}
            aria-keyshortcuts="ArrowLeft ArrowRight Enter"
            aria-valuemin={min}
            aria-valuemax={Math.max(min, max)}
            aria-valuenow={value}
            aria-valuetext={`${value} pixels`}
            tabIndex={0}
            title={title}
            className={cn(styles.grip, line === "bar" && styles.bar, active && styles.active, className)}
            style={style}
            data-reading-grip=""
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={() => end(true)}
            onPointerCancel={() => end(false)}
            onLostPointerCapture={() => end(true)}
            onDoubleClick={(event) => {
                event.preventDefault();
                onReset();
            }}
            onKeyDown={onKeyDown}
        />
    );
}

export interface ReadingColumnProps {
    children: ReactNode;
    className?: string;
    /** The saved width in pixels; null when none is saved. */
    width: number | null;
    /** A grip settled on a width, or asked for the default back (null). */
    onWidthChange: (width: number | null) => void;
    /** The width while a grip drags it, and null once the drag ends: for a host that sizes something else by it. */
    onLiveWidth?: (width: number | null) => void;
    /** The width with nothing saved, in pixels; null (the default) is the whole width of the parent. */
    defaultWidth?: number | null;
    /** The narrowest the grips make it; 420 px by default. */
    minWidth?: number;
    /** The widest the grips make it; by default the width of the parent. */
    maxWidth?: (column: HTMLElement) => number;
    /** The grips' accessible name. */
    label?: string;
    gripLine?: GripLine;
}

export function ReadingColumn({
    children,
    className,
    width,
    onWidthChange,
    onLiveWidth,
    defaultWidth = null,
    minWidth = 420,
    maxWidth,
    label = "Reading width",
    gripLine,
}: ReadingColumnProps) {
    const column = useRef<HTMLDivElement>(null);
    const widest = useRef(maxWidth);
    widest.current = maxWidth;
    // The width while a drag runs; the host saves it once, when the drag ends.
    const [drag, setDrag] = useState<number | null>(null);
    const [measured, setMeasured] = useState<{ now: number; max: number; reach: number } | null>(null);
    const shown = drag ?? width ?? defaultWidth;

    useLayoutEffect(() => {
        const box = column.current;
        const parent = box?.parentElement;

        if (!box || !parent) {
            return;
        }

        const update = (): void => {
            const rect = box.getBoundingClientRect();
            const now = Math.round(rect.width);
            const max = Math.round(widest.current?.(box) ?? parent.clientWidth);
            // The room between each edge of the column and the inside of the parent's border (its padding box).
            const inner = parent.getBoundingClientRect().left + parent.clientLeft;
            const reach = gripReach(Math.min(rect.left - inner, inner + parent.clientWidth - rect.right));
            setMeasured((before) =>
                before?.now === now && before.max === max && before.reach === reach ? before : { now, max, reach }
            );
        };

        update();
        const observer = new ResizeObserver(update);
        observer.observe(box);
        observer.observe(parent);
        window.addEventListener("resize", update);

        return () => {
            observer.disconnect();
            window.removeEventListener("resize", update);
        };
    }, []);

    const grip = (side: "left" | "right") =>
        measured === null ? null : (
            <ResizeGrip
                label={label}
                value={measured.now}
                min={Math.min(minWidth, measured.max)}
                max={measured.max}
                rate={side === "left" ? -2 : 2}
                title={
                    defaultWidth === null
                        ? "Drag to resize, double-click for the full width"
                        : "Drag to resize, double-click for the default width"
                }
                line={gripLine}
                className={side === "left" ? styles.left : styles.right}
                onDrag={(next) => {
                    setDrag(next);
                    onLiveWidth?.(next);
                }}
                onResize={onWidthChange}
                onReset={() => onWidthChange(null)}
            />
        );

    return (
        <div
            ref={column}
            className={cn(styles.column, className)}
            style={
                {
                    ...(shown !== null ? { maxWidth: `${shown}px` } : {}),
                    ...(measured !== null ? { "--reading-grip-reach": `${measured.reach}px` } : {}),
                } as CSSProperties
            }
        >
            {grip("left")}
            {children}
            {grip("right")}
        </div>
    );
}
