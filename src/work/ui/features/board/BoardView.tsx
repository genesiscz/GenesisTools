/**
 * The board: one column per state (or type, severity, worker), swimlanes by top-level parent, cards in the store's
 * manual order. A drop between two state columns is the store's verb, never a field write; a drop inside a column
 * ranks. Before a verb runs, a dry run asks the store, so a move it refuses shows the store's own words and the
 * card stays where it was.
 */

import { type UndoAction, UndoToast, type UndoToastHandle } from "@app/work/ui/arc-pro/undo-toast/undo-toast";
import { ErrorNote } from "@app/work/ui/components/notes";
import { CreateAction } from "@app/work/ui/features/create";
import { WorkCallError, type WorkInput } from "@app/work/ui/lib/api";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { type CreatePrefill, openCreate } from "@app/work/ui/lib/create";
import { type StateVerb, useOutline, useStateVerb, useWorkWrite, type WorkOk, writeWork } from "@app/work/ui/lib/hooks";
import { moveInOutline, patchOutline } from "@app/work/ui/lib/outline";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { severityFace, stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { ITEM_TYPES, type ItemType, SEVERITIES, type Severity } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useQueryClient } from "@tanstack/react-query";
import { IconButton } from "@ui/vitrinka/atoms/button";
import {
    Kanban,
    type KanbanBand,
    type KanbanLane,
    type KanbanMove,
    KanbanSkeleton,
} from "@ui/vitrinka/collection/kanban";
import { EmptyState } from "@ui/vitrinka/layout/empty-state";
import { CircleAlert, LayoutGrid, Plus, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BoardCardGhost, BoardCardView } from "./BoardCard";
import {
    asksText,
    type BoardCard,
    type BoardGroup,
    boardGroupOf,
    buildBoard,
    changedNothing,
    NO_VALUE,
    rankForSlot,
    stateVerbFor,
    storeSlot,
    withRank,
} from "./board-model";
import { type VerbAsk, VerbDialog } from "./VerbDialog";

export type BoardViewProps = WorkViewProps;

const itemId = (card: BoardCard): string => card.node.ref;
const itemLabel = (card: BoardCard): string => `${card.node.ref} ${card.node.title}`;

/** The lead dot of a state column: hollow for work that has not started, filled once it moved. */
const STATE_DOT: Partial<Record<string, string>> = {
    spotted: "var(--color-state-backlog)",
    open: "var(--color-state-todo)",
    active: "var(--work-tone-progress)",
    fixed: "var(--work-tone-info)",
    done: "var(--work-tone-success)",
    dropped: "var(--muted-foreground)",
    reopened: "var(--work-tone-warn)",
};

const COLUMN_TITLE: Record<BoardGroup, (id: string) => string> = {
    state: (id) => stateFace(id).label,
    type: (id) => typeFace(id).label,
    severity: (id) => severityFace(id === NO_VALUE ? undefined : id)?.label ?? "Not judged",
    worker: (id) => (id === NO_VALUE ? "Nobody" : id),
};

/** The words a verb's dry run carries: the store checks the move, not the words, and writes nothing. */
const DRY_TEXT = "A dry run of the board";
const UNDO_WHY = "Undo of a drop on the board.";
const QUIET_DROP_WHY = "Dropped on the board while confirm before a drop is off.";
const DROP_ACTIONS: Record<string, UndoAction> = { drop: { label: "Drop", done: "dropped" } };
const ITEM_NOUN = ["item", "items"] as const;

const PARAMS: { [V in StateVerb]: (ref: string, text: string, commits?: string[]) => WorkInput<V> } = {
    accept: (ref) => ({ refs: [ref] }),
    claim: (ref) => ({ ref }),
    release: (ref) => ({ ref }),
    finish: (ref, text, commits) =>
        commits === undefined || commits.length === 0 ? { ref, proof: text } : { ref, proof: text, commits },
    confirm: (ref) => ({ refs: [ref] }),
    drop: (ref, text) => ({ refs: [ref], why: text }),
    reopen: (ref, text) => ({ ref, why: text }),
};

type VerbRunners = { [V in StateVerb]: (params: WorkInput<V>) => Promise<WorkOk<V>> };

/** A write the store took and changed nothing with, or a move that has no verb: the board refuses it in place. */
class BoardRefusal extends Error {
    constructor(readonly lines: string[]) {
        super(lines.join(" "));
    }
}

