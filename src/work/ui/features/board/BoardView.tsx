/**
 * The board: one column per state (or type, severity, worker), swimlanes by top-level parent, cards in the store's
 * manual order. A drop between two state columns is the store's verb, never a field write; a drop inside a column
 * ranks. Before a verb runs, a dry run asks the store, so a move it refuses shows the store's own words and the
 * card stays where it was.
 */

import { InlineError, ReadError, refusalWords } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { parentOf } from "@app/work/ui/components/item-path";
import { LabelChip, useKnownProjects, useLabelsDoc, useSeverityColors } from "@app/work/ui/components/LabelChip";
import { useSessions } from "@app/work/ui/components/pickers/data";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { faceWords, workerFace } from "@app/work/ui/components/worker-face";
import { CreateAction } from "@app/work/ui/features/create";
import { isItemType, isSeverity } from "@app/work/ui/features/create/draft";
import { ViewShareMenu } from "@app/work/ui/features/share/CopyMenus";
import { WorkCallError, type WorkInput } from "@app/work/ui/lib/api";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { type CreatePrefill, openCreate } from "@app/work/ui/lib/create";
import { dayKey } from "@app/work/ui/lib/dates";
import {
    type StateVerb,
    useOutline,
    useStateVerb,
    useWorkWrite,
    type WorkOk,
    workQuery,
    writeWork,
} from "@app/work/ui/lib/hooks";
import {
    type LabelFill,
    type LabelKind,
    type LabelsDoc,
    labelPaint,
    labelWords,
    resolveLabelStyle,
    type SeverityColors,
} from "@app/work/ui/lib/labels";
import { publishListOrder } from "@app/work/ui/lib/list-order";
import {
    blockedSentence,
    blockersOf,
    moveInOutline,
    outlineParams,
    patchOutline,
    refineOutline,
} from "@app/work/ui/lib/outline";
import { namedByTitle, quotedTitle } from "@app/work/ui/lib/refusal";
import type { BoardLane, WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import {
    type SeverityWording,
    severityFace,
    severityLabel,
    stateFace,
    toneClass,
    typeFace,
} from "@app/work/ui/lib/vocab";
import { formatCount } from "@genesiscz/utils/format";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { SEVERITIES } from "@genesiscz/utils/work/model/vocab";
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
import { CircleAlert, Layers, LayoutGrid, Plus, X } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
    boardTracks,
    buildBoard,
    changedNothing,
    columnCount,
    estimateOf,
    isLaneFolded,
    NO_VALUE,
    rankForSlot,
    stateVerbFor,
    storeSlot,
    visibleRefs,
    withRank,
} from "./board-model";
import { fieldMoveWords, noWayWords, refusedMoveWords, unchangedMoveWords } from "./refusal-words";
import { type VerbAsk, VerbDialog } from "./VerbDialog";

export type BoardViewProps = WorkViewProps;

const itemId = (card: BoardCard): string => card.node.ref;
/** A card in the screen reader's drag words: its title, the ref left out, as the grid's drag says a row (Y-17). */
const itemLabel = (card: BoardCard): string => quotedTitle(card.node.title);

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

/** The lead dot of a column by type, severity or project: the colour of its label. */
function labelDot(
    labels: LabelsDoc,
    kind: LabelKind,
    id: string,
    { fill, severityColors }: { fill: LabelFill; severityColors: SeverityColors }
): string {
    return labelPaint(labels, kind, id, resolveLabelStyle(labels, kind, id, fill).color, severityColors);
}

const COLUMN_TITLE: Record<BoardGroup, (id: string) => string> = {
    state: (id) => stateFace(id).label,
    type: (id) => typeFace(id).label,
    severity: (id) => severityFace(id === NO_VALUE ? undefined : id)?.label ?? "Not judged",
    worker: (id) => (id === NO_VALUE ? "Nobody" : id),
    due: (id) => DUE_TITLE[id] ?? id,
};

