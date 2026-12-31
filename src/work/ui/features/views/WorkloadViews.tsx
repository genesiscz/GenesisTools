/**
 * The workload views that need no estimate (round 4): open items per person, and the open work with no estimate or
 * no day as the tree it comes from, where the estimate and the due day are typed in place with the grid's cells.
 */
import { InlineError } from "@app/work/ui/components/Failure";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { ItemLine } from "@app/work/ui/features/detail/parts";
import { GridContext, type GridContextValue } from "@app/work/ui/features/grid/context";
import { EditCell } from "@app/work/ui/features/grid/EditCell";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import {
    type CountRow,
    hoursLabel,
    type LoadBy,
    NOBODY,
    personOf,
    planTree,
    type WorkloadView,
} from "./workload-model";

/** The listed items one step of the list shows; "Show more" adds as many. */
const LIST_STEP = 200;

export type PlanView = Extract<WorkloadView, "unestimated" | "unplanned">;

const CELL = "px-1 py-1 text-right tabular-nums";

/**
 * A row's person by the shared name: a session by its title (its harness, short id and the whole id in the tooltip), a
 * typed name as typed; the rows of nobody in words.
 */
export function PersonName({ person, words, className }: { person: string; words: string; className?: string }) {
    if (person === "") {
        return <span className={cn("text-muted-foreground", className)}>{words}</span>;
    }

    return <WorkerName who={person} className={className} />;
}

