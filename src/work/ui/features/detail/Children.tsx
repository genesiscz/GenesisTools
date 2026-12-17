/**
 * The children of an item in the plan tree as a tree: every level below it, in the manual order, with a bar of how
 * far the work below it is. The block shows as many levels open as its Levels choice says, a row opens and folds by
 * its chevron, "Open only" hides the closed rows, and a find keeps the rows whose title or ref has the words. A row
 * moves among its siblings by drag, or by Alt and an arrow key on its handle; a new child is added below. The tasks
 * of a handoff keep their slot order, so they are listed without moves.
 */
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { ItemPicker as FindItem } from "@app/work/ui/components/pickers";
import { openPower } from "@app/work/ui/features/power/open";
import { LinkGraph } from "@app/work/ui/features/views/LinkGraph";
import { WorkCallError } from "@app/work/ui/lib/api";
import { openCreate } from "@app/work/ui/lib/create";
import { useMove, useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { type ChildLevels, useWorkSettings } from "@app/work/ui/lib/settings";
import { typeFace } from "@app/work/ui/lib/vocab";
import { formatCount } from "@genesiscz/utils/format";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_TYPES } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { Button } from "@ui/vitrinka/atoms/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@ui/vitrinka/atoms/dropdown-menu";
import { Input } from "@ui/vitrinka/atoms/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { ChevronRight, Ellipsis, GripVertical, ListPlus, X } from "lucide-react";
import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import {
    belowWords,
    type ChildRow,
    childFindOf,
    childTree,
    levelChoice,
    levelChoices,
    siblingRefs,
    type TreeNode,
    withChildFind,
} from "./children-model";
import { useKeptText } from "./drafts";
import { childMove, childTypes, type Progress, progressOf } from "./model";
import { ItemLine } from "./parts";

const DRAG_TYPE = "application/x-work-ref";
/** Every level below the item: the store's own most. */
const TREE_DEPTH = 32;
/** The outline's `depth` counts the item itself, so the levels below it are one fewer. */
const LEVELS_BELOW = TREE_DEPTH - 1;
/** From this many items below it, the block has a find. */
const FIND_FROM = 10;
/** The rows a person opened or folded by hand, per item, while the tab lives: a way back to the item finds them. */
const keptOpen = new Map<string, Record<string, boolean>>();

type Side = "before" | "after";

/**
 * Every level below one item, the closed rows and the snoozed ones too: the Children block draws its tree from it, and
 * the detail's own read lists a snoozed child as well, so the first rows and the read ones are the same set. The read
 * walks the store's whole graph, so it runs only where something hangs below the item (`hangsBelow`).
 */
export function useChildOutline(ref: string | undefined, below: boolean) {
    return useQuery({
        ...workQuery("outline", { root: ref ?? "", depth: TREE_DEPTH, closed: true, snoozed: "show" }),
        enabled: ref !== undefined && below,
    });
}

/** Whether anything hangs below the item, as its own read says: a child or a member of a handoff. */
export function hangsBelow(data: ShowResult): boolean {
    return data.children.length > 0 || (data.members?.length ?? 0) > 0;
}

export function ProgressBar({ progress, deep }: { progress: Progress; deep?: number }) {
    return (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-field="rollup">
            <div
                className="h-1 min-w-24 flex-1 overflow-hidden rounded-full bg-[var(--work-wash-strong)]"
                role="progressbar"
                aria-label="Closed below this item"
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.closed}
            >
                <div
                    className="h-full bg-[var(--work-tone-success)]"
                    style={{ width: `${Math.round(progress.share * 100)}%` }}
                />
            </div>
            {/* The heading counts the direct children; this line counts every level below, and names the levels (W-14). */}
            <span className="work-count min-w-0 shrink text-end">{belowWords(progress, deep)}</span>
        </div>
    );
}

/** The rows of the detail's own read, as the first level of a tree, until the read of every level answers. */
function shownNodes(data: ShowResult): TreeNode[] {
    const item = data.item;
    const none = { total: 0, open: 0, states: {} };
    const stored = data.children.map((child) => child.ref);
    const slots = (data.members ?? []).filter((member) => !stored.includes(member.ref));
    const below = (row: ShowResult["children"][number], via: TreeNode["via"]): TreeNode => ({
        key: `${item.id}>${row.ref}`,
        ref: row.ref,
        title: row.title,
        state: row.state,
        depth: 1,
        above: item.id,
        via,
        rollup: none,
        ...(via === "member" && row.slot !== undefined ? { slot: row.slot } : {}),
    });

    return [
        {
            key: item.id,
            ref: item.id,
            title: item.title,
            state: item.state,
            depth: 0,
            above: null,
            via: "root",
            rollup: data.rollup ?? none,
        },
        ...slots.map((member) => below(member, "member")),
        ...data.children.map((child) => below(child, "parent")),
    ];
}