/** The words of a severity band, in the wording of the settings. */
function severityBandWords(id: string, wording: SeverityWording): string {
    const severity = SEVERITIES.find((value) => value === id);
    return severity === undefined ? labelWords("severity", id) : severityLabel(severity, wording);
}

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
/** A card's height with the gap below it, before the lane has measured it. */
const CARD_ROW = 62;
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

/**
 * What a refused write says: the board's own words as they are; the store's with the item named by its title (V-11).
 * `to`: the state column of a state move, so a refused one says why in the board's words and what to do instead.
 */
function linesOf(error: unknown, node: OutlineNode, to?: string): string[] {
    if (error instanceof BoardRefusal) {
        return error.lines;
    }

    if (error instanceof WorkCallError) {
        const said = error.diagnostics.map((diagnostic) => diagnostic.message);
        return to === undefined
            ? said.map((line) => namedByTitle(line, node.ref, node.title))
            : refusedMoveWords({ ref: node.ref, title: node.title, from: node.state, to, said });
    }

    // A failure that is not a refusal (the server away, a lost connection): the card is back, and Retry sends it again.
    // The reason alone: the line already says what did not happen (Z-04).
    return [`${quotedTitle(node.title)} did not move, and its card is back where it was. ${refusalWords(error)}`];
}

