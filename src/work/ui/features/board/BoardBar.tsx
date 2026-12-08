/**
 * The board's own row above the lanes: whether epics and features stand in the lanes, whether empty columns show,
 * and a limit of items per column. Each choice is a setting of the project (`board` in the web settings), so it
 * holds after a reload and on another screen.
 */
import { BOARD_LANES, type BoardLane } from "@app/work/ui/lib/search";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Input } from "@ui/arc/input/input";
import { Button } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { type ReactNode, useState } from "react";

export interface BoardChoices {
    showContainers: boolean;
    hideEmpty: boolean;
    wip: Record<string, number>;
}

export interface BoardBarProps {
    choices: BoardChoices;
    onChange: (next: BoardChoices) => void;
    /** Epics and features the lanes leave out now; null when the grouping keeps them anyway (by type). */
    hiddenContainers: number | null;
    /** The columns a limit can be set on, with their titles. Empty: no limit control. */
    columns: { id: string; title: string }[];
    /** The swimlanes the board shows now, and where a new choice goes (the address); absent: no lanes control. */
    lanes?: BoardLane;
    onLanesChange?: (lanes: BoardLane) => void;
    /** The copy and export menu of the cards on the board. */
    share?: ReactNode;
}

const LANE_LABEL: Record<BoardLane, string> = {
    none: "No swimlanes",
    parent: "By parent",
    worker: "By worker",
    severity: "By severity",
    project: "By project",
    tag: "By first tag",
};

/** A typed limit: a whole number above 0, else no limit. */
export function parseLimit(typed: string): number | undefined {
    const value = Number(typed.trim());
    return typed.trim() !== "" && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function BoardBar({ choices, onChange, hiddenContainers, columns, lanes, onLanesChange, share }: BoardBarProps) {
    const limits = Object.keys(choices.wip).filter((id) => columns.some((column) => column.id === id)).length;

    return (
        <div
            className="flex flex-none flex-wrap items-center gap-x-4 gap-y-1 px-[var(--work-pad-x)] pt-2 text-[0.8125rem]"
            data-board-bar=""
        >
            {lanes === undefined || onLanesChange === undefined ? null : (
                <select
                    aria-label="Swimlanes"
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                    value={lanes}
                    data-e2e="board-lanes"
                    onChange={(event) => {
                        const next = BOARD_LANES.find((lane) => lane === event.currentTarget.value);

                        if (next !== undefined) {
                            onLanesChange(next);
                        }
                    }}
                >
                    {BOARD_LANES.map((lane) => (
                        <option key={lane} value={lane}>
                            {LANE_LABEL[lane]}
                        </option>
                    ))}
                </select>
            )}
            {hiddenContainers === null ? null : (
                <Checkbox
                    label={
                        choices.showContainers || hiddenContainers === 0
                            ? "Epics and features in the lanes"
                            : `Epics and features in the lanes (${hiddenContainers} hidden)`
                    }
                    checked={choices.showContainers}
                    onCheckedChange={(on) => onChange({ ...choices, showContainers: on === true })}
                />
            )}
            <Checkbox
                label="Hide empty columns"
                checked={choices.hideEmpty}
                onCheckedChange={(on) => onChange({ ...choices, hideEmpty: on === true })}
            />
            {columns.length === 0 ? null : (
                <WipLimits choices={choices} onChange={onChange} columns={columns} count={limits} />
            )}
            {share !== undefined && <span className="ml-auto">{share}</span>}
        </div>
    );
}

function WipLimits({
    choices,
    onChange,
    columns,
    count,
}: Pick<BoardBarProps, "choices" | "onChange" | "columns"> & { count: number }) {
    const [open, setOpen] = useState(false);

    const setLimit = (id: string, typed: string): void => {
        const limit = parseLimit(typed);
        const wip = { ...choices.wip };

        if (limit === undefined) {
            delete wip[id];
        } else {
            wip[id] = limit;
        }

        onChange({ ...choices, wip });
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" aria-expanded={open} data-e2e="board-wip">
                    {count === 0 ? "Column limits" : `Column limits (${count})`}
                </Button>
            </PopoverTrigger>
            <PopoverContent className="flex w-64 flex-col gap-2 p-3" aria-label="Column limits">
                <p className="m-0 text-xs text-muted-foreground">
                    The most items a column should hold. Past it, its head turns warm. Empty: no limit.
                </p>
                {columns.map((column) => (
                    <Input
                        key={column.id}
                        label={column.title}
                        inputMode="numeric"
                        defaultValue={choices.wip[column.id] === undefined ? "" : String(choices.wip[column.id])}
                        placeholder="No limit"
                        onBlur={(event) => setLimit(column.id, event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter") {
                                setLimit(column.id, event.currentTarget.value);
                            }
                        }}
                    />
                ))}
            </PopoverContent>
        </Popover>
    );
}
