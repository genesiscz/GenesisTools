import { AddFilter } from "@app/work/ui/features/filters/AddFilter";
import { BulkActions } from "@app/work/ui/features/filters/BulkActions";
import { DueRange } from "@app/work/ui/features/filters/DueRange";
import { toolbarChips } from "@app/work/ui/features/filters/FilterValue";
import { useFilterFields } from "@app/work/ui/features/filters/fields";
import styles from "@app/work/ui/features/filters/filter-bar.module.css";
import {
    chipRemoval,
    clearChips,
    filterChips,
    isFilterChipId,
    parseQueryOperators,
    withOperators,
} from "@app/work/ui/features/filters/filters";
import { ItemKeys } from "@app/work/ui/features/filters/ItemKeys";
import { SavedViews } from "@app/work/ui/features/filters/SavedViews";
import { useGridOutline } from "@app/work/ui/features/grid/data";
import { ToolbarSlot } from "@app/work/ui/features/grid/GridToolbar";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { useWorkKeys } from "@app/work/ui/lib/keys";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@ui/arc/button/button";
import { FilterToolbar } from "@ui/arc/filter-toolbar/filter-toolbar";
import { SearchField } from "@ui/arc/search-field/search-field";
import { LoaderCircle } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";

export type FilterBarProps = WorkViewProps;

const QUERY_SETTLE_MS = 250;

/**
 * The filter of the workspace. Every control writes the URL through `onSearchChange`, so a filtered address opened
 * in another tab shows the same rows. It also holds the bulk bar of the selection, the view and filter keys, and the
 * keys that act on one item. The page across projects mounts it with `project === ""`: the same chips, words and
 * address parameters, read from every project (one filter bar per family of lists).
 */
export function FilterBar(props: FilterBarProps) {
    const { project, search, onSearchChange } = props;
    const queryInput = useRef<HTMLInputElement>(null);
    const { settings } = useWorkSettings();
    const { specs, underName } = useFilterFields(project, search);
    const [adding, setAdding] = useState(false);
    const [viewsOpen, setViewsOpen] = useState(false);
    const chips = filterChips(search, { under: underName });
    const allProjects = project === "";
    const rows = useGridOutline(project, search, allProjects);
    // The rows of the last search stay while the next read runs; this says so instead of showing them as the answer.
    const busy = rows.isFetching && rows.isPlaceholderData;
    const openHidden =
        search.item !== undefined &&
        rows.data !== undefined &&
        !rows.isPlaceholderData &&
        !rows.data.nodes.some((node) => node.ref === search.item && node.match);

    useWorkKeys({
        filter: () => {
            queryInput.current?.focus();
            queryInput.current?.select();
        },
        "add-filter": () => setAdding(true),
        "view-tree": () => onSearchChange({ view: "tree" }),
        "view-list": () => onSearchChange({ view: "list" }),
        // The page across projects has no board.
        ...(allProjects
            ? {}
            : {
                  "view-board": () => onSearchChange({ view: "board" }),
                  "toggle-board": () =>
                      onSearchChange({ view: (search.view ?? settings.defaultView) === "board" ? "list" : "board" }),
              }),
        "view-timeline": () => onSearchChange({ view: "timeline" }),
    });

    return (
        <div className="contents" data-e2e="work-filter-bar">
            <QueryField
                inputRef={queryInput}
                value={search.q ?? ""}
                onCommit={(text) => {
                    // "severity:critical tag:perf login" sets two filters and searches the word.
                    const { patch, rest } = parseQueryOperators(text);
                    onSearchChange({ ...withOperators(search, patch), q: rest.length === 0 ? undefined : rest });
                }}
            />
            <div className={cn(styles.filters, settings.filterLine === "line" ? styles.ownLine : styles.inlineChips)}>
                <FilterToolbar
                    label="Filters"
                    filters={toolbarChips(chips)}
                    onRemove={(id) => {
                        if (isFilterChipId(id)) {
                            // Where the setting shows closed items, the address must say "hide them".
                            const hide = id === "closed" && settings.showClosed;
                            onSearchChange(hide ? { closed: false } : chipRemoval(id));
                        }
                    }}
                    onClearAll={() => onSearchChange(clearChips())}
                >
                    <AddFilter specs={specs} open={adding} onOpenChange={setAdding} onSearchChange={onSearchChange} />
                    <DueRange search={search} onSearchChange={onSearchChange} />
                    <ToolbarSlot name="count" className={styles.count} />
                    <SavedViews
                        open={viewsOpen}
                        onOpenChange={setViewsOpen}
                        project={project}
                        search={search}
                        onSearchChange={onSearchChange}
                    />
                    {settings.filterLine === "line" && chips.length > 0 && (
                        <Button
                            variant="ghost"
                            size="sm"
                            className={styles.saveAs}
                            data-e2e="work-save-as-view"
                            onClick={() => setViewsOpen(true)}
                        >
                            Save as view
                        </Button>
                    )}
                </FilterToolbar>
            </div>
            <ToolbarSlot name="display" className={styles.display} />
            <span className={styles.status} role="status" aria-live="polite">
                {busy && (
                    <span className="flex items-center gap-1 text-muted-foreground text-xs" data-e2e="work-filter-busy">
                        <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        Updating
                    </span>
                )}
                {!busy && openHidden && (
                    <span className="flex items-center gap-1 text-muted-foreground text-xs" data-e2e="work-open-hidden">
                        The open item is hidden by this filter.
                        <button
                            type="button"
                            className="work-link px-1"
                            onClick={() => onSearchChange({ item: undefined })}
                        >
                            Close it
                        </button>
                    </span>
                )}
            </span>
            <BulkActions project={project} />
            <ItemKeys {...props} />
        </div>
    );
}

interface QueryFieldProps {
    inputRef: RefObject<HTMLInputElement | null>;
    value: string;
    onCommit: (text: string) => void;
}

/** The text query. It writes the URL once typing settles, and follows the URL when a view or the palette changes it. */
function QueryField({ inputRef, value, onCommit }: QueryFieldProps) {
    const [text, setText] = useState(value);
    const committed = useRef(value);
    const commit = useRef(onCommit);
    commit.current = onCommit;

    useEffect(() => {
        if (value !== committed.current) {
            committed.current = value;
            setText(value);
        }
    }, [value]);

    useEffect(() => {
        if (text === committed.current) {
            return;
        }

        const timer = setTimeout(() => {
            committed.current = text;
            commit.current(text);
        }, QUERY_SETTLE_MS);

        return () => clearTimeout(timer);
    }, [text]);

    return (
        <div className={styles.query}>
            <SearchField
                ref={inputRef}
                label="Search items"
                placeholder="Search, or tag:ui"
                title="Search titles and text. Narrow with words like severity:high, tag:ui or state:open."
                value={text}
                onValueChange={setText}
                data-e2e="work-filter-query"
                onKeyDown={(event) => {
                    // An input method's own Enter and Escape pick or drop a candidate.
                    if (event.nativeEvent.isComposing) {
                        return;
                    }

                    // Escape hands the keys back to the view; Enter writes the URL without the wait.
                    if (event.key === "Escape") {
                        event.currentTarget.blur();
                    } else if (event.key === "Enter" && text !== committed.current) {
                        committed.current = text;
                        commit.current(text);
                    }
                }}
            />
        </div>
    );
}
