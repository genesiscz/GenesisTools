/**
 * The grid's own bar under the view switch: open or fold the whole tree, group the list, the row count, and the
 * columns menu (show, hide and order the columns; kept in the settings).
 */
import { COLUMN_LABEL } from "@app/work/ui/features/grid/columns";
import { FIXED_COLUMNS, type GridColumn, movedColumns, toggledColumns } from "@app/work/ui/features/grid/rows";
import { WORK_GROUPS, type WorkGroup } from "@app/work/ui/lib/search";
import { GRID_COLUMNS } from "@app/work/ui/lib/settings";
import { Checkbox } from "@genesiscz/utils/ui/components/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@genesiscz/utils/ui/components/select";
import { Button } from "@ui/arc/button/button";
import { ArrowDown, ArrowUp, ChevronsDownUp, ChevronsUpDown, Columns3 } from "lucide-react";

const GROUP_LABEL: Record<WorkGroup, string> = {
    state: "State",
    type: "Type",
    severity: "Severity",
    worker: "Worker",
    parent: "Parent",
};

/** The select's value for "no group": a Radix select item cannot have an empty value. */
const NO_GROUP = "none";

export interface GridToolbarProps {
    mode: "tree" | "list";
    count: number;
    truncated: boolean;
    group: WorkGroup | undefined;
    columns: readonly GridColumn[];
    onExpandAll: () => void;
    onCollapseAll: () => void;
    onGroupChange: (group: WorkGroup | undefined) => void;
    onColumnsChange: (columns: GridColumn[]) => void;
    onAdd: () => void;
}

function ColumnsMenu({
    columns,
    onChange,
}: {
    columns: readonly GridColumn[];
    onChange: (next: GridColumn[]) => void;
}) {
    const hidden = GRID_COLUMNS.filter((name) => !columns.includes(name));

    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" aria-label="Columns">
                    <Columns3 className="size-3.5" />
                    Columns
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-60 p-1">
                <p className="px-2 py-1 text-xs text-muted-foreground">
                    Shown columns, in order. Type, ref and title keep the row's first places.
                </p>
                <ul className="flex flex-col">
                    {[...columns, ...hidden].map((name) => {
                        const shown = columns.includes(name);
                        const at = columns.indexOf(name);
                        const id = `grid-column-${name}`;

                        return (
                            <li
                                key={name}
                                className="flex items-center gap-2 rounded-sm px-2 py-1 hover:bg-[var(--work-wash)]"
                            >
                                <Checkbox
                                    id={id}
                                    checked={shown}
                                    disabled={FIXED_COLUMNS.includes(name)}
                                    onCheckedChange={(checked) =>
                                        onChange(toggledColumns(columns, name, checked === true))
                                    }
                                />
                                <label htmlFor={id} className="flex-1 text-sm">
                                    {COLUMN_LABEL[name]}
                                </label>
                                {shown && (
                                    <>
                                        <button
                                            type="button"
                                            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30"
                                            aria-label={`Move ${COLUMN_LABEL[name]} earlier`}
                                            disabled={at === 0}
                                            onClick={() => onChange(movedColumns(columns, name, -1))}
                                        >
                                            <ArrowUp className="size-3.5" />
                                        </button>
                                        <button
                                            type="button"
                                            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30"
                                            aria-label={`Move ${COLUMN_LABEL[name]} later`}
                                            disabled={at === columns.length - 1}
                                            onClick={() => onChange(movedColumns(columns, name, 1))}
                                        >
                                            <ArrowDown className="size-3.5" />
                                        </button>
                                    </>
                                )}
                            </li>
                        );
                    })}
                </ul>
            </PopoverContent>
        </Popover>
    );
}

export function GridToolbar({
    mode,
    count,
    truncated,
    group,
    columns,
    onExpandAll,
    onCollapseAll,
    onGroupChange,
    onColumnsChange,
    onAdd,
}: GridToolbarProps) {
    return (
        <div className="flex min-h-9 flex-none items-center gap-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)]">
            {mode === "tree" ? (
                <>
                    <Button variant="ghost" size="sm" onClick={onExpandAll}>
                        <ChevronsUpDown className="size-3.5" />
                        Expand all
                    </Button>
                    <Button variant="ghost" size="sm" onClick={onCollapseAll}>
                        <ChevronsDownUp className="size-3.5" />
                        Collapse all
                    </Button>
                </>
            ) : (
                <Select
                    value={group ?? NO_GROUP}
                    onValueChange={(value) => onGroupChange(WORK_GROUPS.find((name) => name === value))}
                >
                    <SelectTrigger className="h-7 w-auto gap-1 text-xs" aria-label="Group">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NO_GROUP}>No groups</SelectItem>
                        {WORK_GROUPS.map((name) => (
                            <SelectItem key={name} value={name}>
                                Group by {GROUP_LABEL[name].toLowerCase()}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            )}
            <Button variant="ghost" size="sm" onClick={onAdd}>
                Add an item
            </Button>
            <span className="work-count ml-auto px-2" aria-live="polite">
                {count} {count === 1 ? "item" : "items"}
                {truncated ? ", cut at the read limit" : ""}
            </span>
            <ColumnsMenu columns={columns} onChange={onColumnsChange} />
        </div>
    );
}