interface TreeHandle {
    /** Some row has rows under it, so every row keeps the chevron's place and the titles of a level line up. */
    parents: boolean;
    /** A find is on: every found row's path is open, and a chevron folds nothing. */
    finding: boolean;
    drag: { ref: string; above: string } | null;
    over: { key: string; side: Side } | null;
    setDrag: (drag: { ref: string; above: string } | null) => void;
    setOver: (over: { key: string; side: Side } | null) => void;
    place: (row: { ref: string; above: string }, target: string, side: Side) => void;
    toggle: (row: ChildRow) => void;
    onOpenItem: (ref: string) => void;
}

/** One list of the tree. A drag that no row of it takes leaves no drop line. */
function TreeList({ rows, label, handle }: { rows: readonly ChildRow[]; label: string; handle: TreeHandle }) {
    return (
        <ul
            className="flex flex-col"
            aria-label={label}
            onDragOver={() => {
                if (handle.over !== null) {
                    handle.setOver(null);
                }
            }}
            onDragLeave={(event) => {
                const next = event.relatedTarget;

                if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
                    handle.setOver(null);
                }
            }}
        >
            {branches(rows, handle)}
        </ul>
    );
}

/** The rows of one list, each with the rows it moves between; the movable rows are counted once per list. */
function branches(rows: readonly ChildRow[], handle: TreeHandle) {
    const movers = rows.filter((row) => !row.member);
    const at = new Map(movers.map((row, index) => [row.key, index]));

    return rows.map((row) => {
        const index = at.get(row.key);
        const neighbours = {
            any: movers.length > 0,
            above: index === undefined || index === 0 ? null : movers[index - 1].ref,
            below: index === undefined || index === movers.length - 1 ? null : movers[index + 1].ref,
        };

        return <Branch key={row.key} row={row} neighbours={neighbours} handle={handle} />;
    });
}

/** A row of the tree with the rows under it. It takes the drop of a sibling: above its own line, or after its rows. */
function Branch({
    row,
    neighbours,
    handle,
}: {
    row: ChildRow;
    /** Whether the list has a movable row, and the movable rows just above and below this one. */
    neighbours: { any: boolean; above: string | null; below: string | null };
    handle: TreeHandle;
}) {
    const { drag, over } = handle;
    const takes = drag !== null && !row.member && drag.above === row.above && drag.ref !== row.ref;
    // The row's own line decides the side, so a pointer over the rows under it means "after it".
    const sideOf = (event: DragEvent<HTMLLIElement>): Side => {
        const line = (event.currentTarget.firstElementChild ?? event.currentTarget).getBoundingClientRect();
        return event.clientY < line.top + line.height / 2 ? "before" : "after";
    };

    return (
        <li
            className={cn(
                "border-y border-transparent",
                drag?.ref === row.ref && "opacity-50",
                over?.key === row.key && over.side === "before" && "border-t-[var(--primary)]",
                over?.key === row.key && over.side === "after" && "border-b-[var(--primary)]"
            )}
            data-level={row.level}
            onDragOver={(event) => {
                if (!takes) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                const side = sideOf(event);

                if (over?.key !== row.key || over.side !== side) {
                    handle.setOver({ key: row.key, side });
                }
            }}
            onDrop={(event) => {
                if (!takes || drag === null) {
                    return;
                }

                event.preventDefault();
                event.stopPropagation();
                handle.place(drag, row.ref, sideOf(event));
                handle.setOver(null);
                handle.setDrag(null);
            }}
        >
            <div className="flex items-center gap-1">
                {row.member ? (
                    neighbours.any && <span className="work-glyph" aria-hidden="true" />
                ) : (
                    <button
                        type="button"
                        draggable
                        className="work-glyph cursor-grab text-muted-foreground hover:text-foreground"
                        aria-label={`Move ${row.title} among the rows of its level. Drag it, or press Alt with the up or down arrow`}
                        onDragStart={(event) => {
                            event.dataTransfer.setData(DRAG_TYPE, row.ref);
                            event.dataTransfer.effectAllowed = "move";
                            handle.setDrag({ ref: row.ref, above: row.above });
                        }}
                        onDragEnd={() => {
                            handle.setDrag(null);
                            handle.setOver(null);
                        }}
                        onKeyDown={(event) => {
                            if (!event.altKey) {
                                return;
                            }

                            if (event.key === "ArrowUp" && neighbours.above !== null) {
                                event.preventDefault();
                                handle.place(row, neighbours.above, "before");
                            }

                            if (event.key === "ArrowDown" && neighbours.below !== null) {
                                event.preventDefault();
                                handle.place(row, neighbours.below, "after");
                            }
                        }}
                    >
                        <GripVertical className="size-3.5" />
                    </button>
                )}
                {handle.parents &&
                    (row.below > 0 ? (
                        <button
                            type="button"
                            className="work-glyph rounded text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground disabled:pointer-events-none"
                            aria-expanded={row.open}
                            aria-label={`${row.open ? "Hide" : "Show"} the ${formatCount(row.below, "item")} under ${row.title}`}
                            disabled={handle.finding}
                            onClick={() => handle.toggle(row)}
                        >
                            <ChevronRight
                                className={cn("size-3.5 motion-safe:transition-transform", row.open && "rotate-90")}
                                aria-hidden="true"
                            />
                        </button>
                    ) : (
                        <span className="work-glyph" aria-hidden="true" />
                    ))}
                <div className={cn("min-w-0 flex-1", row.path && "opacity-60")}>
                    <ItemLine
                        itemRef={row.ref}
                        known={row}
                        onOpenItem={handle.onOpenItem}
                        trailing={
                            <>
                                {row.slot !== undefined && <span className="work-ref">{row.slot}</span>}
                                {row.progress !== null && (
                                    <span className="work-count" data-field="row-progress">
                                        {row.progress.closed} of {row.progress.total} closed
                                    </span>
                                )}
                            </>
                        }
                    />
                </div>
            </div>
            {row.rows.length > 0 && <ul className="flex flex-col ps-6">{branches(row.rows, handle)}</ul>}
        </li>
    );
}

