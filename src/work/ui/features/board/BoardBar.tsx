/**
 * The board's own row above the lanes: one Display menu, in the shape of the grid's and the timeline's (M2-23), with
 * the swimlanes, whether epics and features stand in the lanes, whether empty columns show, what a card shows and a
 * limit of items per column. Each choice is a setting of the project (`board` and `boardCardFields` in the web
 * settings), so it holds after a reload and on another screen.
 */
import { DisplayRow } from "@app/work/ui/components/DisplayRow";
import { BOARD_LANES, type BoardLane } from "@app/work/ui/lib/search";
import { BOARD_CARD_FIELDS } from "@app/work/ui/lib/settings";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Input } from "@ui/arc/input/input";
import { Button } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { SlidersHorizontal } from "lucide-react";
import { type ReactNode, useState } from "react";

export interface BoardChoices {
    showContainers: boolean;
    hideEmpty: boolean;
    wip: Record<string, number>;
}

export type BoardCardField = (typeof BOARD_CARD_FIELDS)[number];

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
    /** The fields a card shows; absent: no card field control. */
    cardFields?: readonly BoardCardField[];
    onCardFieldsChange?: (fields: BoardCardField[]) => void;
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

const CARD_FIELD_LABEL: Record<BoardCardField, string> = {
    type: "Type",
    ref: "Ref",
    severity: "Severity",
    worker: "Worker",
    tags: "Tags",
    due: "Due",
    parent: "Parent",
    progress: "Progress",
};

