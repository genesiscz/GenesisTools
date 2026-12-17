/**
 * The references of an item: its place in the tree, and its links by kind (add one of the kinds a person links by hand,
 * remove one, open the other end).
 */
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { useItem, useWorkWrite } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { LINK_KINDS, type LinkKind } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import type { ItemRow } from "@genesiscz/utils/work/row";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { ChevronRight, Link2, X } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { ItemPicker } from "./ItemPicker";
import { groupRefs, LINK_KIND_LABEL, type RefLine } from "./model";
import { Hint, ItemLine } from "./parts";

/** "Blocked by" writes a blocks link from the other item to this one, so the blocked item can name its blocker (W2-27). */
type AddKind = LinkKind | "blocked-by";

const KIND_OPTIONS: { value: AddKind; label: string }[] = [
    ...LINK_KINDS.map((kind) => ({ value: kind, label: LINK_KIND_LABEL[kind] })),
    { value: "blocked-by", label: "Blocked by" },
];

function countWords(count: number): string {
    return count === 1 ? "1 child" : `${count} children`;
}

/** One step a level deeper per row: the path, then the item's children. */
const STEP_REM = 1.25;

/** A step of the path as the rows know it. */
type PlaceRowData = Pick<ItemRow, "ref" | "title" | "state">;

/**
 * The rows that hang directly under an item of the path: its children, or, for a handoff, its tasks (the path goes
 * through the one that holds the next step). Undefined while its read loads.
 */
function familyOf(read: ShowResult | undefined, next: string): ItemRow[] | undefined {
    if (read === undefined) {
        return undefined;
    }

    if (read.children.some((row) => row.ref === next)) {
        return read.children;
    }

    const members = read.members ?? [];
    return members.some((row) => row.ref === next) ? members : read.children;
}

/** How many rows hang under a step, beside its title; the same set as the rows it opens. */
function Count({ count }: { count: number | undefined }) {
    if (count === undefined || count === 0) {
        return null;
    }

    return (
        <span className="work-count" title={countWords(count)}>
            {count}
            <span className="sr-only"> {count === 1 ? "child" : "children"}</span>
        </span>
    );
}

/** A row of the place: the item as the detail's other rows draw it (a real link, its name first), a step deeper. */
function PlaceRow({
    row,
    depth,
    count,
    lead,
    current = false,
    onOpenItem,
}: {
    row: PlaceRowData;
    depth: number;
    count?: number;
    /** The fold control, or nothing (a row with nothing under it keeps the room so the titles line up). */
    lead?: ReactNode;
    current?: boolean;
    onOpenItem: (ref: string) => void;
}) {
    return (
        <div className="flex min-w-0 items-center gap-1" style={{ paddingInlineStart: `${depth * STEP_REM}rem` }}>
            {lead ?? <span className="work-glyph" aria-hidden="true" />}
            <div className="min-w-0 flex-1">
                <ItemLine
                    itemRef={row.ref}
                    known={row}
                    current={current}
                    onOpenItem={onOpenItem}
                    trailing={<Count count={count} />}
                />
            </div>
        </div>
    );
}

/** A step of the path that opens its rows: a chevron with words for a screen reader. */
function FoldButton({ open, words, onToggle }: { open: boolean; words: string; onToggle: () => void }) {
    return (
        <button
            type="button"
            className="work-glyph rounded text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground"
            aria-expanded={open}
            aria-label={words}
            title={words}
            onClick={onToggle}
        >
            <ChevronRight
                className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")}
                aria-hidden="true"
            />
        </button>
    );
}

/**
 * The item itself, marked, with its children folded behind their count: the chevron opens them in place, one row
 * each. The Children section keeps the full rows with their progress, order and actions.
 */
function CurrentStep({
    data,
    depth,
    onOpenItem,
}: {
    data: ShowResult;
    depth: number;
    onOpenItem: (ref: string) => void;
}) {
    const item = data.item;
    const [open, setOpen] = useState(false);
    const count = data.children.length;

    return (
        <li>
            <PlaceRow
                row={{ ref: item.id, title: item.title, state: item.state }}
                depth={depth}
                count={count}
                current
                onOpenItem={onOpenItem}
                lead={
                    count > 0 ? (
                        <FoldButton
                            open={open}
                            words={`${open ? "Fold" : "Show"} the ${countWords(count)} of ${item.title}`}
                            onToggle={() => setOpen(!open)}
                        />
                    ) : undefined
                }
            />
            {open && count > 0 && (
                <ul>
                    {data.children.map((row) => (
                        <li key={row.ref}>
                            <PlaceRow row={row} depth={depth + 1} onOpenItem={onOpenItem} />
                        </li>
                    ))}
                </ul>
            )}
        </li>
    );
}

/**
 * One item of the path above: its own read gives the count of its children (all of them, not only the one on the
 * path) and the rows a press shows. Under it the path goes on; its other children wait behind a control that names
 * how many, so the count beside it and the rows under it are one set.
 */