const LEVEL_LABEL: Record<ChildLevels, string> = { 1: "1", 2: "2", 3: "3", all: "All" };

export function Children({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    // An item's find, hand-opened rows and drag are its own: another item starts clean.
    return <ChildBlock key={data.item.id} data={data} onOpenItem={onOpenItem} />;
}

function ChildBlock({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const move = useMove(item.project);
    // The Levels and Open only choices are global settings (the settings page writes them there too), so the block
    // reads and writes the global pair.
    const [settings, setSettings] = useWorkSettings();
    const prefs = settings.detailChildren;
    const anyBelow = hangsBelow(data);
    const outline = useChildOutline(item.id, anyBelow);
    // A disabled query still hands out its cached read: once nothing hangs below, the read of before is not shown.
    const shape = anyBelow ? outline.data : undefined;
    const read = shape?.nodes;
    const navigate = useNavigate();
    // The find is kept in the address with the item it belongs to, so Back from an opened row and a reload bring it back.
    const keptFind = useRouterState({ select: (state) => childFindOf(state.location.search, item.id) });
    const [find, setFindNow] = useState(keptFind);
    // The finds this block wrote that the address has not shown yet: the address catches up a step late while keys
    // are typed, so only a find it shows that the block never wrote (Back, Forward) replaces the typed one.
    const sentFinds = useRef<string[]>([]);
    const setFind = (text: string): void => {
        setFindNow(text);
        sentFinds.current.push(text);
        void navigate({ to: ".", search: (prev) => withChildFind(prev, item.id, text), replace: true });
    };

    useEffect(() => {
        const at = sentFinds.current.indexOf(keptFind);

        if (at !== -1) {
            sentFinds.current = sentFinds.current.slice(at + 1);
            return;
        }

        sentFinds.current = [];
        setFindNow(keptFind);
    }, [keptFind]);
    const [opened, setOpened] = useState<Record<string, boolean>>(() => keptOpen.get(item.id) ?? {});
    const [drag, setDrag] = useState<{ ref: string; above: string } | null>(null);
    const [over, setOver] = useState<{ key: string; side: Side } | null>(null);
    const nodes = useMemo(() => read ?? shownNodes(data), [read, data]);
    // Until every level is read, a closed row cannot say whether something open hangs below it: it stays.
    const closed = prefs.closed || read === undefined;
    const tree = useMemo(
        () => childTree(nodes, { levels: prefs.levels, closed, find, opened }),
        [nodes, prefs.levels, closed, find, opened]
    );
    const stored = useMemo(() => new Set(data.children.map((child) => child.ref)), [data.children]);
    // The store lists an epic's children as its members too; only the members that are no child are a list of their own.
    const kids = tree.rows.filter((row) => !row.member || stored.has(row.ref));
    const members = tree.rows.filter((row) => row.member && !stored.has(row.ref));
    const progress = progressOf(data.rollup);
    const choices = levelChoices(tree.deep);
    const picked = levelChoice(prefs.levels, tree.deep);
    const finding = tree.found !== null;
    const below = nodes.length - 1;
    // A find stays while it has words, so a refresh that drops the count under FIND_FROM never hides a filter in place.
    const findShown = below >= FIND_FROM || find !== "";
    // The read stopped at its row limit or its depth: what it shows is part of the tree.
    const partial = shape?.truncated === true || shape?.deeper === true;
    // Until every level is read, a find looks through the direct rows only, and its count and its empty line say so.
    const scope = read === undefined ? " in the direct rows" : partial ? " in the part read" : "";
    // A move refused because the rows moved meanwhile cannot succeed again: the tree reads again, and no Retry sends it.
    const staleMove =
        move.error instanceof WorkCallError &&
        move.error.diagnostics.some((diagnostic) => diagnostic.code === "MOVE_STALE");
    const setChildren = (change: Partial<typeof prefs>): void =>
        setSettings((now) => ({ detailChildren: { ...now.detailChildren, ...change } }));

    const showLevels = (levels: ChildLevels): void => {
        // The new levels are the tree's new start: what a hand opened or folded under the old ones goes.
        keptOpen.delete(item.id);
        setOpened({});
        setChildren({ levels });
    };

    const handle: TreeHandle = {
        parents: tree.deep > 1,
        finding,
        drag,
        over,
        setDrag,
        setOver,
        place: (row, target, side) => {
            const step = childMove(siblingRefs(nodes, row.above), row.ref, target, side);

            if (step !== null) {
                // The store checks that the rows still sit under the parent this tree read; a stale tree reads again.
                move.mutate({ ...step, ifParent: row.above }, { onError: () => void outline.refetch() });
            }
        },
        toggle: (row) =>
            setOpened((before) => {
                const next = { ...before, [row.key]: !row.open };
                keptOpen.set(item.id, next);
                return next;
            }),
        onOpenItem,
    };

    return (
        <div className="flex flex-col gap-2" data-section="children">
            {progress !== null && (
                <ProgressBar progress={progress} deep={read === undefined || partial ? undefined : tree.deep} />
            )}
            {(findShown || choices.length > 0 || (progress?.closed ?? 0) > 0) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-field="tree-controls">
                    {findShown && (
                        <span className="flex min-w-40 flex-1 items-center gap-1">
                            <Input
                                size="sm"
                                className="min-w-0 flex-1"
                                value={find}
                                aria-label="Find in the items below it, by title or ref"
                                placeholder={`Find in these ${formatCount(below, "item")}`}
                                onChange={(event) => setFind(event.target.value)}
                                onKeyDown={(event) => {
                                    // Escape empties a find first; an empty field leaves the key to the panel.
                                    if (event.key === "Escape" && find !== "") {
                                        event.preventDefault();
                                        event.stopPropagation();
                                        setFind("");
                                    }
                                }}
                            />
                            {tree.found !== null && (
                                <>
                                    <span className="work-count" aria-live="polite">
                                        {tree.found} found{scope}
                                    </span>
                                    <button
                                        type="button"
                                        className="work-glyph rounded text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground"
                                        aria-label="Clear the find"
                                        onClick={() => setFind("")}
                                    >
                                        <X className="size-3.5" aria-hidden="true" />
                                    </button>
                                </>
                            )}
                        </span>
                    )}
                    {choices.length > 0 && (
                        <span className="flex items-center gap-0.5" role="group" aria-label="Levels that show open">
                            <span className="pe-1 text-xs text-muted-foreground">Levels</span>
                            {choices.map((levels) => (
                                <button
                                    key={levels}
                                    type="button"
                                    className="work-link px-1.5 py-0.5 text-xs disabled:opacity-50"
                                    aria-pressed={!finding && picked === levels}
                                    disabled={finding}
                                    title={
                                        finding
                                            ? "A find shows the found rows of every level"
                                            : levels === "all"
                                              ? `Every level (${tree.deep})`
                                              : `${formatCount(levels, "level")} open`
                                    }
                                    onClick={() => showLevels(levels)}
                                >
                                    {LEVEL_LABEL[levels]}
                                </button>
                            ))}
                        </span>
                    )}
                    {(progress?.closed ?? 0) > 0 && (
                        <span className="flex items-center gap-1">
                            {/* Until the tree below is read, a closed row cannot tell whether something open hangs
                                below it, so the filter waits for the read. */}
                            <button
                                type="button"
                                className="work-link px-1.5 py-0.5 text-xs disabled:opacity-50"
                                aria-pressed={read !== undefined && !prefs.closed}
                                disabled={read === undefined}
                                title={
                                    read === undefined
                                        ? "Open only works once the tree below the item is read"
                                        : prefs.closed
                                          ? "Hide the done and dropped items"
                                          : "Show the done and dropped items too"
                                }
                                onClick={() => setChildren({ closed: !prefs.closed })}
                            >
                                Open only
                            </button>
                            {read !== undefined && !prefs.closed && (
                                <Link
                                    to="/settings"
                                    hash="setting-detail-children-closed"
                                    className="work-link px-1 py-0.5 text-xs"
                                    title="Open only is the Closed children setting: change it in the settings"
                                >
                                    Setting
                                </Link>
                            )}
                        </span>
                    )}
                </div>
            )}
            {kids.length > 0 && <TreeList rows={kids} label="Children" handle={handle} />}
            {tree.rows.length === 0 && below > 0 && (
                <p className="m-0 text-xs text-muted-foreground" data-field="tree-empty">
                    {finding ? (
                        read === undefined ? (
                            `No title or ref of the direct rows has "${find.trim()}". The levels below them are not read yet.`
                        ) : partial ? (
                            `No title or ref in the part of the tree read here has "${find.trim()}".`
                        ) : (
                            `No title or ref below it has "${find.trim()}".`
                        )
                    ) : (
                        <>
                            Every item below it is closed.{" "}
                            <button
                                type="button"
                                className="work-link px-1.5 py-0.5 text-xs"
                                onClick={() => setChildren({ closed: true })}
                            >
                                Show closed
                            </button>
                        </>
                    )}
                </p>
            )}
            {shape?.truncated === true && (
                <p className="m-0 text-xs text-muted-foreground">
                    The tree is cut after {formatCount(below, "item")}. The project's tree view shows the rest.
                </p>
            )}
            {shape?.deeper === true && (
                <p className="m-0 text-xs text-muted-foreground">
                    The tree stops {LEVELS_BELOW} levels below the item. The items deeper down are not shown here.
                </p>
            )}
            <InlineError error={move.error} onRetry={staleMove ? undefined : retryOf(move)} typed={false} />
            <InlineError error={outline.error} verb="read" typed={false} onRetry={() => void outline.refetch()} />
            {members.length > 0 && (
                <div className="flex flex-col" data-field="members">
                    <p className="text-xs text-muted-foreground">
                        {item.type === "handoff" ? "Tasks of this handoff, in slot order" : "Members"}
                    </p>
                    <TreeList
                        rows={members}
                        label={item.type === "handoff" ? "Tasks of this handoff" : "Members"}
                        handle={handle}
                    />
                </div>
            )}
            {item.type === "epic" && (data.members ?? []).length > 1 && (
                <details className="flex flex-col gap-1" data-field="link-graph">
                    <summary className="cursor-pointer text-xs text-muted-foreground">Link graph</summary>
                    <LinkGraph
                        members={(data.members ?? []).map((member) => member.ref)}
                        titles={new Map((data.members ?? []).map((member) => [member.ref, member.title]))}
                    />
                </details>
            )}
            <AddChild parent={item.id} parentType={item.type} project={item.project} />
        </div>
    );
}

/** Existing items become children from the parent's side: each pick puts one under this item. */
/**
 * The child verbs on the right of the Children heading: items that exist already, and a More menu with the forms that
 * make one child with every field, one after this item, many from a list, or parts from its lines. The title field
 * under the list stays the one quick way to add a child.
 */
export function ChildActions({ data }: { data: ShowResult }) {
    const item = data.item;

    if (item.type === "handoff") {
        return null;
    }

    const stored = data.children.map((child) => child.ref);
    const above = data.ancestors.at(-1);

    return (
        <span className="flex items-center gap-1" data-power-children="">
            <AdoptChildren
                parent={item.id}
                project={item.project}
                taken={[item.id, ...stored, ...data.ancestors.map((row) => row.ref)]}
            />
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="ghost" aria-label="More ways to add children">
                        <Ellipsis className="size-3.5" aria-hidden="true" />
                        More
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    {/* The full create dialog, for a mouse: every field, not only a title (M1-27). */}
                    <DropdownMenuItem onSelect={() => openCreate({ project: item.project, parent: item.id })}>
                        Add a child with every field…
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onSelect={() =>
                            openCreate({
                                project: item.project,
                                after: item.id,
                                ...(above !== undefined && above.type !== "handoff" ? { parent: above.ref } : {}),
                            })
                        }
                    >
                        Add after it…
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onSelect={() => openPower({ kind: "paste", project: item.project, parent: item.id })}
                    >
                        Add many from a list…
                    </DropdownMenuItem>
                    {(item.acceptance !== undefined || item.body !== undefined) && (
                        <DropdownMenuItem onSelect={() => openPower({ kind: "split", ref: item.id })}>
                            Split its lines into parts…
                        </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    );
}

function AdoptChildren({ parent, project, taken }: { parent: string; project: string; taken: string[] }) {
    const edit = useWorkWrite("edit");
    const [open, setOpen] = useState(false);
    const [adopted, setAdopted] = useState<string[]>([]);

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                setAdopted([]);
            }}
        >
            <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" aria-expanded={open}>
                    <ListPlus className="size-3.5" aria-hidden="true" />
                    Add existing
                </Button>
            </PopoverTrigger>
            <PopoverContent className="flex w-96 flex-col gap-2 p-2" aria-label="Add existing items as children">
                {open && (
                    <>
                        <FindItem
                            project={project}
                            multi
                            label="Find items to put under this one"
                            exclude={taken.filter((ref) => !adopted.includes(ref))}
                            blockedNote="Already here or above"
                            onPick={async (ref) => {
                                // A second press takes the item out again.
                                const back = adopted.includes(ref);
                                await edit.mutateAsync({
                                    params: { ref, parent: back ? null : parent },
                                    call: { project },
                                });
                                setAdopted((list) => (back ? list.filter((other) => other !== ref) : [...list, ref]));
                            }}
                        />
                        <p className="m-0 px-1 text-xs text-muted-foreground">
                            {adopted.length === 0
                                ? "Each item you pick moves under this one at once."
                                : `${adopted.length} moved under this one. Press one again to take it out.`}
                        </p>
                    </>
                )}
            </PopoverContent>
        </Popover>
    );
}