function linesOf(error: unknown): string[] {
    if (error instanceof BoardRefusal) {
        return error.lines;
    }

    if (error instanceof WorkCallError) {
        return error.diagnostics.map((diagnostic) => diagnostic.message);
    }

    return [error instanceof Error ? error.message : String(error)];
}

function isItemType(value: string): value is ItemType {
    return (ITEM_TYPES as readonly string[]).includes(value);
}

function isSeverity(value: string): value is Severity {
    return (SEVERITIES as readonly string[]).includes(value);
}

/** The item's own parent, sent again with a rank move so the move only changes the order. */
function parentOf(node: OutlineNode): string | null {
    return node.via === "member" ? (node.parent ?? null) : node.above;
}

/** The URL narrows the items beyond the item the board is opened under. */
function isFiltered(search: WorkSearch): boolean {
    return [
        search.state,
        search.type,
        search.severity,
        search.tag,
        search.worker,
        search.for,
        search.q,
        search.dueFrom,
        search.dueTo,
    ].some((value) => value !== undefined);
}

/** What a column's + fills in: the column's own value (a type, a severity, the Active state). Undefined: no +. */
function columnPrefill(
    group: BoardGroup,
    id: string,
    project: string,
    under: string | undefined
): CreatePrefill | undefined {
    const place: CreatePrefill = { project, parent: under };

    switch (group) {
        case "state":
            return id === "open" ? place : id === "active" ? { ...place, state: "active" } : undefined;
        case "type":
            return isItemType(id) ? { ...place, type: id } : undefined;
        case "severity":
            return id === NO_VALUE ? place : isSeverity(id) ? { ...place, severity: id } : undefined;
        case "worker":
            return id === NO_VALUE ? place : undefined;
    }
}

function LaneAdd({ title, prefill }: { title: string; prefill: CreatePrefill }) {
    return (
        <IconButton
            aria-label={`New item in ${title}`}
            tip={`New item in ${title}`}
            icon={<Plus />}
            size="sm"
            data-e2e="work-lane-add"
            onClick={() => openCreate(prefill)}
        />
    );
}

function localDay(): string {
    return new Intl.DateTimeFormat("sv-SE").format(new Date());
}

interface Slot {
    above?: OutlineNode;
    below?: OutlineNode;
}

interface PendingAsk extends VerbAsk {
    node: OutlineNode;
    slot: Slot;
}

interface Refusal {
    ref: string;
    lines: string[];
}