/** A no of the store or of the board: words to read, never a second try. */
function isRefusal(error: unknown): boolean {
    return error instanceof BoardRefusal || error instanceof WorkCallError;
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

interface Slot {
    above?: OutlineNode;
    below?: OutlineNode;
}

interface PendingAsk extends VerbAsk {
    node: OutlineNode;
    /** The state column the card was dropped on. */
    to: string;
    slot: Slot;
}

interface Refusal {
    ref: string;
    title: string;
    lines: string[];
    /** A failure that is not a refusal (the server away, a lost connection): sends the same move again. */
    retry?: () => void;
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
    const today = useMemo(() => dayKey(new Date()), []);
    // A worker's lane says the session's title, and a type or severity lane takes its label's colour (w_uj1byvlr,
    // w_iuxbgqtw).
    const sessions = useSessions();
    const labels = useLabelsDoc();
    useKnownProjects();
    const labelFill = settings.labels.fill;
    const severityColors = useSeverityColors();
    const workerWords = useCallback(
        (id: string): string => {
            if (id === NO_VALUE) {
                return "Nobody";
            }

            return faceWords(workerFace(id, sessions.data));
        },
        [sessions.data]
    );
    const titleOf = useCallback(
        (id: string): string => {
            if (group === "worker") {
                return workerWords(id);
            }

            const severity = group === "severity" ? SEVERITIES.find((value) => value === id) : undefined;
            return severity === undefined ? COLUMN_TITLE[group](id) : severityLabel(severity, settings.severityWording);
        },
        [group, workerWords, settings.severityWording]
    );
    // Columns the reader opened or folded in this visit; the others are as the setting says.
    const [visitFolds, setVisitFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
    const isFolded = useCallback(
        (id: string): boolean => isLaneFolded(id, settings.boardFolded, visitFolds),
        [settings.boardFolded, visitFolds]
    );
    // The item page reads "3 / 12" from the order the open view shows.
    const shownRefs = useMemo(
        () => (board === null ? [] : visibleRefs(board.columns, isFolded, board.bands)),
        [board, isFolded]
    );
    useEffect(() => publishListOrder(`${project}:board`, shownRefs), [project, shownRefs]);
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
        if (verb === "claim" && blockersOf(node) > 0) {
            const said = blockedSentence(node.blockedBy, node.outsideBlockers ?? 0, "it");
            write.then(
                () =>
                    toast.warning(
                        `Claimed ${quotedTitle(node.title)}, but ${said.charAt(0).toLowerCase()}${said.slice(1)}.`
                    ),
                () => undefined
            );
        }

        return write;
    }

    /** Asks the store whether the verb would change the item, without writing. A no-op is a refusal. */
    async function dryRun<V extends StateVerb>(verb: V, node: OutlineNode, to: string): Promise<void> {
        const reply = await writeWork(client, verb, {
            params: PARAMS[verb](node.ref, DRY_TEXT),
            call: { project, dryRun: true },
        });

        if (changedNothing(reply)) {
            throw new BoardRefusal(
                nothingChanged(
                    node,
                    to,
                    reply.diagnostics.map((diagnostic) => diagnostic.message)
                )
            );
        }
    }

    /** Why a write that was taken changed nothing: its own words, else who holds the claim of a give-back. */
    function nothingChanged(node: OutlineNode, to: string, said: string[]): string[] {
        return unchangedMoveWords({
            ref: node.ref,
            title: node.title,
            from: node.state,
            to,
            said,
            claimedBy: node.worker === undefined ? undefined : workerWords(node.worker),
        });
    }

    /**
     * Shows the refusal of a write in place; the write itself goes back to the lanes for the card's return. `again`
     * sends the same move once more, offered only for a failure that is not a refusal.
     */
    function guard<T>(node: OutlineNode, write: Promise<T>, to?: string, again?: () => void): Promise<T> {
        write.catch((error: unknown) =>
            setRefusal({
                ref: node.ref,
                title: node.title,
                lines: linesOf(error, node, to),
                ...(again === undefined || isRefusal(error) ? {} : { retry: again }),
            })
        );
        return write;
    }

    async function rankAt(node: OutlineNode, slot: Slot): Promise<void> {
        if (slot.above === undefined && slot.below === undefined) {
            return;
        }

        // The item's own parent, sent again with a rank move so the move only changes the order.
        const params = { ref: node.ref, parent: parentOf(node) ?? null, ...storeSlot(slot.above, slot.below) };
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
        to: string,
        text: string,
        slot: Slot,
        commits?: string[]
    ): Promise<void> {
        const reply = await runVerb(verb, node, text, commits);

        if (changedNothing(reply)) {
            throw new BoardRefusal(
                nothingChanged(
                    node,
                    to,
                    reply.diagnostics.map((diagnostic) => diagnostic.message)
                )
            );
        }

        // A card that left the board (closed items hidden) has no slot to rank into.
        if (leavingNote(verb, node) === undefined) {
            await rankAt(node, slot);
        }
    }

    function stateMove(node: OutlineNode, to: string, slot: Slot, again: () => void): Promise<void> | undefined {
        const verb = stateVerbFor(node.state, to);

        if (verb === null) {
            setRefusal({ ref: node.ref, title: node.title, lines: noWayWords(node.title, to) });
            return undefined;
        }

        const probe = dryRun(verb, node, to);

        if (!asksText(verb)) {
            return guard(
                node,
                probe.then(() => verbThenRank(verb, node, to, "", slot)),
                to,
                again
            );
        }

        // A verb that needs words leaves the card in its column until they are typed; the dry run first, so a move
        // the store refuses never asks for them.
        void guard(
            node,
            probe.then(() => {
                if (verb === "drop" && !settings.confirmDrop) {
                    return verbThenRank(verb, node, to, QUIET_DROP_WHY, slot);
                }

                setAskError(null);
                setAsk({ verb, ref: node.ref, title: node.title, node, to, slot });
            }),
            to,
            again
        );
        return undefined;
    }

    function fieldMove(node: OutlineNode, to: string, slot: Slot, again: () => void): Promise<void> | undefined {
        if (group === "type" && isItemType(to)) {
            return guard(
                node,
                editItem
                    .mutateAsync({
                        params: { ref: node.ref, type: to },
                        call: { project },
                        optimistic: (cached) => patchOutline(cached, [node.ref], { type: to }),
                    })
                    .then(() => rankAt(node, slot)),
                undefined,
                again
            );
        }

        if (group === "severity" && isSeverity(to)) {
            return guard(
                node,
                editItem
                    .mutateAsync({
                        params: { ref: node.ref, severity: to },
                        call: { project },
                        optimistic: (cached) => patchOutline(cached, [node.ref], { severity: to }),
                    })
                    .then(() => rankAt(node, slot)),
                undefined,
                again
            );
        }

        setRefusal({
            ref: node.ref,
            title: node.title,
            lines: fieldMoveWords(node.title, group === "worker" ? "worker" : group === "due" ? "due" : "severity"),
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
        // Retry of a failed write: the same drag again, read against the board as it is then.
        const again = (): void => {
            void onMove(drag);
        };

        if (drag.from === drag.to) {
            return slot.above === undefined && slot.below === undefined
                ? undefined
                : guard(node, rankAt(node, slot), undefined, again);
        }

        return group === "state" ? stateMove(node, drag.to, slot, again) : fieldMove(node, drag.to, slot, again);
    };

    const submitAsk = (text: string, commits: string[]): void => {
        if (ask === null) {
            return;
        }

        setAskBusy(true);
        setAskError(null);
        verbThenRank(ask.verb, ask.node, ask.to, text, ask.slot, commits).then(
            () => {
                setAskBusy(false);
                setAsk(null);
            },
            (error: unknown) => {
                setAskBusy(false);
                setAskError(linesOf(error, ask.node, ask.to).join(" "));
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
                today={today}
                time={settings.time}
                selected={selected === card.node.ref}
                onOpen={open}
            />
        ),
        [fields, today, settings.time, selected, open]
    );
    const renderGhost = useCallback(
        (card: BoardCard, width: number) => (
            <BoardCardGhost card={card} fields={fields} today={today} time={settings.time} width={width} />
        ),
        [fields, today, settings.time]
    );
    const onFold = useCallback((lane: string, fold: boolean) => {
        setVisitFolds((previous) => new Map(previous).set(lane, fold));
    }, []);

    const showClosed = useCallback(() => onSearchChange({ closed: true }), [onSearchChange]);
    const showParents = useCallback(
        () => setSettings({ board: { ...choices, showContainers: true } }, "project"),
        [setSettings, choices]
    );
    const kanbanLanes = useMemo((): KanbanLane<BoardCard>[] => {
        if (board === null) {
            return [];
        }

        const shown = choices.hideEmpty
            ? board.columns.filter(
                  (column) =>
                      column.cards.length > 0 ||
                      (hiddenClosed.get(column.id) ?? 0) > 0 ||
                      (board.hiddenIn.get(column.id) ?? 0) > 0
              )
            : board.columns;

        return shown.map((column) => {
            const title = titleOf(column.id);
            const labelKind = group === "type" || group === "severity" ? group : undefined;
            const add = columnAdd(group, column.id, title, project, search.under);
            const limit = group === "state" ? choices.wip[column.id] : undefined;
            const over = limit !== undefined && column.cards.length > limit;
            const hidden = hiddenClosed.get(column.id);
            // Epics and features with work under them that stay out of this lane: the head adds them, so the lane and
            // the list count one set (W-04).
            const parents = board.hiddenIn.get(column.id) ?? 0;

            return {
                id: column.id,
                title,
                action: (
                    <>
                        {parents > 0 && column.cards.length > 0 ? (
                            // An empty lane says it in its chip below the head. The parents this lane leaves out: a glyph and their count beside the head, so the head's
                            // words ("Open · 41 · 48 h") read whole instead of "5 parent…" (X-07).
                            <button
                                type="button"
                                className="work-link inline-flex items-center gap-0.5 px-1 py-0 text-[0.75rem] tabular-nums"
                                title={`${parentsSentence(parents)} A click shows them in the lanes.`}
                                aria-label={`${parentsSentence(parents)} Show them in the lanes.`}
                                onClick={showParents}
                                data-lane-parents={parents}
                            >
                                <Layers aria-hidden="true" className="size-3.5" />
                                {parents}
                            </button>
                        ) : null}
                        {over ? (
                            <span
                                role="img"
                                aria-label={`Over the limit of ${limit}`}
                                title={`${formatCount(column.cards.length, "item")}, the limit is ${limit}`}
                                className={`inline-flex ${toneClass("warn")}`}
                                data-wip-over=""
                            >
                                <CircleAlert aria-hidden="true" className="size-4" />
                            </span>
                        ) : null}
                        <LaneAdd tip={add.tip} prefill={add.prefill} />
                    </>
                ),
                dot:
                    group === "state"
                        ? over
                            ? "var(--work-tone-warn)"
                            : STATE_DOT[column.id]
                        : labelKind !== undefined && column.id !== NO_VALUE
                          ? labelDot(labels, labelKind, column.id, { fill: labelFill, severityColors })
                          : undefined,
                items: column.cards,
                // An empty lane says how many are hidden under its head (LaneTail), so the narrow head keeps its count.
                count: columnCount({
                    cards: column.cards.length,
                    hours: estimateOf(column.cards),
                    limit,
                    hiddenClosed: column.cards.length === 0 && board.count > 0 ? undefined : hidden,
                }),
                folded: isFolded(column.id),
                headOnly: board.count === 0,
                tail:
                    column.cards.length > 0 ? undefined : (
                        <LaneTail
                            closedHidden={closedHidden && (column.id === "done" || column.id === "dropped")}
                            hidden={hidden ?? 0}
                            parents={parents}
                            onShowClosed={showClosed}
                            onShowParents={showParents}
                        />
                    ),
                attrs: { "data-column": column.id, "data-wip-over": over ? "" : undefined },
            };
        });
    }, [
        board,
        group,
        isFolded,
        closedHidden,
        hiddenClosed,
        choices,
        showClosed,
        showParents,
        project,
        search.under,
        titleOf,
        labels,
        labelFill,
        severityColors,
    ]);
    // The CSV of the board holds what a card shows (its fields, its title and its state), in the card's order.
    const shareColumns = useMemo(() => {
        const fields: readonly string[] = settings.boardCardFields;
        const lead = ["type", "ref"].filter((field) => fields.includes(field));
        return [...lead, "title", "state", ...fields.filter((field) => !lead.includes(field))];
    }, [settings.boardCardFields]);
    const shareTitles = useMemo(
        () => new Map((outline.data?.nodes ?? []).map((node) => [node.ref, node.title])),
        [outline.data]
    );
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
            const valued = band.id !== NO_VALUE && band.node === undefined;
            const name =
                valued && lanes === "worker"
                    ? workerWords(band.id)
                    : valued && lanes === "severity"
                      ? severityBandWords(band.id, settings.severityWording)
                      : (band.label ?? band.node?.title ?? "No parent");
            // A band of a severity or a project is its label; a worker's band is the shared name (w_iuxbgqtw).
            const title =
                valued && (lanes === "severity" || lanes === "project") ? (
                    <LabelChip
                        key={band.id}
                        kind={lanes}
                        value={band.id}
                        words={lanes === "severity" ? name : undefined}
                    />
                ) : valued && lanes === "worker" ? (
                    <WorkerName key={band.id} who={band.id} />
                ) : (
                    name
                );
            return {
                value: band.id,
                title,
                match: (card: BoardCard) => card.band === band.id,
                // Each band of each lane has its own + at its foot: the new item starts in that lane and that band (M1-4).
                foot: (lane: string) => {
                    const add = columnAdd(group, lane, titleOf(lane), project, search.under);
                    const prefill = bandPrefill(lanes, band, add.prefill);
                    return prefill === null ? null : <LaneAdd tip={`${add.tip}, in ${name}`} prefill={prefill} />;
                },
            };
        });
    }, [board, group, project, search.under, lanes, titleOf, workerWords, settings.severityWording]);

    const tracks = {
        "--board-tracks": boardTracks(
            kanbanLanes.map((lane) => ({ folded: lane.folded, empty: lane.items.length === 0 }))
        ),
    } as CSSProperties;

    if (board === null) {
        return outline.error !== null ? (
            <ReadError what="The board" error={outline.error} onRetry={() => void outline.refetch()} />
        ) : (
            <KanbanSkeleton lanes={6} />
        );
    }

    return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden" data-board-group={group}>
            {refusal !== null ? (
                <div
                    role={refusal.retry === undefined ? "alert" : undefined}
                    data-board-refusal={refusal.ref}
                    className="flex flex-none items-start gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2 text-[0.8125rem]"
                >
                    {refusal.retry !== undefined ? (
                        // A write that failed: what stayed, the reason, and Retry with the same move (as the calendar).
                        <InlineError
                            error={refusal.lines.join(" ")}
                            onRetry={() => {
                                const again = refusal.retry;
                                setRefusal(null);
                                again?.();
                            }}
                            className="m-0 min-w-0 flex-1 text-[0.8125rem]"
                        />
                    ) : (
                        <>
                            <CircleAlert
                                aria-hidden="true"
                                className={`mt-0.5 size-4 flex-none ${toneClass("danger")}`}
                            />
                            {/* The item by its title and the rule in words; its ref stays behind the link (V-11). */}
                            <p className="m-0 min-w-0 flex-1">{refusal.lines.join(" ")}</p>
                            <ItemLink
                                itemRef={refusal.ref}
                                onOpen={onOpenItem}
                                className="work-link flex-none"
                                title={`Open ${quotedTitle(refusal.title)}`}
                            >
                                Open it
                            </ItemLink>
                        </>
                    )}
                    <IconButton aria-label="Dismiss" icon={<X />} size="sm" onClick={() => setRefusal(null)} />
                </div>
            ) : null}
            {outline.error !== null ? (
                <ReadError what="The board" error={outline.error} onRetry={() => void outline.refetch()} kept />
            ) : null}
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
                        columns={shareColumns}
                        titles={shareTitles}
                        scope={project}
                    />
                }
            />
            <div className={cn("min-h-0 flex-1 px-[var(--work-pad-x)] pt-3", styles.frame)} style={tracks}>
                <Kanban
                    // An empty board is the kit's own: its lanes share the frame.
                    className={cn(styles.lanes, board.count > 0 && styles.tracks)}
                    estimate={CARD_ROW}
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