function PathStep({
    path,
    at,
    data,
    onOpenItem,
}: {
    path: PlaceRowData[];
    at: number;
    data: ShowResult;
    onOpenItem: (ref: string) => void;
}) {
    const step = path[at];
    const next = path[at + 1];
    const read = useItem(step.ref);
    const [all, setAll] = useState(false);
    const family = familyOf(read.data, next.ref);
    const others = family === undefined ? 0 : family.filter((row) => row.ref !== next.ref).length;
    const onPath =
        at + 1 === path.length - 1 ? (
            <CurrentStep data={data} depth={at + 1} onOpenItem={onOpenItem} />
        ) : (
            <PathStep path={path} at={at + 1} data={data} onOpenItem={onOpenItem} />
        );

    return (
        <li>
            <PlaceRow
                row={step}
                depth={at}
                count={family?.length}
                onOpenItem={onOpenItem}
                lead={
                    others > 0 ? (
                        <FoldButton
                            open={all}
                            words={
                                all
                                    ? `Show only the path under ${step.title}`
                                    : `Show all ${countWords(family?.length ?? 0)} of ${step.title}`
                            }
                            onToggle={() => setAll(!all)}
                        />
                    ) : undefined
                }
            />
            <ul>
                {all && family !== undefined
                    ? family.map((row) =>
                          row.ref === next.ref ? (
                              <Fragment key={row.ref}>{onPath}</Fragment>
                          ) : (
                              <li key={row.ref}>
                                  <PlaceRow row={row} depth={at + 1} onOpenItem={onOpenItem} />
                              </li>
                          )
                      )
                    : onPath}
                {!all && others > 0 && (
                    <li style={{ paddingInlineStart: `${(at + 1) * STEP_REM}rem` }}>
                        <button
                            type="button"
                            className="work-link ms-13 text-start text-xs"
                            onClick={() => setAll(true)}
                        >
                            {others === 1 ? "1 more child" : `${others} more children`} of {step.title}
                        </button>
                    </li>
                )}
            </ul>
        </li>
    );
}

/**
 * The item's place in the tree: the path above it, a level deeper each, the item itself marked, and its children
 * folded behind their count. Every row is a link to its item (a Cmd-click opens it in a new tab), named first with
 * its ref quiet after it, and every count counts the rows it opens (V-07).
 */
function PlaceTree({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const path: PlaceRowData[] = [
        ...data.ancestors.map((row) => ({ ref: row.ref, title: row.title, state: row.state })),
        { ref: item.id, title: item.title, state: item.state },
    ];

    if (data.ancestors.length === 0 && data.children.length === 0) {
        return null;
    }

    return (
        <div className="flex flex-col" data-refs="tree">
            <p className="text-xs text-muted-foreground">In the tree</p>
            <ul aria-label={`Where ${item.title} sits in the tree`}>
                {path.length === 1 ? (
                    <CurrentStep data={data} depth={0} onOpenItem={onOpenItem} />
                ) : (
                    <PathStep path={path} at={0} data={data} onOpenItem={onOpenItem} />
                )}
            </ul>
        </div>
    );
}

export function References({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const groups = groupRefs(data.refs);
    const link = useWorkWrite("link");
    const unlink = useWorkWrite("unlink");
    const [kind, setKind] = useState<AddKind>("related");

    const remove = (line: RefLine): void => {
        if (line.linkKind === undefined) {
            return;
        }

        unlink.mutate({
            params: { ref: line.from, kind: line.linkKind, to: line.to },
            call: { project: item.project },
        });
    };

    return (
        <div className="flex flex-col gap-3" data-section="refs">
            <PlaceTree key={item.id} data={data} onOpenItem={onOpenItem} />
            {groups.length === 0
                ? null
                : groups.map((group) => (
                      <div key={group.key} className="flex flex-col" data-refs={group.key}>
                          <p className="text-xs text-muted-foreground">{group.label}</p>
                          {group.lines.map((line) => (
                              <ItemLine
                                  key={`${line.from}>${line.kind}>${line.to}`}
                                  itemRef={line.other}
                                  onOpenItem={onOpenItem}
                                  trailing={
                                      <>
                                          {line.slot !== undefined && <span className="work-ref">{line.slot}</span>}
                                          {line.linkKind !== undefined && (
                                              <IconButton
                                                  size="sm"
                                                  aria-label={`Remove the link to ${line.other}`}
                                                  icon={<X className="size-3.5" />}
                                                  reason={unlink.isPending ? "Removing…" : undefined}
                                                  onClick={() => remove(line)}
                                              />
                                          )}
                                      </>
                                  }
                              />
                          ))}
                      </div>
                  ))}
            <InlineError error={unlink.error} onRetry={retryOf(unlink)} typed={false} />
            {groups.length === 0 && <Hint>No links to other items yet.</Hint>}
            <div className="flex flex-wrap items-center gap-2">
                <Combobox
                    label="Kind of the new link"
                    trigger="quiet"
                    className="w-auto flex-none"
                    value={kind}
                    options={KIND_OPTIONS}
                    onChange={(next) => setKind(KIND_OPTIONS.find((entry) => entry.value === next)?.value ?? "related")}
                />
                <ItemPicker
                    label="Link to an item"
                    trigger={
                        <Button size="sm" variant="ghost">
                            <Link2 className="size-3.5" aria-hidden="true" />
                            Link an item
                        </Button>
                    }
                    blocked={new Set([item.id])}
                    blockedNote="This item"
                    onPick={(to) =>
                        link.mutateAsync({
                            params:
                                kind === "blocked-by"
                                    ? { ref: to, kind: "blocks", to: item.id }
                                    : { ref: item.id, kind, to },
                            call: { project: item.project },
                        })
                    }
                />
            </div>
            <InlineError error={link.error} onRetry={retryOf(link)} typed={false} />
        </div>
    );
}