export function BoardView({ project, search, onSearchChange, onOpenItem }: BoardViewProps) {
    const outline = useOutline(project, search);
    const { settings } = useWorkSettings();
    const client = useQueryClient();
    const group = boardGroupOf(search.group);
    const lanes = search.lanes ?? (search.group === "parent" ? "parent" : "none");
    const board = useMemo(
        () => (outline.data === undefined ? null : buildBoard(outline.data, { group, lanes, root: search.under })),
        [outline.data, group, lanes, search.under]
    );
    const today = useMemo(localDay, []);
    const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
    const [refusal, setRefusal] = useState<Refusal | null>(null);
    const [ask, setAsk] = useState<PendingAsk | null>(null);
    const [askBusy, setAskBusy] = useState(false);
    const [askError, setAskError] = useState<string | null>(null);
    const [dropped, setDropped] = useState<OutlineNode[]>([]);
    const undo = useRef<UndoToastHandle>(null);
    const undoNext = useRef<string | null>(null);

    const accept = useStateVerb("accept", project);
    const claim = useStateVerb("claim", project);
    const release = useStateVerb("release", project);
    const finish = useStateVerb("finish", project);
    const confirm = useStateVerb("confirm", project);
    const drop = useStateVerb("drop", project);
    const reopen = useStateVerb("reopen", project);
    const move = useWorkWrite("move");
    const editItem = useWorkWrite("edit");

    const run: VerbRunners = {
        accept: (params) => accept.mutateAsync({ params }),
        claim: (params) => claim.mutateAsync({ params }),
        release: (params) => release.mutateAsync({ params }),
        finish: (params) => finish.mutateAsync({ params }),
        confirm: (params) => confirm.mutateAsync({ params }),
        drop: (params) => drop.mutateAsync({ params }),
        reopen: (params) => reopen.mutateAsync({ params }),
    };

    function runVerb<V extends StateVerb>(verb: V, ref: string, text: string, commits?: string[]): Promise<WorkOk<V>> {
        return run[verb](PARAMS[verb](ref, text, commits));
    }

    /** Asks the store whether the verb would change the item, without writing. A no-op is a refusal. */
    async function dryRun<V extends StateVerb>(verb: V, node: OutlineNode): Promise<void> {
        const reply = await writeWork(client, verb, {
            params: PARAMS[verb](node.ref, DRY_TEXT),
            call: { project, dryRun: true },
        });

        if (changedNothing(reply)) {
            throw new BoardRefusal(
                nothingChanged(
                    verb,
                    node,
                    reply.diagnostics.map((diagnostic) => diagnostic.message)
                )
            );
        }
    }

    /** Why a write that the store took changed nothing: its own words, else who holds the claim of a release. */
    function nothingChanged(verb: StateVerb, node: OutlineNode, said: string[]): string[] {
        if (said.length > 0) {
            return said;
        }

        if (verb === "release") {
            return node.worker === undefined
                ? [`The board holds no claim on ${node.ref}, so it has nothing to give back.`]
                : [`${node.ref} is claimed by ${node.worker}. The board gives back only a claim it made itself.`];
        }

        return [`The store changed nothing on ${node.ref}.`];
    }

    /** Shows the refusal of a write in place; the write itself goes back to the lanes for the card's return. */
    function guard<T>(ref: string, write: Promise<T>): Promise<T> {
        write.catch((error: unknown) => setRefusal({ ref, lines: linesOf(error) }));
        return write;
    }

    async function rankAt(node: OutlineNode, slot: Slot): Promise<void> {
        if (slot.above === undefined && slot.below === undefined) {
            return;
        }

        const params = { ref: node.ref, parent: parentOf(node), ...storeSlot(slot.above, slot.below) };
        const rank = rankForSlot(slot.above, slot.below);
        await move.mutateAsync({
            params,
            call: { project },
            optimistic: (cached) => {
                const moved = moveInOutline(cached, params);
                return rank === undefined ? moved : withRank(moved, node.ref, rank);
            },
        });
    }

    function offerUndo(node: OutlineNode): void {
        undoNext.current = node.ref;
        setDropped((list) => [...list.filter((other) => other.ref !== node.ref), node]);
    }

    // The toast takes a removal only for an item already in its list, so the removal waits for the render that added it.
    useEffect(() => {
        const ref = undoNext.current;

        if (ref !== null && dropped.some((node) => node.ref === ref)) {
            undoNext.current = null;
            undo.current?.remove(ref, "drop");
        }
    }, [dropped]);

    async function verbThenRank<V extends StateVerb>(
        verb: V,
        node: OutlineNode,
        text: string,
        slot: Slot,
        commits?: string[]
    ): Promise<void> {
        const reply = await runVerb(verb, node.ref, text, commits);

        if (changedNothing(reply)) {
            throw new BoardRefusal(
                nothingChanged(
                    verb,
                    node,
                    reply.diagnostics.map((diagnostic) => diagnostic.message)
                )
            );
        }

        if (verb === "drop") {
            offerUndo(node);
        }

        await rankAt(node, slot);
    }

    function stateMove(node: OutlineNode, to: string, slot: Slot): Promise<void> | undefined {
        const verb = stateVerbFor(node.state, to);

        if (verb === null) {
            setRefusal({
                ref: node.ref,
                lines: [
                    to === "fixed"
                        ? "An item becomes fixed when an agent finishes work that only the owner closes."
                        : `No verb of the store makes an item ${stateFace(to).label.toLowerCase()}.`,
                ],
            });
            return undefined;
        }

        const probe = dryRun(verb, node);

        if (!asksText(verb)) {
            return guard(
                node.ref,
                probe.then(() => verbThenRank(verb, node, "", slot))
            );
        }

        // A verb that needs words leaves the card in its column until they are typed; the dry run first, so a move
        // the store refuses never asks for them.
        void guard(
            node.ref,
            probe.then(() => {
                if (verb === "drop" && !settings.confirmDrop) {
                    return verbThenRank(verb, node, QUIET_DROP_WHY, slot);
                }

                setAskError(null);
                setAsk({ verb, ref: node.ref, title: node.title, node, slot });
            })
        );
        return undefined;
    }

    function fieldMove(node: OutlineNode, to: string, slot: Slot): Promise<void> | undefined {
        if (group === "type" && isItemType(to)) {
            return guard(
                node.ref,
                editItem
                    .mutateAsync({
                        params: { ref: node.ref, type: to },
                        call: { project },
                        optimistic: (cached) => patchOutline(cached, [node.ref], { type: to }),
                    })
                    .then(() => rankAt(node, slot))
            );
        }

        if (group === "severity" && isSeverity(to)) {
            return guard(
                node.ref,
                editItem
                    .mutateAsync({
                        params: { ref: node.ref, severity: to },
                        call: { project },
                        optimistic: (cached) => patchOutline(cached, [node.ref], { severity: to }),
                    })
                    .then(() => rankAt(node, slot))
            );
        }

        setRefusal({
            ref: node.ref,
            lines: [
                group === "worker"
                    ? "A worker is whoever claims an item; the board cannot hand an item to another session."
                    : "The store has no way to clear a severity once it is judged.",
            ],
        });
        return undefined;
    }

    const onMove = (drag: KanbanMove<BoardCard>): Promise<void> | undefined => {
        setRefusal(null);
        const node = drag.item.node;
        const target = board?.columns.find((column) => column.id === drag.to)?.cards ?? [];
        const neighbour = (ref: string | number | undefined): OutlineNode | undefined =>
            ref === undefined ? undefined : target.find((card) => card.node.ref === ref)?.node;
        const slot: Slot = { above: neighbour(drag.before), below: neighbour(drag.after) };

        if (drag.from === drag.to) {
            return slot.above === undefined && slot.below === undefined
                ? undefined
                : guard(node.ref, rankAt(node, slot));
        }

        return group === "state" ? stateMove(node, drag.to, slot) : fieldMove(node, drag.to, slot);
    };

    const submitAsk = (text: string, commits: string[]): void => {
        if (ask === null) {
            return;
        }

        setAskBusy(true);
        setAskError(null);
        verbThenRank(ask.verb, ask.node, text, ask.slot, commits).then(
            () => {
                setAskBusy(false);
                setAsk(null);
            },
            (error: unknown) => {
                setAskBusy(false);
                setAskError(linesOf(error).join(" "));
            }
        );
    };

    const undoDrops = (entries: { item: OutlineNode }[]): Promise<unknown> =>
        Promise.all(entries.map((entry) => run.reopen({ ref: entry.item.ref, why: UNDO_WHY, deliver: "never" })));

    // The route makes a new open handler on each render; the cards read the latest one through a ref, so the
    // lanes, which the kit memoises, do not paint again for it.
    const openRef = useRef(onOpenItem);
    useLayoutEffect(() => {
        openRef.current = onOpenItem;
    });
    const open = useCallback((ref: string) => openRef.current(ref), []);

    const fields = settings.boardCardFields;
    const selected = search.item;
    const renderCard = useCallback(
        (card: BoardCard) => (
            <BoardCardView
                card={card}
                fields={fields}
                group={group}
                today={today}
                selected={selected === card.node.ref}
                onOpen={open}
            />
        ),
        [fields, group, today, selected, open]
    );
    const renderGhost = useCallback(
        (card: BoardCard, width: number) => (
            <BoardCardGhost card={card} fields={fields} group={group} today={today} width={width} />
        ),
        [fields, group, today]
    );
    const onFold = useCallback((lane: string, fold: boolean) => {
        setFolded((previous) => {
            const next = new Set(previous);

            if (fold) {
                next.add(lane);
            } else {
                next.delete(lane);
            }

            return next;
        });
    }, []);

    const showClosed = useCallback(() => onSearchChange({ closed: true }), [onSearchChange]);
    const kanbanLanes = useMemo((): KanbanLane<BoardCard>[] => {
        if (board === null) {
            return [];
        }

        return board.columns.map((column) => {
            const title = COLUMN_TITLE[group](column.id);
            const prefill = columnPrefill(group, column.id, project, search.under);

            return {
                id: column.id,
                title,
                action: prefill === undefined ? undefined : <LaneAdd title={title} prefill={prefill} />,
                dot: group === "state" ? STATE_DOT[column.id] : undefined,
                items: column.cards,
                count: String(column.cards.length),
                folded: folded.has(column.id),
                headOnly: board.count === 0,
                tail:
                    column.cards.length > 0 ? undefined : (
                        <LaneTail
                            closedHidden={
                                group === "state" &&
                                search.closed !== true &&
                                (column.id === "done" || column.id === "dropped")
                            }
                            onShowClosed={showClosed}
                        />
                    ),
                attrs: { "data-column": column.id },
            };
        });
    }, [board, group, folded, search.closed, showClosed, project, search.under]);
    const bands = useMemo((): KanbanBand<BoardCard>[] | null => {
        if (board?.bands == null) {
            return null;
        }

        return board.bands.map((band) => ({
            value: band.id,
            title: band.node?.title ?? "No parent",
            match: (card: BoardCard) => card.band === band.id,
        }));
    }, [board]);

    if (board === null) {
        return outline.error !== null ? <ErrorNote error={outline.error} /> : <KanbanSkeleton lanes={6} />;
    }

    return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden" data-board-group={group}>
            {refusal !== null ? (
                <div
                    role="alert"
                    data-board-refusal={refusal.ref}
                    className="flex flex-none items-start gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2 text-[0.8125rem]"
                >
                    <CircleAlert aria-hidden="true" className={`mt-0.5 size-4 flex-none ${toneClass("danger")}`} />
                    <p className="m-0 min-w-0 flex-1">
                        {refusal.lines.some((line) => line.includes(refusal.ref)) ? null : (
                            <span className="work-ref mr-2">{refusal.ref}</span>
                        )}
                        {refusal.lines.join(" ")}
                    </p>
                    <IconButton aria-label="Dismiss" icon={<X />} size="sm" onClick={() => setRefusal(null)} />
                </div>
            ) : null}
            {outline.error !== null ? <ErrorNote error={outline.error} /> : null}
            <div className="min-h-0 flex-1 px-[var(--work-pad-x)] pt-3">
                <Kanban
                    lanes={kanbanLanes}
                    itemId={itemId}
                    itemLabel={itemLabel}
                    renderCard={renderCard}
                    renderGhost={renderGhost}
                    bands={bands}
                    onFold={onFold}
                    onMove={onMove}
                    focusId={selected ?? null}
                    fresh={board.count === 0}
                    data-board=""
                >
                    {board.count === 0 ? (
                        <BoardEmpty
                            project={project}
                            under={search.under}
                            filtered={isFiltered(search)}
                            onClear={() => onSearchChange(CLEAR_FILTERS)}
                        />
                    ) : null}
                </Kanban>
            </div>
            <VerbDialog ask={ask} busy={askBusy} error={askError} onCancel={() => setAsk(null)} onSubmit={submitAsk} />
            <UndoToast
                ref={undo}
                items={dropped}
                getKey={nodeKey}
                renderItem={() => null}
                actions={DROP_ACTIONS}
                noun={ITEM_NOUN}
                label="Dropped items"
                toastPlacement="viewport"
                onUndo={undoDrops}
                onItemsChange={setDropped}
            />
        </div>
    );
}

