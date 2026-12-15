/**
 * The rows of the grid on the kit's row face: an item row (a grip to drag, drop, tick, inline title edit, a title
 * that is a real link, the verbs on hover), a project row on the page across projects, the quick add row and a group
 * head of the list. Each one carries `data-index`, so the window measures its real height.
 */

import { KeptLine } from "@app/work/ui/components/DraftLine";
import { isPlainClick, itemHref } from "@app/work/ui/components/ItemLink";
import { ItemPath } from "@app/work/ui/components/ItemPath";
import { pathWords } from "@app/work/ui/components/item-path";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { MarkedText } from "@app/work/ui/components/MarkedText";
import { BlockedBadge } from "@app/work/ui/components/pickers";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { ChecksChip } from "@app/work/ui/features/comments/ChecksChip";
import { snoozeDay, waitSaid } from "@app/work/ui/features/detail/waits-model";
import { type GridFeatures, groupWords, isProjectNode, kitCellOf, TypeGlyph } from "@app/work/ui/features/grid/columns";
import { useGridContext } from "@app/work/ui/features/grid/context";
import { type DropZone, type GridItem, refLabel, type Tick } from "@app/work/ui/features/grid/rows";
import { openPower } from "@app/work/ui/features/power/open";
import { useFavorites } from "@app/work/ui/features/views/pins";
import { formatDate } from "@app/work/ui/lib/dates";
import { useKeptField } from "@app/work/ui/lib/drafts";
import { stateFace, typeFace } from "@app/work/ui/lib/vocab";
import { useDraggable } from "@dnd-kit/core";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from "@genesiscz/utils/ui/components/dropdown-menu";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { WaitingRow } from "@genesiscz/utils/work/model/item";
import { ITEM_TYPES, type ItemState, type ItemType } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { Link } from "@tanstack/react-router";
import { flexRender, type Row } from "@tanstack/react-table";
import { type TaskColumn, TaskRow } from "@ui/vitrinka/domain/task-row";
import { ChevronRight, Ellipsis, GripVertical, Hourglass, Moon, Plus } from "lucide-react";
import {
    type KeyboardEvent,
    type MouseEvent,
    memo,
    type ReactNode,
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from "react";
import { toast } from "sonner";

/** How far one level of the tree steps the title in. */
const INDENT_REM = 1;

/** The kit's title face, on our own control: the title shares its slot with the tree's caret. */
const TITLE_CLASS =
    "pm-row-btn kit-task-name min-w-0 truncate rounded-[var(--r-check)] text-left [font:var(--t-ui)] font-medium no-underline outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-vk-accent";

const DROP_CLASS: Record<DropZone, string> = {
    before: "shadow-[inset_0_2px_0_0_var(--primary)]",
    after: "shadow-[inset_0_-2px_0_0_var(--primary)]",
    into: "bg-[var(--work-wash-strong)] shadow-[inset_0_0_0_1px_var(--primary)]",
};

/** The caret of a tree row: drawn at 16 px, it takes the row's height and half the gap on each side as its hit area. */
const CARET_CLASS =
    "relative flex size-4 shrink-0 items-center justify-center rounded-sm text-vk-muted-foreground after:absolute after:-inset-x-0.5 after:-inset-y-2 after:content-[''] hover:bg-[var(--work-wash-strong)] hover:text-vk-foreground";

export type RowVerb = "add-child" | "add-below" | "add-more" | "move" | "copy-link" | "unsnooze" | `type:${ItemType}`;

export interface ItemRowProps {
    row: Row<GridFeatures, GridItem>;
    /** Read from the row by the grid: the row object stays the same when only these change, and the row is memoized. */
    expanded: boolean;
    canExpand: boolean;
    /** The shown columns, so a change of the columns paints the row again. */
    columnsKey: string;
    index: number;
    mode: "tree" | "list";
    showType: boolean;
    showRef: boolean;
    showState: boolean;
    tick: Tick;
    focused: boolean;
    /** Its detail is open beside the grid. */
    current: boolean;
    editing: boolean;
    dropZone: DropZone | undefined;
    canDrag: boolean;
    /** The outline left out the rows under it: the store has more than this read holds. */
    deeper: boolean;
    measure: (el: Element | null) => void;
    onOpen: (ref: string) => void;
    onFocusRow: (index: number) => void;
    onTick: (item: GridItem, tick: Tick) => void;
    /** A press with Shift, Cmd or Ctrl outside the title link: the grid extends or toggles the selection. */
    onPick: (item: GridItem, event: MouseEvent<HTMLElement>) => void;
    onEditDone: (item: GridItem, title: string | undefined) => void;
    onDive: (ref: string) => void;
    onVerb: (item: GridItem, verb: RowVerb) => void;
}

function TitleEditor({ title, onDone }: { title: string; onDone: (title: string | undefined) => void }) {
    const done = useRef(false);
    const finish = (next: string | undefined): void => {
        if (done.current) {
            return;
        }

        done.current = true;
        onDone(next);
    };

    return (
        <input
            aria-label="Title"
            defaultValue={title}
            // The person asked to edit this title, so the field takes the focus with its words selected.
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                event.stopPropagation();

                // Enter and Escape that an input method takes to pick or drop a candidate are not the editor's.
                if (event.nativeEvent.isComposing) {
                    return;
                }

                if (event.key === "Enter") {
                    event.preventDefault();
                    finish(event.currentTarget.value);
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    finish(undefined);
                }
            }}
            onBlur={(event) => finish(event.currentTarget.value)}
            className="min-w-0 flex-1 rounded-sm border border-input bg-transparent px-1 [font:var(--t-ui)] font-medium text-vk-foreground outline-none focus-visible:border-ring"
        />
    );
}