/** A typed limit: a whole number above 0, else no limit. */
export function parseLimit(typed: string): number | undefined {
    const value = Number(typed.trim());
    return typed.trim() !== "" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** The fields in the order of the vocabulary, with one turned on or off. */
export function toggleCardField(
    fields: readonly BoardCardField[],
    field: BoardCardField,
    on: boolean
): BoardCardField[] {
    return BOARD_CARD_FIELDS.filter((entry) => (entry === field ? on : fields.includes(entry)));
}

export function BoardBar(props: BoardBarProps) {
    const { choices, hiddenContainers, columns, lanes, share } = props;
    const [open, setOpen] = useState(false);
    /** The line about hidden epics opened the menu: its switch takes the focus and is marked. */
    const [focus, setFocus] = useState<"containers" | undefined>();
    const limits = Object.keys(choices.wip).filter((id) => columns.some((column) => column.id === id)).length;
    const changed = [
        lanes !== undefined && lanes !== "none" ? LANE_LABEL[lanes].toLowerCase() : undefined,
        choices.showContainers ? "epics in the lanes" : undefined,
        choices.hideEmpty ? "empty columns hidden" : undefined,
        limits > 0 ? (limits === 1 ? "1 limit" : `${limits} limits`) : undefined,
    ].filter((word) => word !== undefined);

    return (
        <div
            className="flex flex-none flex-wrap items-center gap-x-4 gap-y-1 px-[var(--work-pad-x)] pt-2 text-[0.8125rem]"
            data-board-bar=""
        >
            <Popover
                open={open}
                onOpenChange={(next) => {
                    setOpen(next);

                    if (!next) {
                        setFocus(undefined);
                    }
                }}
            >
                <PopoverTrigger asChild>
                    <Button variant="ghost" size="sm" aria-label="Display" data-e2e="board-display">
                        <SlidersHorizontal className="size-3.5" />
                        Display
                    </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-80 p-3">
                    <BoardDisplay {...props} focus={focus} />
                </PopoverContent>
            </Popover>
            {changed.length > 0 && <span className="work-count">{changed.join(", ")}</span>}
            {!choices.showContainers && hiddenContainers !== null && hiddenContainers > 0 && (
                // The line names a switch, so it opens it (W-04).
                <button
                    type="button"
                    className="work-count rounded-sm px-1 hover:bg-[var(--work-wash)] hover:text-foreground"
                    title="Open the Display menu at the switch that shows them"
                    data-e2e="board-hidden-containers"
                    onClick={() => {
                        setFocus("containers");
                        setOpen(true);
                    }}
                >
                    {hiddenContainers === 1 ? "1 epic or feature" : `${hiddenContainers} epics and features`} not in the
                    lanes
                </button>
            )}
            {share !== undefined && <span className="ml-auto">{share}</span>}
        </div>
    );
}

/** The board's choices as rows: the Display menu holds them, and the Settings page shows them in place. */
export function BoardDisplay({
    choices,
    onChange,
    hiddenContainers,
    columns,
    lanes,
    onLanesChange,
    cardFields,
    onCardFieldsChange,
    focus,
}: BoardBarProps & { focus?: "containers" }) {
    return (
        <div className="grid gap-3">
            {lanes === undefined || onLanesChange === undefined ? null : (
                <DisplayRow label="Swimlanes" detail="One band of lanes per parent, worker, severity, project or tag.">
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
                </DisplayRow>
            )}
            {hiddenContainers === null ? null : (
                <DisplaySwitch
                    label={
                        choices.showContainers || hiddenContainers === 0
                            ? "Epics and features in the lanes"
                            : `Epics and features in the lanes (${hiddenContainers} hidden)`
                    }
                    detail="One that holds other work groups it, so the state lanes leave it out at first. One with nothing under it is work and always stands in its lane."
                    checked={choices.showContainers}
                    onChange={(on) => onChange({ ...choices, showContainers: on })}
                    focused={focus === "containers"}
                />
            )}
            <DisplaySwitch
                label="Hide empty columns"
                detail="A state with no card takes no room."
                checked={choices.hideEmpty}
                onChange={(on) => onChange({ ...choices, hideEmpty: on })}
            />
            {cardFields === undefined || onCardFieldsChange === undefined ? null : (
                <DisplayRow label="Card fields" detail="What a card shows under its title.">
                    <span className="flex flex-wrap gap-1" role="group" aria-label="Card fields">
                        {BOARD_CARD_FIELDS.map((field) => {
                            const on = cardFields.includes(field);
                            return (
                                <button
                                    key={field}
                                    type="button"
                                    aria-pressed={on}
                                    className={
                                        on
                                            ? "rounded-full border border-[var(--primary)] px-2 py-0.5 text-xs text-foreground"
                                            : "rounded-full border border-[var(--work-hairline)] px-2 py-0.5 text-xs text-muted-foreground"
                                    }
                                    onClick={() => onCardFieldsChange(toggleCardField(cardFields, field, !on))}
                                >
                                    {CARD_FIELD_LABEL[field]}
                                </button>
                            );
                        })}
                    </span>
                </DisplayRow>
            )}
            {columns.length === 0 ? null : <WipLimits choices={choices} onChange={onChange} columns={columns} />}
        </div>
    );
}

function DisplaySwitch({
    label,
    detail,
    checked,
    onChange,
    focused = false,
}: {
    label: string;
    detail: string;
    checked: boolean;
    onChange: (on: boolean) => void;
    /** A line elsewhere opened the menu for this switch: it takes the focus and its row is marked. */
    focused?: boolean;
}) {
    return (
        <label
            className={
                focused
                    ? "-m-1.5 flex items-start gap-3 rounded-md bg-[var(--work-wash-strong)] p-1.5 text-sm"
                    : "flex items-start gap-3 text-sm"
            }
        >
            <span className="flex-1">
                <span className="block font-medium">{label}</span>
                <span className="block text-xs text-muted-foreground">{detail}</span>
            </span>
            <Switch aria-label={label} checked={checked} onCheckedChange={onChange} autoFocus={focused} />
        </label>
    );
}

function WipLimits({ choices, onChange, columns }: Pick<BoardBarProps, "choices" | "onChange" | "columns">) {
    const [open, setOpen] = useState(false);
    const count = Object.keys(choices.wip).filter((id) => columns.some((column) => column.id === id)).length;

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
        <div className="grid gap-1.5 text-sm">
            <button
                type="button"
                className="flex items-start gap-3 text-left"
                aria-expanded={open}
                data-e2e="board-wip"
                onClick={() => setOpen((was) => !was)}
            >
                <span className="flex-1">
                    <span className="block font-medium">
                        {count === 0 ? "Column limits" : `Column limits (${count})`}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                        The most items a column should hold. Past it, its head turns warm. Empty: no limit.
                    </span>
                </span>
                <span className="text-xs text-muted-foreground">{open ? "Hide" : "Set"}</span>
            </button>
            {open && (
                <div className="grid grid-cols-2 gap-2" aria-label="Column limits">
                    {columns.map((column) => (
                        <Input
                            key={column.id}
                            label={column.title}
                            inputMode="numeric"
                            defaultValue={choices.wip[column.id] === undefined ? "" : String(choices.wip[column.id])}
                            placeholder="No limit"
                            onBlur={(event) => setLimit(column.id, event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                                    setLimit(column.id, event.currentTarget.value);
                                }
                            }}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}