/** Open items per person: how many, how many are active, their hours, and how many have no estimate or no day. */
export function ItemsTable({
    rows,
    byLabel,
    personLabel,
    onPick,
}: {
    rows: readonly CountRow[];
    byLabel: string;
    personLabel: (person: string) => string;
    /** Opens one list, of one person ("none" for nobody). */
    onPick: (view: PlanView, person: string) => void;
}) {
    const pick = (view: PlanView, row: CountRow, count: number) =>
        count === 0 ? (
            <span className="text-muted-foreground">·</span>
        ) : (
            <button
                type="button"
                className="rounded px-1.5 py-0.5 tabular-nums hover:bg-[var(--work-wash)] hover:underline"
                aria-label={`${personLabel(row.person)}: ${count} ${view === "unestimated" ? "not estimated" : "not planned"}, show them`}
                onClick={() => onPick(view, row.person === "" ? NOBODY : row.person)}
            >
                {count}
            </button>
        );

    return (
        <div className="overflow-x-auto px-[var(--work-pad-x)] py-3">
            <table className="w-full border-collapse text-[0.8125rem]" data-workload-items="">
                <caption className="pb-2 text-left text-xs text-muted-foreground">
                    Open items at the bottom of the tree; a parent counts through its open items. Not estimated: no
                    hours. Not planned: neither a start nor a due day. A number opens those items.
                </caption>
                <thead>
                    <tr className="border-b border-[var(--work-hairline)] text-xs text-muted-foreground">
                        <th scope="col" className="py-1 pr-3 text-left font-normal">
                            {byLabel}
                        </th>
                        <th scope="col" className={cn(CELL, "font-normal")}>
                            Open
                        </th>
                        <th scope="col" className={cn(CELL, "font-normal")}>
                            Active
                        </th>
                        <th scope="col" className={cn(CELL, "font-normal")}>
                            Estimated
                        </th>
                        <th scope="col" className={cn(CELL, "font-normal")}>
                            Not estimated
                        </th>
                        <th scope="col" className={cn(CELL, "font-normal")}>
                            Not planned
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row) => (
                        <tr
                            key={row.person}
                            className="border-b border-[var(--work-hairline)]"
                            data-person={row.person}
                        >
                            <th scope="row" className="max-w-[14rem] py-1 pr-3 text-left font-medium">
                                <PersonName person={row.person} words={personLabel(row.person)} />
                            </th>
                            <td className={CELL}>{row.open}</td>
                            <td className={cn(CELL, row.active === 0 && "text-muted-foreground")}>
                                {row.active === 0 ? "·" : row.active}
                            </td>
                            <td className={cn(CELL, row.hours <= 0 && "text-muted-foreground")}>
                                {row.hours <= 0 ? "·" : hoursLabel(row.hours)}
                            </td>
                            <td className={CELL}>{pick("unestimated", row, row.unestimated)}</td>
                            <td className={CELL}>{pick("unplanned", row, row.unplanned)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

/** A grid cell with a word where it is empty, so an empty estimate still reads as a place to type one. */
function CellSlot({
    empty,
    placeholder,
    className,
    children,
}: {
    empty: boolean;
    placeholder: string;
    className: string;
    children: ReactNode;
}) {
    return (
        <span className={cn("relative flex flex-none items-center", className)}>
            {children}
            {empty && (
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-0 flex items-center text-xs text-muted-foreground"
                >
                    {placeholder}
                </span>
            )}
        </span>
    );
}

/**
 * The open work with no estimate or no day, under its parents (dimmed) and its project, with the person, the due day
 * and the estimate of each item; a press on the due day or the estimate changes it in place.
 */
export function PlanList({
    nodes,
    listed,
    by,
    byLabel,
    personLabel,
    project,
    empty,
    onOpenItem,
}: {
    nodes: readonly OutlineNode[];
    listed: readonly OutlineNode[];
    by: LoadBy;
    byLabel: string;
    personLabel: (person: string) => string;
    /** The one project of the read; absent when it holds every project. */
    project: string | undefined;
    empty: string;
    onOpenItem: (ref: string) => void;
}) {
    const [step, setStep] = useState(LIST_STEP);
    const [error, setError] = useState<unknown>(null);
    const rows = useMemo(() => planTree(nodes, listed), [nodes, listed]);
    const { settings } = useWorkSettings(project);
    const context = useMemo(
        (): GridContextValue => ({
            project: project ?? "",
            allProjects: project === undefined,
            titles: new Map(nodes.map((node) => [node.ref, node.title])),
            staleDays: {},
            time: settings.time,
            reportError: setError,
            words: [],
            severityWording: settings.severityWording,
            severityEdge: false,
        }),
        [nodes, project, settings.time, settings.severityWording]
    );
    const perProject = useMemo(() => {
        const counts = new Map<string, number>();

        for (const node of listed) {
            counts.set(node.project, (counts.get(node.project) ?? 0) + 1);
        }

        return counts;
    }, [listed]);

    if (listed.length === 0) {
        return <p className="work-note">{empty}</p>;
    }

    // The rows up to the step-th listed item, with the parents above them.
    let items = 0;
    const shown = rows.filter((row) => {
        if (items >= step) {
            return false;
        }

        items += row.context ? 0 : 1;
        return true;
    });
    const base = project === undefined ? 1 : 0;

    return (
        <GridContext.Provider value={context}>
            {error !== null && <InlineError error={error} className="mx-[var(--work-pad-x)]" />}
            {/* In a narrow place (720 px, beside an open detail) the person column folds, so the title keeps its room. */}
            <div className="@container px-[var(--work-pad-x)] py-2" data-plan-list="">
                <div className="flex h-7 items-center gap-2 border-b border-[var(--work-hairline)] text-xs text-muted-foreground">
                    <span className="min-w-0 flex-1">Item</span>
                    <span className="hidden w-36 flex-none @min-[36rem]:block">{byLabel}</span>
                    <span className="w-28 flex-none">Due</span>
                    <span className="w-20 flex-none">Estimate</span>
                </div>
                {shown.map((row, at) => {
                    const previous = shown[at - 1]?.node.project;
                    const head = project === undefined && row.node.project !== previous;
                    const indent = `${Math.max(0, row.node.depth - base)}rem`;
                    return (
                        <div key={row.node.key} data-plan-row={row.context ? "parent" : "item"}>
                            {head && (
                                <div className="flex h-8 items-end gap-2 pb-1 text-[0.8125rem] font-medium">
                                    <Link
                                        to="/p/$project"
                                        params={{ project: row.node.project }}
                                        className="hover:underline"
                                    >
                                        {row.node.project}
                                    </Link>
                                    <span className="work-count">{perProject.get(row.node.project) ?? 0}</span>
                                </div>
                            )}
                            {row.context ? (
                                <div
                                    className="[&>.work-row]:text-muted-foreground"
                                    style={{ paddingInlineStart: indent }}
                                >
                                    <ItemLine
                                        itemRef={row.node.ref}
                                        known={{ state: row.node.state, title: row.node.title }}
                                        onOpenItem={onOpenItem}
                                    />
                                </div>
                            ) : (
                                <div style={{ paddingInlineStart: indent }}>
                                    <ItemLine
                                        itemRef={row.node.ref}
                                        known={{ state: row.node.state, title: row.node.title }}
                                        onOpenItem={onOpenItem}
                                        trailing={
                                            <>
                                                <span className="hidden w-36 flex-none text-xs text-muted-foreground @min-[36rem]:flex">
                                                    <PersonName
                                                        person={personOf(row.node, by)}
                                                        words={personLabel(personOf(row.node, by))}
                                                    />
                                                </span>
                                                <CellSlot
                                                    className="w-28"
                                                    empty={row.node.due === undefined}
                                                    placeholder="Set a day"
                                                >
                                                    <EditCell field="due" node={row.node} />
                                                </CellSlot>
                                                <CellSlot
                                                    className="w-20"
                                                    empty={row.node.estimate === undefined}
                                                    placeholder="Add hours"
                                                >
                                                    <EditCell field="estimate" node={row.node} />
                                                </CellSlot>
                                            </>
                                        }
                                    />
                                </div>
                            )}
                        </div>
                    );
                })}
                {listed.length > step && (
                    <button type="button" className="work-link mt-2" onClick={() => setStep((n) => n + LIST_STEP)}>
                        Show {Math.min(LIST_STEP, listed.length - step)} more of {listed.length}
                    </button>
                )}
            </div>
        </GridContext.Provider>
    );
}
