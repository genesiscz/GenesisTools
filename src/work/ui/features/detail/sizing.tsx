/**
 * The widths of the item detail that its grips keep in the settings: the whole detail on its own page and in the
 * dialog (a reading column with a grip on each edge, the dev dashboard's), and the boundary between its two columns.
 * The side panel keeps its own grip (ItemPanel's useDrawerWidth).
 */
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { ReadingColumn, ResizeGrip } from "@genesiscz/utils/ui/components/reading-column";
import { type CSSProperties, type ReactNode, type RefObject, useLayoutEffect, useState } from "react";
import { dialogReadingMax, PAGE_READING_WIDTH, READING_MIN_WIDTH, splitGripModel } from "./model";

type SizedHost = "page" | "modal";

export interface SavedWidth {
    /** The width the grip left; null before the first drag or after a reset. */
    saved: number | null;
    save: (width: number | null) => void;
}

/** The width of the whole detail on its page or in the dialog. */
export function useReadingWidth(host: SizedHost): SavedWidth {
    const [settings, setSettings] = useWorkSettings();

    return {
        saved: settings.detailWidth[host] ?? null,
        save: (width) => {
            const next = { ...settings.detailWidth };

            if (width === null) {
                delete next[host];
            } else {
                next[host] = width;
            }

            setSettings({ detailWidth: next });
        },
    };
}

/** The width of the side column of the two columns; a side panel has one column and keeps nothing. */
export function useAsideWidth(host: SizedHost | "drawer"): SavedWidth {
    const [settings, setSettings] = useWorkSettings();

    if (host === "drawer") {
        return { saved: null, save: () => undefined };
    }

    return {
        saved: settings.detailAside[host] ?? null,
        save: (width) => {
            const next = { ...settings.detailAside };

            if (width === null) {
                delete next[host];
            } else {
                next[host] = width;
            }

            setSettings({ detailAside: next });
        },
    };
}

/** An item on its own page: the bar above it and the item, at the width the edge grips left. */
export function PageReadingColumn({ children }: { children: ReactNode }) {
    const { saved, save } = useReadingWidth("page");

    return (
        <ReadingColumn
            className="work-reading"
            label="Item width"
            width={saved}
            defaultWidth={PAGE_READING_WIDTH}
            minWidth={READING_MIN_WIDTH}
            onWidthChange={save}
        >
            {children}
        </ReadingColumn>
    );
}

/** The widest column the dialog may take in this window: what its layer leaves after the dialog's padding. */
function dialogMax(column: HTMLElement): number {
    const card = column.closest(".kit-record");
    const layer = column.closest(".kit-record-layer");
    const chrome = card instanceof HTMLElement ? card.offsetWidth - column.offsetWidth : 0;
    return dialogReadingMax(layer?.clientWidth ?? window.innerWidth, chrome);
}

/** Sets a width variable on an element, or takes it away for null. */
function setWidthVar(box: HTMLElement | null, name: string, width: number | null): void {
    if (box === null) {
        return;
    }

    if (width === null) {
        box.style.removeProperty(name);
    } else {
        box.style.setProperty(name, `${width}px`);
    }
}

/**
 * An item in the dialog: the dialog is as wide as this column (its --kit-record-w, see styles.css). While a grip
 * drags, the dialog follows on the element itself, so the long detail inside is not drawn again on every move.
 */
export function DialogReadingColumn({
    card,
    width,
    children,
}: {
    card: RefObject<HTMLElement | null>;
    width: SavedWidth;
    children: ReactNode;
}) {
    return (
        <ReadingColumn
            className="work-reading"
            label="Item width"
            width={width.saved}
            minWidth={READING_MIN_WIDTH}
            maxWidth={dialogMax}
            onLiveWidth={(live) => setWidthVar(card.current, "--kit-record-w", live ?? width.saved)}
            onWidthChange={width.save}
        >
            {children}
        </ReadingColumn>
    );
}

/** The saved side column as the two columns' style; nothing before the first drag. */
export function asideStyle(saved: number | null): CSSProperties | undefined {
    return saved === null ? undefined : ({ "--work-aside-w": `${saved}px` } as CSSProperties);
}

/**
 * The grip on the boundary of the two columns of a page or a dialog: it moves the boundary only, so the side column
 * takes its width from the main column and the detail keeps its own. It hides while the detail shows one column.
 *
 * It is drawn from the first paint, at the saved width or the default, and measures the columns once they exist.
 * `container` is the element itself, set by the host's ref callback: a ref object read in this grip's own layout
 * effect was still empty (a child's effect runs before its parent's ref is set), so the grip never drew (V-01).
 */
export function SplitGrip({
    container,
    width,
    defaultWidth = null,
}: {
    container: HTMLElement | null;
    width: SavedWidth;
    /** The host's own width while none is saved; null leaves the stylesheet's. */
    defaultWidth?: number | null;
}) {
    const [size, setSize] = useState<{ aside: number; container: number } | null>(null);

    useLayoutEffect(() => {
        const box = container;

        if (box === null) {
            return;
        }

        const aside = box.querySelector<HTMLElement>(':scope > [data-column="aside"]');
        const update = (): void => {
            const next = {
                aside: Math.round(aside?.getBoundingClientRect().width ?? 0),
                container: Math.round(box.clientWidth),
            };
            setSize((before) => (before?.aside === next.aside && before.container === next.container ? before : next));
        };

        update();
        const observer = new ResizeObserver(update);
        observer.observe(box);

        if (aside !== null) {
            observer.observe(aside);
        }

        return () => observer.disconnect();
    }, [container]);

    const split = splitGripModel(size, width.saved);

    return (
        <ResizeGrip
            label="Width of the side column"
            title="Drag to move the boundary, double-click for the default"
            className="work-split-grip hidden @min-[56rem]:block"
            value={split.value}
            min={split.min}
            max={split.max}
            rate={-1}
            onDrag={(live) => setWidthVar(container, "--work-aside-w", live ?? width.saved ?? defaultWidth)}
            onResize={width.save}
            onReset={() => width.save(null)}
        />
    );
}
