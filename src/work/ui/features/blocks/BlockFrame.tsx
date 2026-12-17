/**
 * The frame every building block shares (round 4): a heading with the block's count and its "Show all", then its
 * rows, or the loading rows, the error, or one line that says what would show here. "Show all" is a link to the page
 * that lists everything when there is one; otherwise it opens the rest in place.
 */

import { EventTime } from "@app/work/ui/components/EventTime";
import { ReadError } from "@app/work/ui/components/Failure";
import { LabelChip } from "@app/work/ui/components/LabelChip";
import { ItemLine } from "@app/work/ui/features/detail/parts";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { Skeleton } from "@genesiscz/utils/ui/components/skeleton";
import { type ReactNode, useId, useState } from "react";
import { BLOCK_LABEL, type BlockId } from "./ids";

/** What every block takes, so a screen can place any of them. */
export interface BlockProps {
    /** Only this project's entries; every project when absent. */
    project?: string;
    /** The rows before "Show all"; the setting "Rows per block" when absent. */
    limit?: number;
    onOpenItem: (ref: string) => void;
}

/** The rows a block shows before "Show all": the screen's limit, else the setting. */
export function useBlockRows(limit: number | undefined): number {
    const { settings } = useWorkSettings();
    return limit ?? settings.blocks.rows;
}

/** The face of a "Show all" link in a block's heading. */
export const MORE_CLASS = "work-link px-1.5 py-0.5 text-xs";

export interface BlockFrameProps<T> {
    id: BlockId;
    /** Every entry of the block; undefined while it reads. The frame shows the first `rows` until "Show all". */
    entries: readonly T[] | undefined;
    rows: number;
    entryKey: (entry: T) => string;
    renderEntry: (entry: T) => ReactNode;
    /** A link to the page that lists them all; absent: "Show all" opens the rest here. */
    more?: ReactNode;
    /** More controls at the end of the heading, shown while the block has entries ("Clear"). */
    actions?: ReactNode;
    error?: unknown;
    /** Reads the block again after a failed read: "Retry" beside the error. */
    onRetry?: () => void;
    /** What would show here, said when there is nothing. */
    empty: string;
    /** The next step from an empty block: a link or a button beside the empty text. */
    emptyAction?: ReactNode;
    /** A line under the rows: what the block counted from, a warning that a read was cut. */
    footer?: ReactNode;
    /** The count beside the heading when it is not the number of entries: "100+" when the read was cut. */
    countText?: string;
}

export function BlockFrame<T>({
    id,
    entries,
    rows,
    entryKey,
    renderEntry,
    more,
    actions,
    error,
    onRetry,
    empty,
    emptyAction,
    footer,
    countText,
}: BlockFrameProps<T>) {
    const [all, setAll] = useState(false);
    const headingId = useId();
    const failed = error !== null && error !== undefined;
    const shown = entries === undefined ? [] : all ? entries : entries.slice(0, rows);
    const has = entries !== undefined && entries.length > 0;

    return (
        <section
            id={`block-${id}`}
            className="flex min-w-0 scroll-mt-2 flex-col"
            aria-labelledby={headingId}
            data-block={id}
        >
            <div className="flex min-h-8 items-center gap-2">
                <h2 id={headingId} className="text-[0.8125rem] font-medium">
                    {BLOCK_LABEL[id]}
                </h2>
                {has && <span className="work-count">{countText ?? entries.length}</span>}
                <span className="ml-auto flex items-center gap-1">
                    {has && more === undefined && entries.length > rows && (
                        <button
                            type="button"
                            className={MORE_CLASS}
                            aria-expanded={all}
                            onClick={() => setAll((open) => !open)}
                        >
                            {all ? "Show fewer" : `Show all ${entries.length}`}
                        </button>
                    )}
                    {has && more}
                    {has && actions}
                </span>
            </div>
            <div className="border-t border-[var(--work-hairline)]">
                {/* A failed read again keeps the rows of the last one under the failure; only a first read shows it alone (Y-01). */}
                {failed && entries !== undefined && (
                    <ReadError what="This block" error={error} onRetry={onRetry} kept className="px-0" />
                )}
                {failed && entries === undefined ? (
                    <ReadError what="This block" error={error} onRetry={onRetry} />
                ) : entries === undefined ? (
                    <div className="work-rows" aria-busy="true">
                        {["62%", "44%", "71%"].map((width) => (
                            <div key={width} className="work-row px-0">
                                <Skeleton className="h-3" style={{ width }} />
                            </div>
                        ))}
                    </div>
                ) : entries.length === 0 ? (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[0.75rem] text-muted-foreground">
                        <p className="m-0">{empty}</p>
                        {emptyAction}
                    </div>
                ) : (
                    <ul className="m-0 list-none p-0">
                        {shown.map((entry) => (
                            <li key={entryKey(entry)}>{renderEntry(entry)}</li>
                        ))}
                    </ul>
                )}
                {footer}
            </div>
        </section>
    );
}

export interface BlockItem {
    ref: string;
    state: string;
    title: string;
    project: string;
}

/** One item of a block: the line of a reference (state, ref, title), then its project and an age. */
export function BlockItemRow({
    item,
    onOpenItem,
    showProject,
    when,
    whenLabel = "Changed",
}: {
    item: BlockItem;
    onOpenItem: (ref: string) => void;
    /** The block lists several projects, so each row names its own. */
    showProject: boolean;
    /** An ISO time, shown as an age at the end of the row. */
    when?: string;
    /** What the time is, before the exact time in its tooltip: "Opened", "Added", "Changed". */
    whenLabel?: string;
}) {
    return (
        <ItemLine
            itemRef={item.ref}
            known={{ state: item.state, title: item.title }}
            onOpenItem={onOpenItem}
            trailing={
                <>
                    {showProject && (
                        <span className="flex max-w-[8rem] min-w-0 flex-none">
                            <LabelChip kind="project" value={item.project} />
                        </span>
                    )}
                    {when !== undefined && (
                        <EventTime at={when} label={whenLabel} className="work-count min-w-16 text-end" />
                    )}
                </>
            }
        />
    );
}

/** One place of a block that is not an item (a project, a saved view, a search): its glyph, its link, the rest. */
export function PlaceRow({ icon, children, trailing }: { icon: ReactNode; children: ReactNode; trailing?: ReactNode }) {
    return (
        <div className="work-row group gap-2 px-0">
            <span className="work-glyph text-muted-foreground" aria-hidden="true">
                {icon}
            </span>
            {children}
            {trailing}
        </div>
    );
}

/** The class of the link inside a PlaceRow. */
export const PLACE_LINK_CLASS = "work-row-title text-start hover:underline";