/**
 * The ref of a row, as a button that copies it (W3-15): a double click selects nothing and opens nothing. A task under
 * its handoff in the tree shows its slot, with the whole ref as its title.
 */
function RefCell({ node, mode }: { node: OutlineNode; mode: "tree" | "list" }) {
    const label = refLabel(node, mode);

    return (
        <button
            type="button"
            className="-mx-0.5 rounded-sm px-0.5 hover:bg-[var(--work-wash)] hover:text-vk-foreground"
            title={`${node.ref}. Click to copy it.`}
            aria-label={`Copy ${node.ref}`}
            onClick={(event) => {
                event.stopPropagation();
                void copyText(node.ref, `Copied ${node.ref}`);
            }}
            onDoubleClick={(event) => event.stopPropagation()}
        >
            {label}
        </button>
    );
}

async function copyText(text: string, note: string): Promise<void> {
    try {
        await navigator.clipboard.writeText(text);
        toast(note);
    } catch (error) {
        console.debug("[work] the clipboard refused", error);
        toast.error("The browser did not allow the copy.");
    }
}

function RowVerbs({ item, onVerb }: { item: GridItem; onVerb: (item: GridItem, verb: RowVerb) => void }) {
    const [open, setOpen] = useState(false);
    const { node } = item;

    return (
        <span className="work-row-verbs ms-auto ps-2" data-open={open || undefined}>
            <button
                type="button"
                className={VERB_CLASS}
                aria-label={`Add an item under ${node.title}`}
                title="Add an item under this one"
                onClick={(event) => {
                    event.stopPropagation();
                    onVerb(item, "add-child");
                }}
            >
                <Plus className="size-3.5" />
            </button>
            <DropdownMenu open={open} onOpenChange={setOpen}>
                <DropdownMenuTrigger asChild>
                    <button
                        type="button"
                        className={VERB_CLASS}
                        aria-label={`More for ${node.title}`}
                        title="More"
                        onClick={(event) => event.stopPropagation()}
                    >
                        <Ellipsis className="size-3.5" />
                    </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => onVerb(item, "add-below")}>Add an item below</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onVerb(item, "add-child")}>Add an item under it</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onVerb(item, "add-more")}>
                        Add under it with every field…
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onSelect={() => openPower({ kind: "paste", project: node.project, parent: node.ref })}
                    >
                        Add many under it from a list…
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                        onSelect={() => openPower({ kind: "duplicate", ref: node.ref, mode: "duplicate" })}
                    >
                        Duplicate…
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onSelect={() => openPower({ kind: "duplicate", ref: node.ref, mode: "follow-up" })}
                    >
                        New follow-up…
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => openPower({ kind: "split", ref: node.ref })}>
                        Split into parts…
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => openPower({ kind: "convert", ref: node.ref })}>
                        Convert with a preview…
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => openPower({ kind: "handoff", refs: [node.ref], mode: "new" })}>
                        Hand off…
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => openPower({ kind: "snooze", ref: node.ref })}>
                        {node.waiting?.until === undefined ? "Snooze until a day…" : "Move the snooze…"}
                    </DropdownMenuItem>
                    {node.waiting?.until !== undefined && (
                        <DropdownMenuItem onSelect={() => onVerb(item, "unsnooze")}>Unsnooze now</DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    {node.via !== "member" && (
                        <DropdownMenuItem onSelect={() => onVerb(item, "move")}>
                            Move to another parent…
                        </DropdownMenuItem>
                    )}
                    <DropdownMenuSub>
                        <DropdownMenuSubTrigger>Change the type</DropdownMenuSubTrigger>
                        <DropdownMenuSubContent>
                            {ITEM_TYPES.map((type) => (
                                <DropdownMenuItem
                                    key={type}
                                    disabled={type === node.type}
                                    onSelect={() => onVerb(item, `type:${type}`)}
                                >
                                    <TypeGlyph type={type} />
                                    {typeFace(type).label}
                                </DropdownMenuItem>
                            ))}
                        </DropdownMenuSubContent>
                    </DropdownMenuSub>
                    <DropdownMenuSeparator />
                    <PinMenuItem itemRef={node.ref} />
                    <DropdownMenuItem onSelect={() => onVerb(item, "copy-link")}>Copy the link</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => window.open(itemHref(node.ref), "_blank", "noopener")}>
                        Open in a new tab
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    );
}