/** The epics and features with work under them that a lane leaves out, in a sentence. */
function parentsSentence(parents: number): string {
    return parents === 1
        ? "1 epic or feature with work under it is not in the lanes."
        : `${parents} epics and features with work under them are not in the lanes.`;
}

function LaneTail({
    closedHidden,
    hidden,
    parents,
    onShowClosed,
    onShowParents,
}: {
    closedHidden: boolean;
    hidden: number;
    /** Epics and features with work under them that this lane leaves out. */
    parents: number;
    onShowClosed: () => void;
    onShowParents: () => void;
}) {
    if (parents > 0 && (!closedHidden || hidden === 0)) {
        return (
            <p className="m-0 px-1 py-2">
                <button
                    type="button"
                    className="rounded-full border border-[var(--work-hairline)] px-2 py-0.5 text-left text-[0.75rem] text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground"
                    title={`${parentsSentence(parents)} A click shows them in the lanes.`}
                    onClick={onShowParents}
                    data-lane-hidden-chip=""
                >
                    {parents === 1 ? "1 epic or feature hidden" : `${parents} epics and features hidden`}
                </button>
            </p>
        );
    }

    if (!closedHidden || hidden === 0) {
        return <p className="m-0 px-1 py-2 text-[0.75rem] text-muted-foreground">No items</p>;
    }

    return (
        <p className="m-0 px-1 py-2 text-[0.75rem] text-muted-foreground">
            {hidden === 1 ? "1 closed item is hidden." : `${hidden} closed items are hidden.`}{" "}
            <button type="button" className="work-link px-1 py-0" onClick={onShowClosed}>
                {hidden === 1 ? "Show it" : "Show them"}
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
