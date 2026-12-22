/**
 * Open work that is late, due this week, critical or blocked, the most urgent first (W3-38): the first block of the
 * overview and of a project page. The kinds with rows are filters in its heading.
 */
import { LabelChip } from "@app/work/ui/components/LabelChip";
import { BlockedBadge } from "@app/work/ui/components/pickers";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { ItemLine } from "@app/work/ui/features/detail/parts";
import {
    ATTENTION_LABEL,
    ATTENTION_ORDER,
    type AttentionKind,
    type AttentionLine,
    attentionCounts,
    attentionLines,
} from "@app/work/ui/features/overview/needs-model";
import { dayKey } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_STATES, type ItemState, isOneOf } from "@genesiscz/utils/work/model/vocab";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { BlockFrame, type BlockProps, MORE_CLASS, useBlockRows } from "./BlockFrame";
import { openOutlineParams } from "./blocks-model";

export function NeedsAttentionBlock({ project, limit, onOpenItem }: BlockProps) {
    const rows = useBlockRows(limit);
    const outline = useQuery(workQuery("outline", openOutlineParams(project)));
    const today = dayKey(new Date());
    const [only, setOnly] = useState<AttentionKind | undefined>(undefined);
    const lines = useMemo(
        () =>
            outline.data === undefined
                ? undefined
                : attentionLines(outline.data.nodes, today).filter(
                      (line) => project === undefined || line.project === project
                  ),
        [outline.data, today, project]
    );
    const counts = lines === undefined ? undefined : attentionCounts(lines);
    const shown = lines === undefined || only === undefined ? lines : lines.filter((line) => line.kinds.includes(only));

    return (
        <BlockFrame
            id="needs-attention"
            entries={shown}
            rows={rows}
            error={outline.error}
            onRetry={() => void outline.refetch()}
            entryKey={(line) => line.ref}
            renderEntry={(line) => (
                <AttentionRow line={line} showProject={project === undefined} onOpenItem={onOpenItem} />
            )}
            actions={
                counts !== undefined && (
                    <span className="flex flex-wrap items-center gap-1" role="group" aria-label="Show only">
                        {ATTENTION_ORDER.filter((kind) => counts[kind] > 0 || only === kind).map((kind) => (
                            <button
                                key={kind}
                                type="button"
                                aria-pressed={only === kind}
                                className={cn(MORE_CLASS, only === kind && "bg-[var(--accent)] text-foreground")}
                                onClick={() => setOnly(only === kind ? undefined : kind)}
                                data-attention-filter={kind}
                            >
                                <span className="work-count">{counts[kind]}</span> {ATTENTION_LABEL[kind].toLowerCase()}
                            </button>
                        ))}
                    </span>
                )
            }
            footer={
                outline.data?.truncated === true && (
                    <p className="m-0 py-1 text-[0.75rem] work-tone-warn">
                        The store holds more open items than one read returns, so this list may miss some.
                    </p>
                )
            }
            empty="Nothing is late, due this week, critical or blocked."
            emptyAction={
                project === undefined ? (
                    <Link to="/all" search={{ view: "list" }} className={MORE_CLASS}>
                        Show every open item
                    </Link>
                ) : (
                    <Link to="/p/$project" params={{ project }} search={{ view: "list" }} className={MORE_CLASS}>
                        Show the open items
                    </Link>
                )
            }
        />
    );
}

/**
 * One item that needs a look: the row of every other block (ItemLine: its state, the title first and the ref quiet after
 * it, X-09), then why (a due day with its tone, Critical, its blockers).
 */
function AttentionRow({
    line,
    showProject,
    onOpenItem,
}: {
    line: AttentionLine;
    showProject: boolean;
    onOpenItem: (ref: string) => void;
}) {
    // An attention line is an open item; a state the store adds later reads as open.
    const state = isOneOf(ITEM_STATES, line.state) ? line.state : "open";

    return (
        <div className="contents" data-attention={line.kinds.join(" ")}>
            <ItemLine
                itemRef={line.ref}
                known={{ state, title: line.title }}
                onOpenItem={onOpenItem}
                trailing={<AttentionWhy line={line} showProject={showProject} state={state} />}
            />
        </div>
    );
}

/** Why a row needs a look, at its end: a due day with its tone, Critical, its blockers, and its project. */
function AttentionWhy({ line, showProject, state }: { line: AttentionLine; showProject: boolean; state: ItemState }) {
    const { settings } = useWorkSettings();

    return (
        <>
            <span className="flex flex-none items-center gap-2 text-[0.75rem]">
                {line.kinds.map((kind) =>
                    kind === "critical" ? (
                        <LabelChip key={kind} kind="severity" value="critical" />
                    ) : kind === "blocked" ? (
                        <BlockedBadge key={kind} blockedBy={line.blockedBy} itemRef={line.ref} />
                    ) : (
                        <span key={kind} className="inline-flex items-baseline gap-1 whitespace-nowrap">
                            <span className={kind === "overdue" ? "work-tone-danger" : "text-muted-foreground"}>
                                {kind === "overdue" ? "Was due" : "Due"}
                            </span>
                            <TimeCell at={line.due} kind="due" state={state} options={settings.time} />
                        </span>
                    )
                )}
            </span>
            {showProject && (
                <span className="hidden max-w-[8rem] min-w-0 flex-none md:flex">
                    <LabelChip kind="project" value={line.project} />
                </span>
            )}
        </>
    );
}
