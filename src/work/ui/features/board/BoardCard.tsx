/**
 * One card of the board: the kit's TaskCard face with the fields the settings name, the parent path as one quiet
 * line, and the progress of what hangs below it. The card is the one focusable node: Space lifts it, Enter and a
 * click open its detail.
 */
import { openInNewTab } from "@app/work/ui/components/ItemLink";
import { ItemPath } from "@app/work/ui/components/ItemPath";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { BlockedBadge } from "@app/work/ui/components/pickers";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { faceWords, workerFace } from "@app/work/ui/components/worker-face";
import { TagDot } from "@app/work/ui/features/tags/colors";
import { blockersOf } from "@app/work/ui/lib/outline";
import type { BOARD_CARD_FIELDS } from "@app/work/ui/lib/settings";
import type { TimeOptions } from "@app/work/ui/lib/time-tone";
import { stateFace } from "@app/work/ui/lib/vocab";
import { ActorAvatar } from "@ui/vitrinka/atoms/avatar";
import { useKanbanItem } from "@ui/vitrinka/collection/kanban-item";
import { TaskCard, type TaskCardFact } from "@ui/vitrinka/domain/task-card";
import { CalendarDays, ListChecks, SquareCheck } from "lucide-react";
import type { KeyboardEvent } from "react";
import { type BoardCard, type BoardGroup, progressOf } from "./board-model";

export type BoardCardField = (typeof BOARD_CARD_FIELDS)[number];

export interface BoardCardFaceProps {
    card: BoardCard;
    fields: readonly BoardCardField[];
    group: BoardGroup;
    /** YYYY-MM-DD: the day the board draws for; a new day draws the cards again, so a due day turns overdue. */
    today: string;
    /** How the due day reads and its tone (the time settings). */
    time: TimeOptions;
}

function facesOf({ card, fields, group, time }: BoardCardFaceProps) {
    const { node } = card;
    const shows = (field: BoardCardField): boolean => fields.includes(field);
    const progress = progressOf(node);
    const facts: TaskCardFact[] = [];

    // On a board that is not grouped by state, the state is a fact of the card; on the state board its column says it.
    if (group !== "state") {
        facts.push({ lead: <StateGlyph state={node.state} />, children: stateFace(node.state).label });
    }

    // The severity is its label, in the look the settings give it, as on every other face (V-03).
    if (shows("severity") && node.severity !== undefined) {
        facts.push({ children: <LabelChip kind="severity" value={node.severity} /> });
    }

    if (shows("progress") && progress !== null) {
        facts.push({ lead: <ListChecks />, children: `${progress.closed}/${progress.total}`, mono: true });
    }

    // The ticked acceptance lines ride with the progress field: both say how far the card is.
    if (shows("progress") && node.checks !== undefined) {
        facts.push({ lead: <SquareCheck />, children: `${node.checks.done}/${node.checks.total}`, mono: true });
    }

    if (shows("due") && node.due !== undefined) {
        facts.push({
            lead: <CalendarDays />,
            children: <TimeCell at={node.due} kind="due" state={node.state} options={time} />,
            mono: true,
        });
    }

    const tags = shows("tags") ? node.tags : [];
    const path = shows("parent") ? card.path : [];
    const blocked = blockersOf(node) > 0;
    const quiet =
        path.length > 0 || tags.length > 0 || blocked ? (
            <>
                <BlockedBadge blockedBy={node.blockedBy} outside={node.outsideBlockers} />
                <ItemPath steps={path} className="max-w-full" />
                {tags.map((tag) => (
                    <span key={tag} className="kit-label">
                        <TagDot name={tag} />
                        {tag}
                    </span>
                ))}
            </>
        ) : undefined;

    return {
        glyph: shows("type") ? <LabelIcon kind="type" value={node.type} /> : undefined,
        taskKey: shows("ref") ? node.ref : "",
        title: node.title,
        tags: quiet,
        facts,
        // The name itself, as in the list; the icon alone said nothing (W1-21). The owner is a person, not an agent.
        who:
            shows("worker") && node.worker !== undefined ? (
                // The shared worker name (w_uj1byvlr), whole: when it does not fit beside the path, the foot puts it on a
                // line of its own (styles.css, "work-board-card"), and only there a long title shortens (X-07).
                <span className="flex min-w-0 items-center gap-1 text-[0.75rem] text-muted-foreground" data-card-who="">
                    <ActorAvatar
                        name={faceWords(workerFace(node.worker, null))}
                        kind={workerFace(node.worker, null).kind === "session" ? "agent" : "human"}
                        size="xs"
                        tip={false}
                    />
                    <WorkerName who={node.worker} link />
                </span>
            ) : undefined,
    };
}

export interface BoardCardViewProps extends BoardCardFaceProps {
    selected: boolean;
    onOpen: (ref: string) => void;
}

/** The card in its lane, with the drag binding of the kit. */
export function BoardCardView({ selected, onOpen, ...face }: BoardCardViewProps) {
    const ref = face.card.node.ref;
    const item = useKanbanItem(ref);
    const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
        item.listeners?.onKeyDown?.(event);

        if (event.key === "Enter" && !event.defaultPrevented) {
            event.preventDefault();
            onOpen(ref);
        }
    };

    return (
        <TaskCard
            {...facesOf(face)}
            {...item.attributes}
            {...item.listeners}
            aria-label={`${ref} ${face.card.node.title}`}
            className="work-board-card"
            cardRef={item.ref}
            style={item.style}
            ghost={item.dragging}
            selected={selected}
            onKeyDown={onKeyDown}
            onClick={(event) => {
                if (!openInNewTab(event, ref)) {
                    onOpen(ref);
                }
            }}
            onAuxClick={(event) => {
                openInNewTab(event, ref);
            }}
        />
    );
}

/** The card that rides the drag overlay: the same face, lifted, without a drag binding of its own. */
export function BoardCardGhost({ width, ...face }: BoardCardFaceProps & { width: number }) {
    return <TaskCard {...facesOf(face)} className="work-board-card" lifted style={{ width }} />;
}
