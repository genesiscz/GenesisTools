/**
 * The board: one column per state (or type, severity, worker), swimlanes by top-level parent, cards in the store's
 * manual order. A drop between two state columns is the store's verb, never a field write; a drop inside a column
 * ranks. Before a verb runs, a dry run asks the store, so a move it refuses shows the store's own words and the
 * card stays where it was.
 */

import { ErrorNote } from "@app/work/ui/components/notes";
import { CreateAction } from "@app/work/ui/features/create";
import { ViewShareMenu } from "@app/work/ui/features/share/CopyMenus";
import { WorkCallError, type WorkInput } from "@app/work/ui/lib/api";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { type CreatePrefill, openCreate } from "@app/work/ui/lib/create";
import {
    type StateVerb,
    useOutline,
    useStateVerb,
    useWorkWrite,
    type WorkOk,
    workQuery,
    writeWork,
} from "@app/work/ui/lib/hooks";
import { moveInOutline, outlineParams, patchOutline, refineOutline } from "@app/work/ui/lib/outline";
import type { BoardLane, WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { severityFace, stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { ITEM_TYPES, type ItemType, SEVERITIES, type Severity } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { BoardBar, type BoardChoices } from "./BoardBar";
import { BoardCardGhost, BoardCardView } from "./BoardCard";
import styles from "./board.module.css";
import {
    asksText,
    type BoardBand,
    type BoardCard,
    type BoardGroup,
    boardGroupOf,
    buildBoard,
    changedNothing,
    columnCount,
    estimateOf,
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
    due: (id) => DUE_TITLE[id] ?? id,
};

const DUE_TITLE: Record<string, string> = {
    overdue: "Overdue",
    today: "Today",
    week: "This week",
    later: "Later",
    past: "Past",
    [NO_VALUE]: "No due day",
};

/** The words a verb's dry run carries: the store checks the move, not the words, and writes nothing. */
const DRY_TEXT = "A dry run of the board";
const QUIET_DROP_WHY = "Dropped on the board while confirm before a drop is off.";
/** The columns a limit of items makes sense on: work that is waiting or under way. */
const WIP_COLUMNS = ["spotted", "open", "active", "fixed", "reopened"];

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

/** `undo`: the words of the undo note, when the hooks' own would not say what happened to the card. */
type VerbRunners = { [V in StateVerb]: (params: WorkInput<V>, undo?: string) => Promise<WorkOk<V>> };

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

/**
 * What a column's + fills in and what its tip says. Every column has one: a column whose value a new item cannot
 * start with (Done, another session's worker) makes an open item and says so.
 */
function columnAdd(
    group: BoardGroup,
    id: string,
    title: string,
    project: string,
    under: string | undefined
): { prefill: CreatePrefill; tip: string } {
    const place: CreatePrefill = { project, parent: under };
    const into = { prefill: place, tip: `New item in ${title}` };
    const elsewhere = (start: string) => ({ prefill: place, tip: `New item (it starts ${start})` });

    switch (group) {
        case "state":
            return id === "open"
                ? into
                : id === "active"
                  ? { prefill: { ...place, state: "active" }, tip: "New item in Active, claimed by you" }
                  : elsewhere("in Open");
        case "type":
            return isItemType(id) ? { prefill: { ...place, type: id }, tip: into.tip } : elsewhere("as a task");
        case "severity":
            return id === NO_VALUE
                ? into
                : isSeverity(id)
                  ? { prefill: { ...place, severity: id }, tip: into.tip }
                  : elsewhere("not judged");
        case "worker":
            return id === NO_VALUE ? into : elsewhere("unclaimed");
        case "due":
            return id === NO_VALUE ? into : elsewhere("with no due day");
    }
}

/** What a band adds to its lane's prefill; null when a new item cannot start in it (another worker's band). */
function bandPrefill(lanes: BoardLane, band: BoardBand, base: CreatePrefill): CreatePrefill | null {
    if (band.id === NO_VALUE) {
        return base;
    }

    switch (lanes) {
        case "parent":
            return band.node === undefined ? base : { ...base, parent: band.node.ref, project: band.node.project };
        case "severity":
            return isSeverity(band.id) ? { ...base, severity: band.id } : base;
        case "project":
            // The item the board is opened under stays the parent in its own project; another project has no such item.
            return { ...base, project: band.id, parent: band.id === base.project ? base.parent : undefined };
        case "tag":
            return { ...base, tags: [band.id] };
        case "worker":
            return null;
        case "none":
            return base;
    }
}

function LaneAdd({ tip, prefill }: { tip: string; prefill: CreatePrefill }) {
    return (
        <IconButton
            aria-label={tip}
            tip={tip}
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
    const [settings, setSettings] = useWorkSettings(project);
    const choices: BoardChoices = settings.board;
    const client = useQueryClient();
    const group = boardGroupOf(search.group);
    const lanes = search.lanes ?? (search.group === "parent" ? "parent" : "none");
    // Grouped by type, an epic has its own column, so nothing is left out there.
    const hideContainers = group !== "type" && !choices.showContainers;
    const board = useMemo(
        () =>
            outline.data === undefined
                ? null
                : buildBoard(outline.data, { group, lanes, root: search.under, hideContainers }),
        [outline.data, group, lanes, search.under, hideContainers]
    );
    // The same board with the closed items, so Done and Dropped say how many the closed filter hides (W2-11). When
    // the address already shows them, both reads are one query.
    const closedHidden = group === "state" && search.closed !== true;
    // Read only while a lane head needs it; the other groups and a board that shows closed items never draw it.
    const closedSearch = useMemo(() => ({ ...search, closed: true }), [search]);
    const withClosed = useQuery({
        ...workQuery("outline", outlineParams(project, closedSearch), { project }),
        select: (data) => refineOutline(data, closedSearch),
        placeholderData: keepPreviousData,
        enabled: closedHidden,
    });
    const hiddenClosed = useMemo((): ReadonlyMap<string, number> => {
        if (!closedHidden || withClosed.data === undefined) {
            return new Map();
        }

        const full = buildBoard(withClosed.data, { group, lanes: "none", root: search.under, hideContainers });
        return new Map(
            full.columns
                .filter((column) => column.id === "done" || column.id === "dropped")
                .map((column) => [column.id, column.cards.length])
        );
    }, [closedHidden, withClosed.data, group, search.under, hideContainers]);
    const today = useMemo(localDay, []);
    const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
    const [refusal, setRefusal] = useState<Refusal | null>(null);
    const [ask, setAsk] = useState<PendingAsk | null>(null);
    const [askBusy, setAskBusy] = useState(false);
    const [askError, setAskError] = useState<string | null>(null);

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
        accept: (params, undo) => accept.mutateAsync({ params, undo }),
        claim: (params, undo) => claim.mutateAsync({ params, undo }),
        release: (params, undo) => release.mutateAsync({ params, undo }),
        finish: (params, undo) => finish.mutateAsync({ params, undo }),
        confirm: (params, undo) => confirm.mutateAsync({ params, undo }),
        drop: (params, undo) => drop.mutateAsync({ params, undo }),
        reopen: (params, undo) => reopen.mutateAsync({ params, undo }),
    };

    /**
     * The undo note of a move whose card leaves the board: a finish or a drop while closed items are hidden says
     * where the card went (W2-12). The hooks write the note and its undo; the board adds no note of its own.
     */
    function leavingNote(verb: StateVerb, node: OutlineNode): string | undefined {
        if (!closedHidden || (verb !== "finish" && verb !== "drop" && verb !== "confirm")) {
            return undefined;
        }

        const word = { finish: "Finished", drop: "Dropped", confirm: "Confirmed" }[verb];
        return `${word} "${node.title}". Closed items are hidden, so it left the board.`;
    }

    function runVerb<V extends StateVerb>(
        verb: V,
        node: OutlineNode,
        text: string,
        commits?: string[]
    ): Promise<WorkOk<V>> {
        const write = run[verb](PARAMS[verb](node.ref, text, commits), leavingNote(verb, node));

        // A card dragged to Active is claimed at once; a blocked one says so right after (W2-4).
        if (verb === "claim" && node.blockedBy > 0) {
            write.then(
                () =>
                    toast.warning(
                        node.blockedBy === 1
                            ? `Claimed ${node.ref}, but one open item blocks it.`
                            : `Claimed ${node.ref}, but ${node.blockedBy} open items block it.`
                    ),
                () => undefined
            );
        }

        return write;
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

    async function verbThenRank<V extends StateVerb>(
        verb: V,
        node: OutlineNode,
        text: string,
        slot: Slot,
        commits?: string[]
    ): Promise<void> {
        const reply = await runVerb(verb, node, text, commits);

        if (changedNothing(reply)) {
            throw new BoardRefusal(
                nothingChanged(
                    verb,
                    node,
                    reply.diagnostics.map((diagnostic) => diagnostic.message)
                )
            );
        }

        // A card that left the board (closed items hidden) has no slot to rank into.
        if (leavingNote(verb, node) === undefined) {
            await rankAt(node, slot);
        }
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
                    : group === "due"
                      ? "A due group holds many days; set the due day in the item's detail."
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

        const shown = choices.hideEmpty
            ? board.columns.filter((column) => column.cards.length > 0 || (hiddenClosed.get(column.id) ?? 0) > 0)
            : board.columns;

        return shown.map((column) => {
            const title = COLUMN_TITLE[group](column.id);
            const add = columnAdd(group, column.id, title, project, search.under);
            const limit = group === "state" ? choices.wip[column.id] : undefined;
            const over = limit !== undefined && column.cards.length > limit;
            const hidden = hiddenClosed.get(column.id);

            return {
                id: column.id,
                title,
                action: (
                    <>
                        {over ? (
                            <span
                                role="img"
                                aria-label={`Over the limit of ${limit}`}
                                title={`${column.cards.length} items, the limit is ${limit}`}
                                className={`inline-flex ${toneClass("warn")}`}
                                data-wip-over=""
                            >
                                <CircleAlert aria-hidden="true" className="size-4" />
                            </span>
                        ) : null}
                        <LaneAdd tip={add.tip} prefill={add.prefill} />
                    </>
                ),
                dot: group === "state" ? (over ? "var(--work-tone-warn)" : STATE_DOT[column.id]) : undefined,
                items: column.cards,
                count: columnCount({
                    cards: column.cards.length,
                    hours: estimateOf(column.cards),
                    limit,
                    hiddenClosed: hidden,
                }),
                folded: folded.has(column.id),
                headOnly: board.count === 0,
                tail:
                    column.cards.length > 0 ? undefined : (
                        <LaneTail
                            closedHidden={closedHidden && (column.id === "done" || column.id === "dropped")}
                            hidden={hidden ?? 0}
                            onShowClosed={showClosed}
                        />
                    ),
                attrs: { "data-column": column.id, "data-wip-over": over ? "" : undefined },
            };
        });
    }, [board, group, folded, closedHidden, hiddenClosed, choices, showClosed, project, search.under]);
    const wipColumns = useMemo(
        () =>
            group !== "state" || board === null
                ? []
                : board.columns
                      .filter((column) => WIP_COLUMNS.includes(column.id))
                      .map((column) => ({ id: column.id, title: COLUMN_TITLE.state(column.id) })),
        [group, board]
    );
    const bands = useMemo((): KanbanBand<BoardCard>[] | null => {
        if (board?.bands == null) {
            return null;
        }

        return board.bands.map((band) => {
            const name = band.label ?? band.node?.title ?? "No parent";
            return {
                value: band.id,
                title: name,
                match: (card: BoardCard) => card.band === band.id,
                // Each band of each lane has its own + at its foot: the new item starts in that lane and that band (M1-4).
                foot: (lane: string) => {
                    const add = columnAdd(group, lane, COLUMN_TITLE[group](lane), project, search.under);
                    const prefill = bandPrefill(lanes, band, add.prefill);
                    return prefill === null ? null : <LaneAdd tip={`${add.tip}, in ${name}`} prefill={prefill} />;
                },
            };
        });
    }, [board, group, project, search.under, lanes]);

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
            <BoardBar
                choices={choices}
                onChange={(next) => setSettings({ board: next }, "project")}
                hiddenContainers={group === "type" ? null : board.hidden}
                columns={wipColumns}
                lanes={lanes}
                onLanesChange={(next) => onSearchChange({ lanes: next })}
                cardFields={settings.boardCardFields}
                onCardFieldsChange={(next) => setSettings({ boardCardFields: next }, "project")}
                share={
                    <ViewShareMenu
                        nodes={board?.columns.flatMap((column) => column.cards.map((card) => card.node)) ?? []}
                        scope={project}
                    />
                }
            />
            <div className="min-h-0 flex-1 px-[var(--work-pad-x)] pt-3">
                <Kanban
                    className={styles.lanes}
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
        </div>
    );
}

function LaneTail({
    closedHidden,
    hidden,
    onShowClosed,
}: {
    closedHidden: boolean;
    hidden: number;
    onShowClosed: () => void;
}) {
    if (!closedHidden || hidden === 0) {
        return <p className="m-0 px-1 py-2 text-[0.75rem] text-muted-foreground">No items</p>;
    }

    return (
        <p className="m-0 px-1 py-2 text-[0.75rem] text-muted-foreground">
            {hidden === 1 ? "1 closed item is hidden." : `${hidden} closed items are hidden.`}{" "}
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