function AddChild({ parent, parentType, project }: { parent: string; parentType: string; project: string }) {
    const add = useWorkWrite("add");
    const options = childTypes(parentType).map((type) => ({ value: type, label: typeFace(type).label }));
    // The typed title stays when the detail closes or reloads, until the child is added.
    const [title, setTitle, clearTitle] = useKeptText(parent, "child-title");
    const titleNow = useRef(title);
    titleNow.current = title;
    const [type, setType] = useState<string>(options[0]?.value ?? "task");

    return (
        <form
            className="flex flex-col gap-1"
            onSubmit={(event) => {
                event.preventDefault();

                if (title.trim().length === 0) {
                    return;
                }

                const sent = title.trim();
                add.mutate(
                    {
                        params: {
                            title: sent,
                            type: ITEM_TYPES.find((entry) => entry === type) ?? "task",
                            parent,
                        },
                        call: { project },
                    },
                    // The next title typed while this one was on its way stays.
                    {
                        onSuccess: () => {
                            if (titleNow.current.trim() === sent) {
                                clearTitle();
                            }
                        },
                    }
                );
            }}
        >
            <div className="flex items-center gap-2">
                <Input
                    size="sm"
                    className="min-w-0 flex-1"
                    value={title}
                    aria-label="Title of the new child"
                    placeholder="Add a child: its title"
                    onChange={(event) => setTitle(event.target.value)}
                />
                <Combobox
                    label="Type of the new child"
                    trigger="quiet"
                    className="w-auto flex-none"
                    value={type}
                    options={options}
                    onChange={setType}
                />
                <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    reason={
                        add.isPending
                            ? "Adding…"
                            : title.trim().length === 0
                              ? "Type the child's title first"
                              : undefined
                    }
                >
                    Add
                </Button>
            </div>
            <InlineError error={add.error} onRetry={retryOf(add)} />
        </form>
    );
}
