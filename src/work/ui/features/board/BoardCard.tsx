/**
 * One card of the board: the kit's TaskCard face with the fields the settings name, the parent path as one quiet
 * line, and the progress of what hangs below it. The card is the one focusable node: Space lifts it, Enter and a
 * click open its detail.
 */
import { openInNewTab } from "@app/work/ui/components/ItemLink";
import { BlockedBadge } from "@app/work/ui/components/pickers";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { WorkerLink } from "@app/work/ui/features/overview/WorkerLink";
import { TagDot } from "@app/work/ui/features/tags/colors";
import { blockersOf } from "@app/work/ui/lib/outline";
import type { BOARD_CARD_FIELDS } from "@app/work/ui/lib/settings";
import { severityFace, stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { ActorAvatar } from "@ui/vitrinka/atoms/avatar";
import { useKanbanItem } from "@ui/vitrinka/collection/kanban-item";
import { TaskCard, type TaskCardFact } from "@ui/vitrinka/domain/task-card";
import { CalendarDays, ListChecks, SquareCheck } from "lucide-react";
import type { KeyboardEvent } from "react";
import { type BoardCard, type BoardGroup, isLate, progressOf } from "./board-model";

export type BoardCardField = (typeof BOARD_CARD_FIELDS)[number];

/** A worker the store names as the owner ("Owner · web"): a person at a surface, not a session. */
const OWNER_NAME = /^owner\b/i;

export interface BoardCardFaceProps {
    card: BoardCard;
    fields: readonly BoardCardField[];
    group: BoardGroup;
    /** YYYY-MM-DD, for a due day that has gone by. */
    today: string;
}

function facesOf({ card, fields, group, today }: BoardCardFaceProps) {
    const { node } = card;
    const shows = (field: BoardCardField): boolean => fields.includes(field);
    const type = typeFace(node.type);
    const TypeIcon = type.icon;
    const severity = shows("severity") ? severityFace(node.severity) : undefined;
    const progress = progressOf(node);
    const facts: TaskCardFact[] = [];

    // On a board that is not grouped by state, the state is a fact of the card; on the state board its column says it.
    if (group !== "state") {
        facts.push({ lead: <StateGlyph state={node.state} />, children: stateFace(node.state).label });
    }

    if (severity !== undefined) {
        const SeverityIcon = severity.icon;
        facts.push({ lead: <SeverityIcon className={toneClass(severity.tone)} />, children: severity.label });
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
            children: node.due,
            mono: true,
            tone: isLate(node, today) ? "late" : undefined,
        });
    }

    const tags = shows("tags") ? node.tags : [];
    const path = shows("parent") ? card.path : [];
    const blocked = blockersOf(node) > 0;
    const quiet =
        path.length > 0 || tags.length > 0 || blocked ? (
            <>
                <BlockedBadge blockedBy={node.blockedBy} outside={node.outsideBlockers} />
                {path.length > 0 ? (
                    <span className="max-w-full overflow-hidden text-ellipsis" title={path.join(" / ")}>
                        {path.join(" / ")}
                    </span>
                ) : null}
                {tags.map((tag) => (
                    <span key={tag} className="kit-label">
                        <TagDot name={tag} />
                        {tag}
                    </span>
                ))}
            </>
        ) : undefined;

    return {
        glyph: shows("type") ? <TypeIcon className={toneClass(type.tone)} /> : undefined,
        taskKey: shows("ref") ? node.ref : "",
        title: node.title,
        tags: quiet,
        facts,
        // The name itself, as in the list; the icon alone said nothing (W1-21). The owner is a person, not an agent.
        who:
            shows("worker") && node.worker !== undefined ? (
                <span
                    className="flex min-w-0 max-w-[14ch] items-center gap-1 text-[0.75rem] text-muted-foreground"
                    title={node.worker}
                >
                    <ActorAvatar
                        name={node.worker}
                        kind={OWNER_NAME.test(node.worker) ? "human" : "agent"}
                        size="xs"
                        tip={false}
                    />
                    <WorkerLink worker={node.worker}>{node.worker}</WorkerLink>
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
    return <TaskCard {...facesOf(face)} lifted style={{ width }} />;
}