/**
 * The open row's type glyph is the type's editor (M1-6): a click opens the list of types, a pick changes it in place.
 * Only the open row: on the others the slot holds the selection box under the pointer, as the kit draws it.
 */
function TypeCell({ item, onVerb }: { item: GridItem; onVerb: (item: GridItem, verb: RowVerb) => void }) {
    const { node } = item;

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <button
                    type="button"
                    tabIndex={-1}
                    aria-label={`Type ${typeFace(node.type).label}, change it`}
                    title={`${typeFace(node.type).label}: change the type`}
                    className="flex items-center rounded-[var(--r-check)] hover:bg-vk-muted"
                    onClick={(event) => event.stopPropagation()}
                >
                    <TypeGlyph type={node.type} />
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" onClick={(event) => event.stopPropagation()}>
                {ITEM_TYPES.map((type) => (
                    <DropdownMenuItem
                        key={type}
                        disabled={type === node.type}
                        onSelect={() => onVerb(item, `type:${type}`)}
                    >
                        <TypeGlyph type={type} />
                        {typeFace(type).label}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** Pins the row's item to the sidebar or takes the pin away (M2-19); it mounts only while the menu is open. */
function PinMenuItem({ itemRef }: { itemRef: string }) {
    const { isPinned, toggle } = useFavorites();
    const on = isPinned("item", itemRef);

    return (
        <DropdownMenuItem onSelect={() => void toggle("item", itemRef)} data-pin-row={on ? "on" : "off"}>
            {on ? "Unpin from the sidebar" : "Pin to the sidebar"}
        </DropdownMenuItem>
    );
}

const VERB_CLASS =
    "flex size-6 items-center justify-center rounded-sm text-vk-muted-foreground hover:bg-[var(--work-wash-strong)] hover:text-vk-foreground focus-visible:outline-2 focus-visible:outline-vk-accent";

export const ItemRow = memo(function ItemRow({
    row,
    expanded,
    canExpand: expandable,
    index,
    mode,
    showType,
    showRef,
    showState,
    tick,
    focused,
    current,
    editing,
    dropZone,
    canDrag,
    deeper,
    measure,
    onOpen,
    onFocusRow,
    onTick,
    onPick,
    onEditDone,
    onDive,
    onVerb,
}: ItemRowProps) {
    const item = row.original;
    const { node } = item;
    const project = isProjectNode(node);
    const { words, seenTs, waitBadge, pathOf, allProjects } = useGridContext();
    // Where the row hangs, after its title, in the list (W-13); it gives way before the title does.
    const path = mode === "list" && pathOf !== undefined && !project ? pathOf(node) : undefined;
    // The whole path rides in the title's tooltip too, since the line after the title drops parents it has no room for.
    const where = path === undefined ? "" : pathWords(allProjects ? node.project : undefined, path);
    const own = useRef<HTMLDivElement | null>(null);
    const drag = useDraggable({ id: node.key, disabled: !canDrag || editing });
    const { setNodeRef: setDragRef } = drag;
    const rowRef = useCallback(
        (el: HTMLDivElement | null) => {
            own.current = el;
            measure(el);
            setDragRef(el);
        },
        [measure, setDragRef]
    );

    // The kit's pick is a plain checkbox; a parent with part of its rows ticked shows the mixed mark.
    useLayoutEffect(() => {
        const input = own.current?.querySelector<HTMLInputElement>(".kit-lead-pick input");

        if (input !== null && input !== undefined) {
            input.indeterminate = tick === "some";
        }
    });

    const canExpand = mode === "tree" && expandable;
    const trailing: Partial<Record<TaskColumn, ReactNode>> = {};

    for (const cell of row.getVisibleCells()) {
        const kit = kitCellOf(cell.column.id);

        if (kit !== undefined) {
            trailing[kit] = flexRender(cell.column.columnDef.cell, cell.getContext());
        }
    }

    const title = editing ? (
        <TitleEditor title={node.title} onDone={(next) => onEditDone(item, next)} />
    ) : project ? (
        <Link
            to="/p/$project"
            params={{ project: node.project }}
            className={cn(TITLE_CLASS, "text-vk-foreground")}
            title={`Open ${node.project}`}
            data-row-link=""
            data-row-index={index}
            onFocus={() => onFocusRow(index)}
        >
            {node.title}
        </Link>
    ) : (
        // A real link: Cmd-click and a middle click open the item's page in a new tab, the browser's menu copies its
        // address; a plain click opens it beside the grid.
        <a
            href={itemHref(node.ref)}
            data-task-id={node.ref}
            data-row-link=""
            data-row-index={index}
            className={cn(TITLE_CLASS, node.match ? "text-vk-foreground" : "text-vk-muted-foreground")}
            aria-current={current ? "true" : undefined}
            title={where === "" ? node.title : `${node.title}\nIn ${where}`}
            onFocus={() => onFocusRow(index)}
            onClick={(event) => {
                if (!isPlainClick(event)) {
                    return;
                }

                event.preventDefault();
                onFocusRow(index);
                onOpen(node.ref);
            }}
        >
            <MarkedText text={node.title} words={words} />
        </a>
    );

    const data: Record<`data-${string}`, string | number | undefined> = {
        "data-index": index,
        "data-key": node.key,
        "data-match": String(node.match),
        "data-drop": dropZone,
        "data-project-row": project ? "true" : undefined,
    };

    if (tick === "some") {
        // The kit shows the pick at rest only on a ticked row; a mixed parent must show its mark too.
        data["data-checked"] = "mixed";
    }

    return (
        <TaskRow
            // A project row is said by its name, not by the key of its row ("project:atlas-api", Z-06).
            task={{
                key: project ? node.project : node.ref,
                title: node.title,
                stateWord: project ? "Project" : stateFace(node.state).label,
            }}
            lead={showState || project ? false : <StateGlyph state={node.state} />}
            type={
                showType ? (
                    project ? (
                        // The project's own label, as the sidebar, the search and the filters draw it (Y-14).
                        <LabelIcon kind="project" value={node.project} />
                    ) : current ? (
                        <TypeCell item={item} onVerb={onVerb} />
                    ) : (
                        <TypeGlyph type={node.type} />
                    )
                ) : null
            }
            keyCell={showRef && !project ? <RefCell node={node} mode={mode} /> : ""}
            title={
                <span
                    className="work-title-cell flex min-w-0 flex-1 items-center gap-1"
                    style={mode === "tree" ? { paddingInlineStart: `${node.depth * INDENT_REM}rem` } : undefined}
                >
                    {canDrag && !editing ? (
                        <span
                            className="work-row-grip relative flex size-4 shrink-0 items-center justify-center text-vk-muted-foreground after:absolute after:-start-1 after:-end-0.5 after:-inset-y-2 after:content-['']"
                            aria-label={`Drag ${node.title} to another place`}
                            title="Drag to move it. Alt and an arrow move it too."
                            {...drag.attributes}
                            {...drag.listeners}
                        >
                            <GripVertical className="size-3.5" />
                        </span>
                    ) : (
                        mode === "tree" && <span aria-hidden="true" className="size-4 shrink-0" />
                    )}
                    {mode === "tree" &&
                        (canExpand ? (
                            <button
                                type="button"
                                className={CARET_CLASS}
                                aria-expanded={expanded}
                                aria-label={`${expanded ? "Collapse" : "Expand"} ${node.title}`}
                                onClick={row.getToggleExpandedHandler()}
                            >
                                <ChevronRight
                                    className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
                                />
                            </button>
                        ) : (
                            <span aria-hidden="true" className="size-4 shrink-0" />
                        ))}
                    {title}
                    {!editing && path !== undefined && (
                        // Only the room the title and its badges leave: a zero basis that grows up to the whole path.
                        <ItemPath
                            project={allProjects ? node.project : undefined}
                            steps={path}
                            className="max-w-max flex-[1_1_0] text-[0.75rem]"
                        />
                    )}
                    {!project && seenTs !== undefined && node.updatedTs > seenTs && (
                        <span
                            role="img"
                            aria-label="Changed since your last look"
                            title={`Changed ${formatDate(node.updatedTs, "relative")}, after your last look (${formatDate(seenTs, "dayTime")})`}
                            className="size-1.5 shrink-0 rounded-full bg-[var(--primary)]"
                            data-changed=""
                        />
                    )}
                    {!project && (
                        // The row's badges keep their place after the title; in a narrow title cell they shorten to
                        // their glyph (grid.module.css), so they never push the title to nothing.
                        <span className="work-row-badges flex flex-none items-center gap-1 empty:hidden">
                            <BlockedBadge
                                blockedBy={node.blockedBy}
                                outside={node.outsideBlockers}
                                itemRef={node.ref}
                            />
                            {node.waiting?.until !== undefined ? (
                                <SnoozeBadge until={node.waiting.until} state={node.state} />
                            ) : (
                                waitBadge === true && node.waiting !== undefined && <WaitBadge wait={node.waiting} />
                            )}
                            <ChecksChip checks={node.checks} />
                        </span>
                    )}
                    {deeper && (
                        <button
                            type="button"
                            className="work-count shrink-0 rounded-sm px-1 hover:bg-[var(--work-wash)] hover:text-foreground"
                            title="This read stops above them. Show only this item and what is under it."
                            onClick={() => onDive(node.ref)}
                        >
                            {node.children} below
                        </button>
                    )}
                    {project ? (
                        <span className="work-count shrink-0 ps-2">
                            {node.rollup.open} open of {node.rollup.total}
                        </span>
                    ) : (
                        !editing && <RowVerbs item={item} onVerb={onVerb} />
                    )}
                </span>
            }
            cells={trailing}
            onOpen={project ? undefined : () => onOpen(node.ref)}
            selected={current}
            focused={focused}
            checked={tick === "all"}
            select={
                project
                    ? undefined
                    : {
                          checked: tick === "all",
                          onChange: () => onTick(item, tick),
                          label: `Select ${node.title}`,
                      }
            }
            className={cn(
                !node.match && !project && "opacity-60",
                project && "font-medium",
                drag.isDragging && "opacity-40",
                dropZone && DROP_CLASS[dropZone]
            )}
            data={data}
            rowRef={rowRef}
            rowProps={{
                onClickCapture: (event: MouseEvent<HTMLDivElement>) => {
                    // A modified click on the title link is the browser's (a new tab), on a tag chip it hides the tag;
                    // anywhere else it selects.
                    const onLink =
                        event.target instanceof Element &&
                        event.target.closest("[data-row-link], [data-tag-filter]") !== null;

                    if (!onLink && !project && (event.shiftKey || event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                        onPick(item, event);
                    }
                },
            }}
        />
    );
});

export interface AddRowProps {
    index: number;
    depth: number;
    mode: "tree" | "list";
    /** Where the new item goes, said in the field's name ("Add under Level 1"). */
    label: string;
    pending: boolean;
    measure: (el: Element | null) => void;
    /** Where the typed title waits while the row is closed: the page it adds to (`add:atlas-web`). */
    draftScope: string;
    /** `onFailed` runs when the add did not happen, so the title comes back as the draft. */
    onSubmit: (title: string, type: ItemType, onFailed: () => void) => void;
    onCancel: () => void;
    /** Changes when the row moves below the item just added: the field takes the focus again and comes into view. */
    place?: string;
}

/** The quick add row: a type picker in the type slot and the title field on the title's place. */
export function AddRow({
    index,
    depth,
    mode,
    label,
    pending,
    measure,
    draftScope,
    onSubmit,
    onCancel,
    place,
}: AddRowProps) {
    const [type, setType] = useState<ItemType>("task");
    // The typed title is a draft of the page: Escape, a click away and a reload bring it back (w_4ysybhj2).
    const titleField = useKeptField(draftScope, "new-title");
    const latest = useRef(titleField);
    latest.current = titleField;
    const title = titleField.text;
    const face = typeFace(type);
    const input = useRef<HTMLInputElement>(null);

    // The row moved below the new item: the field stays open for the next one, focused and in view (W1-10, W2-53).
    useEffect(() => {
        if (place === undefined) {
            return;
        }

        input.current?.focus({ preventScroll: true });
        input.current?.closest("[data-add]")?.scrollIntoView({ block: "nearest" });
    }, [place]);

    return (
        <TaskRow
            task={{ key: "", title: "" }}
            lead={false}
            keyCell=""
            type={
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button
                            type="button"
                            aria-label={`Type ${face.label}, change it`}
                            className="flex items-center"
                        >
                            <TypeGlyph type={type} />
                        </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                        {ITEM_TYPES.map((value) => (
                            <DropdownMenuItem key={value} onSelect={() => setType(value)}>
                                <TypeGlyph type={value} />
                                {typeFace(value).label}
                            </DropdownMenuItem>
                        ))}
                    </DropdownMenuContent>
                </DropdownMenu>
            }
            title={
                <form
                    className="flex min-w-0 flex-1 items-center"
                    style={
                        mode === "tree" ? { paddingInlineStart: `calc(${depth * INDENT_REM}rem + 1.25rem)` } : undefined
                    }
                    onSubmit={(event) => {
                        event.preventDefault();
                        const words = title.trim();

                        if (words.length > 0) {
                            // The field empties for the next title; an add that fails puts the words back as the draft.
                            titleField.clear();
                            onSubmit(words, type, () => {
                                if (latest.current.text.trim() === "") {
                                    latest.current.set(words);
                                }
                            });
                        }
                    }}
                >
                    <input
                        ref={input}
                        aria-label={label}
                        // Where it lands is the row's place and indent, and the field's name and tooltip say it in words.
                        placeholder="New item title"
                        title={`${label}. Enter adds, Escape closes.`}
                        value={title}
                        // Kept enabled while the add is sent, so the focus stays here for the next title.
                        aria-busy={pending}
                        // The person pressed the add key or button, so the field takes the focus.
                        autoFocus
                        onChange={(event) => titleField.set(event.currentTarget.value)}
                        onKeyDown={(event) => {
                            event.stopPropagation();

                            if (event.key === "Escape") {
                                event.preventDefault();
                                onCancel();
                            }
                        }}
                        onBlur={() => {
                            // A move of the row (below the item just added) blurs the field for a moment: the row
                            // takes the focus back, so only a blur that lasts closes an empty field.
                            window.setTimeout(() => {
                                if (document.activeElement !== input.current && input.current?.value.trim() === "") {
                                    onCancel();
                                }
                            }, 150);
                        }}
                        className="min-w-0 flex-1 bg-transparent [font:var(--t-ui)] text-vk-foreground outline-none placeholder:text-vk-muted-foreground"
                    />
                    {titleField.kept === undefined ? (
                        <span aria-hidden="true" className="ms-2 flex-none text-vk-muted-foreground text-xs">
                            Enter adds, Esc closes
                        </span>
                    ) : (
                        <div className="ms-2 flex-none">
                            <KeptLine
                                field={{
                                    kept: titleField.kept,
                                    clear: () => {
                                        titleField.clear();
                                        input.current?.focus();
                                    },
                                }}
                                words="Not added yet: your title from"
                                discardTitle="Empty the title"
                            />
                        </div>
                    )}
                </form>
            }
            data={{ "data-index": index, "data-add": "true" }}
            rowRef={measure}
        />
    );
}

export interface GroupRowProps {
    row: Row<GridFeatures, GridItem>;
    index: number;
    /** The parent's title by ref, for the groups of the parent column. */
    titles: ReadonlyMap<string, string>;
    measure: (el: Element | null) => void;
}

/** The sum of the estimates in a group, for its head (M2-14). */
function groupHours(row: Row<GridFeatures, GridItem>): number {
    let hours = 0;

    for (const leaf of row.getLeafRows()) {
        if (!leaf.getIsGrouped()) {
            hours += leaf.original.node.estimate ?? 0;
        }
    }

    return hours;
}

/** The head of one group of the list: its name, how many rows it holds and their estimate; a press folds it. */
export function GroupRow({ row, index, titles, measure }: GroupRowProps) {
    const expanded = row.getIsExpanded();
    const label = groupWords(row.groupingColumnId ?? "", row.groupingValue, titles);
    const count = row.getLeafRows().filter((leaf) => !leaf.getIsGrouped()).length;
    const hours = groupHours(row);

    return (
        <div
            ref={measure}
            role="row"
            data-index={index}
            className="kit-row relative -mx-2 flex min-h-[var(--row-list)] items-center gap-2 px-2"
            style={{ paddingInlineStart: `calc(${row.depth * INDENT_REM}rem + 0.5rem)` }}
        >
            <button
                type="button"
                className="flex min-w-0 items-center gap-2 [font:var(--t-ui)] font-medium text-vk-foreground"
                aria-expanded={expanded}
                onClick={row.getToggleExpandedHandler()}
            >
                <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
                <span className="truncate" title={label}>
                    {label}
                </span>
            </button>
            <span className="work-count">{count}</span>
            {hours > 0 && (
                <span className="work-count" title="The estimates of the items in this group">
                    {hours} h
                </span>
            )}
        </div>
    );
}

/** Whom a row waits for, beside its title while the Waiting for column is hidden and the rows are filtered by it. */
/** A snoozed row says until when, whatever the wait badge setting: the day is why it is in the list at all. */
function SnoozeBadge({ until, state }: { until: string; state: ItemState }) {
    const { time } = useGridContext();

    return (
        <span
            className="work-count inline-flex shrink-0 items-center gap-1 rounded-sm border border-[var(--work-hairline)] px-1"
            title={`Snoozed until ${snoozeDay(until)}. It comes back to the list on that day.`}
            data-snooze-badge={until}
        >
            <Moon className="size-3 shrink-0" aria-hidden="true" />
            <span className="sr-only">Snoozed until </span>
            {/* The shared time cell: the day by the time setting, "comes back today" in its tone. */}
            <TimeCell at={until} kind="snoozedUntil" state={state} options={time} />
        </span>
    );
}

function WaitBadge({ wait }: { wait: WaitingRow }) {
    return (
        <span
            className="work-count inline-flex max-w-40 shrink-0 items-center gap-1 rounded-sm border border-[var(--work-hairline)] px-1"
            title={waitSaid(wait)}
            data-wait-badge=""
        >
            <Hourglass className="size-3 shrink-0" aria-hidden="true" />
            <span className="sr-only">Waits for </span>
            <WorkerName who={wait.who} />
        </span>
    );
}
