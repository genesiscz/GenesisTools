/**
 * The children of an item in the plan tree, in the manual order, with a bar of how far the work below it is. A child
 * moves by drag, or by Alt and an arrow key on its handle; a new child is added below. The tasks of a handoff keep
 * their slot order, so they are listed without moves.
 */
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { ItemPicker as FindItem } from "@app/work/ui/components/pickers";
import { openPower } from "@app/work/ui/features/power/open";
import { LinkGraph } from "@app/work/ui/features/views/LinkGraph";
import { openCreate } from "@app/work/ui/lib/create";
import { useMove, useWorkWrite } from "@app/work/ui/lib/hooks";
import { typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_TYPES } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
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
import { Ellipsis, GripVertical, ListPlus } from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { useKeptText } from "./drafts";
import { childMove, childTypes, type Progress, progressOf } from "./model";
import { ItemLine } from "./parts";

const DRAG_TYPE = "application/x-work-ref";

export function ProgressBar({ progress }: { progress: Progress }) {
    return (
        <div className="flex items-center gap-2" data-field="rollup">
            <div
                className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--work-wash-strong)]"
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
            {/* The heading counts the direct children; this line counts every item below, and says so (W-14). */}
            <span className="work-count">
                {progress.total} {progress.total === 1 ? "item" : "items"} below it, {progress.closed} closed ·{" "}
                {progress.done} done
            </span>
        </div>
    );
}

export function Children({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const move = useMove(item.project);
    const stored = data.children.map((child) => child.ref);
    const signature = stored.join(" ");
    // The order the person just made, shown until the store's answer replaces the list.
    const [moved, setMoved] = useState<string[] | null>(null);
    const [dragging, setDragging] = useState<string | null>(null);
    const [over, setOver] = useState<{ ref: string; side: "before" | "after" } | null>(null);

    // A new stored order (the signature) replaces the one shown while the move was on its way.
    useEffect(() => setMoved(null), [signature]);

    const order = moved ?? stored;
    // Drag-over redraws this on every move, so the children are looked up, not searched.
    const byRef = new Map(data.children.map((child) => [child.ref, child]));
    const rows = order.flatMap((ref) => byRef.get(ref) ?? []);
    const progress = progressOf(data.rollup);
    // The store lists an epic's children as its members too; only the members that are no child are new here.
    const members = (data.members ?? []).filter((member) => !byRef.has(member.ref));

    const place = (ref: string, target: string, side: "before" | "after"): void => {
        const step = childMove(order, ref, target, side);

        if (step === null) {
            return;
        }

        const rest = order.filter((entry) => entry !== ref);
        const at = rest.indexOf(target) + (side === "after" ? 1 : 0);
        setMoved([...rest.slice(0, at), ref, ...rest.slice(at)]);
        move.mutate(step, { onError: () => setMoved(null) });
    };

    const sideOf = (event: DragEvent<HTMLElement>): "before" | "after" => {
        const box = event.currentTarget.getBoundingClientRect();
        return event.clientY < box.top + box.height / 2 ? "before" : "after";
    };

    return (
        <div className="flex flex-col gap-2" data-section="children">
            {progress !== null && <ProgressBar progress={progress} />}
            {rows.length === 0 ? null : (
                <ul className="flex flex-col" aria-label="Children">
                    {rows.map((child, index) => (
                        <li
                            key={child.ref}
                            className={cn(
                                "flex items-center gap-1 border-y border-transparent",
                                dragging === child.ref && "opacity-50",
                                over?.ref === child.ref && over.side === "before" && "border-t-[var(--primary)]",
                                over?.ref === child.ref && over.side === "after" && "border-b-[var(--primary)]"
                            )}
                            onDragOver={(event) => {
                                if (dragging === null) {
                                    return;
                                }

                                event.preventDefault();
                                setOver({ ref: child.ref, side: sideOf(event) });
                            }}
                            onDragLeave={() => setOver(null)}
                            onDrop={(event) => {
                                event.preventDefault();
                                const ref = event.dataTransfer.getData(DRAG_TYPE) || dragging;

                                if (ref) {
                                    place(ref, child.ref, sideOf(event));
                                }

                                setOver(null);
                                setDragging(null);
                            }}
                        >
                            <button
                                type="button"
                                draggable
                                className="work-glyph cursor-grab text-muted-foreground hover:text-foreground"
                                aria-label={`Move ${child.title}. Drag it, or press Alt with the up or down arrow`}
                                onDragStart={(event) => {
                                    event.dataTransfer.setData(DRAG_TYPE, child.ref);
                                    event.dataTransfer.effectAllowed = "move";
                                    setDragging(child.ref);
                                }}
                                onDragEnd={() => {
                                    setDragging(null);
                                    setOver(null);
                                }}
                                onKeyDown={(event) => {
                                    if (!event.altKey) {
                                        return;
                                    }

                                    if (event.key === "ArrowUp" && index > 0) {
                                        event.preventDefault();
                                        place(child.ref, rows[index - 1].ref, "before");
                                    }

                                    if (event.key === "ArrowDown" && index < rows.length - 1) {
                                        event.preventDefault();
                                        place(child.ref, rows[index + 1].ref, "after");
                                    }
                                }}
                            >
                                <GripVertical className="size-3.5" />
                            </button>
                            <div className="min-w-0 flex-1">
                                <ItemLine itemRef={child.ref} known={child} onOpenItem={onOpenItem} />
                            </div>
                        </li>
                    ))}
                </ul>
            )}
            <InlineError error={move.error} onRetry={retryOf(move)} typed={false} />
            {members.length > 0 && (
                <div className="flex flex-col" data-field="members">
                    <p className="text-xs text-muted-foreground">
                        {item.type === "handoff" ? "Tasks of this handoff, in slot order" : "Members"}
                    </p>
                    {members.map((member) => (
                        <ItemLine
                            key={member.ref}
                            itemRef={member.ref}
                            known={member}
                            onOpenItem={onOpenItem}
                            trailing={
                                member.slot !== undefined ? <span className="work-ref">{member.slot}</span> : null
                            }
                        />
                    ))}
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
