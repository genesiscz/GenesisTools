import { BulkActions } from "@app/work/ui/features/filters/BulkActions";
import { DueRange } from "@app/work/ui/features/filters/DueRange";
import { useFilterFields } from "@app/work/ui/features/filters/fields";
import styles from "@app/work/ui/features/filters/filter-bar.module.css";
import { chipRemoval, clearChips, filterChips, isFilterChipId } from "@app/work/ui/features/filters/filters";
import { SavedViews } from "@app/work/ui/features/filters/SavedViews";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { useWorkKeys } from "@app/work/ui/lib/keys";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { FilterToolbar } from "@ui/arc/filter-toolbar/filter-toolbar";
import { SearchField } from "@ui/arc/search-field/search-field";
import { type RefObject, useEffect, useRef, useState } from "react";

export type FilterBarProps = WorkViewProps;

const QUERY_SETTLE_MS = 250;

/**
 * The filter of the workspace. Every control writes the URL through `onSearchChange`, so a filtered address opened
 * in another tab shows the same rows. It also holds the bulk bar of the selection and the view and filter keys.
 */
export function FilterBar({ project, search, onSearchChange }: FilterBarProps) {
    const queryInput = useRef<HTMLInputElement>(null);
    const { settings } = useWorkSettings();
    const { specs, underName } = useFilterFields(project, search);
    const chips = filterChips(search, { under: underName });

    useWorkKeys({
        filter: () => {
            queryInput.current?.focus();
            queryInput.current?.select();
        },
        "view-tree": () => onSearchChange({ view: "tree" }),
        "view-list": () => onSearchChange({ view: "list" }),
        "view-board": () => onSearchChange({ view: "board" }),
        "view-timeline": () => onSearchChange({ view: "timeline" }),
    });

    return (
        <div className="contents" data-e2e="work-filter-bar">
            <QueryField
                inputRef={queryInput}
                value={search.q ?? ""}
                onCommit={(text) => onSearchChange({ q: text.length === 0 ? undefined : text })}
            />
            <div className={styles.filters}>
                <FilterToolbar
                    label="Filters"
                    filters={chips}
                    onRemove={(id) => {
                        if (isFilterChipId(id)) {
                            // Where the setting shows closed items, the address must say "hide them".
                            const hide = id === "closed" && settings.showClosed;
                            onSearchChange(hide ? { closed: false } : chipRemoval(id));
                        }
                    }}
                    onClearAll={() => onSearchChange(clearChips())}
                    addFilter={{
                        fields: specs.map((entry) => entry.field),
                        onAdd: (chip, field) => {
                            const entry = specs.find((candidate) => candidate.field.id === field.id);
                            const option = entry?.options.find((candidate) => candidate.label === chip.value);

                            if (entry !== undefined && option !== undefined) {
                                onSearchChange(entry.apply(option.value));
                            }
                        },
                    }}
                >
                    <DueRange search={search} onSearchChange={onSearchChange} />
                    <SavedViews project={project} search={search} onSearchChange={onSearchChange} />
                </FilterToolbar>
            </div>
            <BulkActions project={project} />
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
                placeholder="Search"
                value={text}
                onValueChange={setText}
                data-e2e="work-filter-query"
                onKeyDown={(event) => {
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