const nodeKey = (node: OutlineNode): string => node.ref;

function LaneTail({ closedHidden, onShowClosed }: { closedHidden: boolean; onShowClosed: () => void }) {
    if (!closedHidden) {
        return <p className="m-0 px-1 py-2 text-[0.75rem] text-muted-foreground">No items</p>;
    }

    return (
        <p className="m-0 px-1 py-2 text-[0.75rem] text-muted-foreground">
            Closed items are hidden.{" "}
            <button type="button" className="work-link px-1 py-0" onClick={onShowClosed}>
                Show them
            </button>
        </p>
    );
}

/** Every filter of the address, cleared; the view, the grouping and the scope stay. */
const CLEAR_FILTERS: Partial<WorkSearch> = {
    state: undefined,
    type: undefined,
    severity: undefined,
    tag: undefined,
    worker: undefined,
    for: undefined,
    q: undefined,
    dueFrom: undefined,
    dueTo: undefined,
};

function BoardEmpty({
    project,
    under,
    filtered,
    onClear,
}: {
    project: string;
    under: string | undefined;
    filtered: boolean;
    onClear: () => void;
}) {
    return (
        <EmptyState
            glyph={<LayoutGrid />}
            title={filtered ? "No item matches this filter" : "Nothing on this board yet"}
            hint={filtered ? "Clear the filter, or add an item here." : "The first item starts the board."}
            action={<CreateAction label="New item" prefill={{ project, parent: under }} />}
            secondary={
                filtered ? (
                    <button type="button" className="work-link px-1" onClick={onClear}>
                        Clear the filter
                    </button>
                ) : undefined
            }
        />
    );
}
