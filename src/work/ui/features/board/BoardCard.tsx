/**
 * One card of the board, two lines and no more than 56 px: the title, then the fields the settings name, the state's
 * shape and the worker. It wears the kit's card surface. The card is the one focusable node: Space lifts it, Enter and
 * a click open its detail.
 */

import { openInNewTab } from "@app/work/ui/components/ItemLink";
import { ItemPath } from "@app/work/ui/components/ItemPath";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { OriginLine } from "@app/work/ui/components/OriginLine";
import { BlockedBadge } from "@app/work/ui/components/pickers";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { faceWords, workerFace } from "@app/work/ui/components/worker-face";
import { TagDot } from "@app/work/ui/features/tags/colors";
import { labelWords } from "@app/work/ui/lib/labels";
import type { BOARD_CARD_FIELDS } from "@app/work/ui/lib/settings";
import type { TimeOptions } from "@app/work/ui/lib/time-tone";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ActorAvatar } from "@ui/vitrinka/atoms/avatar";
import { useKanbanItem } from "@ui/vitrinka/collection/kanban-item";
import { CalendarDays, ListChecks, SquareCheck } from "lucide-react";
import type { HTMLAttributes, KeyboardEvent, Ref } from "react";
import styles from "./board.module.css";
import { type BoardCard, progressOf } from "./board-model";

export type BoardCardField = (typeof BOARD_CARD_FIELDS)[number];

export interface BoardCardFaceProps {
    card: BoardCard;
    fields: readonly BoardCardField[];
    /** YYYY-MM-DD: the day the board draws for; a new day draws the cards again, so a due day turns overdue. */
    today: string;
    /** How the due day reads and its tone (the time settings). */
    time: TimeOptions;
}

/** The most tags a two-line card draws; the rest are a count. */
const CARD_TAGS = 2;

/**
 * The two lines of a card: the title, then the fields the settings name, the state's shape and the worker. The second
 * line never wraps: the parent path shortens first, then the worker, and the ref never does.
 */
function CardLines({ card, fields, time }: BoardCardFaceProps) {
    const { node } = card;
    const shows = (field: BoardCardField): boolean => fields.includes(field);
    const progress = shows("progress") ? progressOf(node) : null;
    // The ticked acceptance lines ride with the progress field: both say how far the card is.
    const checks = shows("progress") ? node.checks : undefined;
    const tags = shows("tags") ? node.tags : [];
    const path = shows("parent") ? card.path : [];
    const worker = shows("worker") ? node.worker : undefined;
    const face = worker === undefined ? null : workerFace(worker, null);

    return (
        <>
            <div className={styles.title} title={node.title}>
                {node.title}
            </div>
            <div className={styles.meta} data-card-meta="">
                {shows("type") && (
                    <span className={styles.fixed}>
                        <LabelIcon kind="type" value={node.type} />
                    </span>
                )}
                {shows("ref") && <span className={styles.ref}>{node.ref}</span>}
                <StateGlyph state={node.state} className={styles.fixed} />
                {shows("severity") && node.severity !== undefined && (
                    <span
                        className={styles.fixed}
                        title={labelWords("severity", node.severity)}
                        role="img"
                        aria-label={labelWords("severity", node.severity)}
                    >
                        <LabelIcon kind="severity" value={node.severity} />
                    </span>
                )}
                <BlockedBadge blockedBy={node.blockedBy} outside={node.outsideBlockers} />
                {progress !== null && (
                    <span className={styles.fact}>
                        <ListChecks aria-hidden="true" className="size-3" />
                        {progress.closed}/{progress.total}
                    </span>
                )}
                {checks !== undefined && (
                    <span className={styles.fact}>
                        <SquareCheck aria-hidden="true" className="size-3" />
                        {checks.done}/{checks.total}
                    </span>
                )}
                {shows("due") && node.due !== undefined && (
                    <span className={styles.fact}>
                        <CalendarDays aria-hidden="true" className="size-3" />
                        <TimeCell at={node.due} kind="due" state={node.state} options={time} />
                    </span>
                )}
                {path.length > 0 && <ItemPath steps={path} className={styles.path} />}
                <OriginLine origin={node.origin} className={styles.origin} />
                {tags.slice(0, CARD_TAGS).map((tag) => (
                    <span key={tag} className={cn("kit-label", styles.tag)} title={tag}>
                        <TagDot name={tag} />
                        <span className="truncate">{tag}</span>
                    </span>
                ))}
                {tags.length > CARD_TAGS && (
                    <span className={styles.fixed} title={tags.slice(CARD_TAGS).join(", ")}>
                        +{tags.length - CARD_TAGS}
                    </span>
                )}
                {face !== null && worker !== undefined && (
                    <span className={styles.who} data-card-who="">
                        <ActorAvatar
                            name={faceWords(face)}
                            kind={face.kind === "session" ? "agent" : "human"}
                            size="xs"
                            tip={false}
                        />
                        <WorkerName who={worker} link />
                    </span>
                )}
            </div>
        </>
    );
}

/** The kit's card surface around the two lines; its states are data attributes the kit's rules read. */
function CardShell({
    cardRef,
    selected,
    lifted,
    ghost,
    className,
    ...rest
}: HTMLAttributes<HTMLElement> & {
    cardRef?: Ref<HTMLElement>;
    selected?: boolean;
    lifted?: boolean;
    ghost?: boolean;
}) {
    return (
        <article
            ref={cardRef}
            data-surface="face"
            data-region="face"
            {...rest}
            className={cn("kit-card work-board-card rounded-[var(--r-card)]", styles.card, className)}
            data-selected={selected || undefined}
            data-lifted={lifted || undefined}
            data-ghost={ghost || undefined}
        />
    );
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
        <CardShell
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
        >
            <CardLines {...face} />
        </CardShell>
    );
}

/** The card that rides the drag overlay: the same face, lifted, without a drag binding of its own. */
export function BoardCardGhost({ width, ...face }: BoardCardFaceProps & { width: number }) {
    return (
        <CardShell lifted style={{ width }}>
            <CardLines {...face} />
        </CardShell>
    );
}
