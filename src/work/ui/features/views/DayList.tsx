/**
 * One day's items beside the calendar (V-08): what a cell holds when it holds more than fits, under any lens, with the
 * search, the filters, the order and the count of the list of items without a day (it is the same SideList). A cell
 * shows what fits and "N more" opens this list; the address keeps the day (`day=2026-12-15`), so a reload keeps it
 * open and Back closes it.
 */
import { CreateAction } from "@app/work/ui/features/create/CreateHost";
import type { CalendarDayKind } from "@app/work/ui/lib/calendar";
import { isNarrowed } from "@app/work/ui/lib/calendar";
import { parseWorkSearch } from "@app/work/ui/lib/search";
import { SafeJSON } from "@genesiscz/utils/json";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useMemo } from "react";
import { type CalendarMode, dayEntries, dayListHeading, dayRows, LIST_STEP, listCountWords } from "./calendar-model";
import { type ListControls, SideList, useListPaging } from "./UnplannedList";

interface DayListProps {
    day: string;
    kind: CalendarDayKind;
    mode: CalendarMode;
    /** The items the calendar read; the list counts the same set as the day's cell. */
    nodes: readonly OutlineNode[];
    project?: string;
    controls: ListControls;
    /** The lens takes a drop, so a row can be dragged onto another day. */
    plannable: boolean;
    /** The words of the control that closes the list: back to the list it stands in for, or a plain close. */
    back: string;
    onClose: () => void;
    onOpen: (ref: string) => void;
}

export function DayList({ day, kind, mode, nodes, project, controls, plannable, back, onClose, onOpen }: DayListProps) {
    const entries = useMemo(() => dayEntries({ nodes, day, mode, kind }), [nodes, day, mode, kind]);
    const filters = useMemo(() => parseWorkSearch(controls.filters), [controls.filters]);
    const rows = useMemo(() => dayRows(entries, filters, controls.sort), [entries, filters, controls.sort]);
    const paging = useListPaging(SafeJSON.stringify([day, kind, controls.filters, controls.sort]));
    const shown = rows.slice(0, paging.limit);

    return (
        <SideList
            heading={dayListHeading(kind, day)}
            count={listCountWords({
                matching: String(rows.length),
                all: isNarrowed(controls.filters) ? entries.length : undefined,
            })}
            controls={controls}
            project={project}
            lead={
                <button type="button" className="work-link self-start text-xs" onClick={onClose}>
                    {back}
                </button>
            }
            hint={plannable ? "Drag one onto another day to move it." : undefined}
            rows={shown}
            error={null}
            busy={false}
            empty="Nothing sits on this day."
            // An empty due day offers the item it lacks; the other lenses name days a new item cannot take.
            emptyAction={
                kind === "due" ? (
                    <CreateAction
                        label="New item due this day"
                        prefill={project === undefined ? { due: day } : { due: day, project }}
                    />
                ) : undefined
            }
            more={
                rows.length > shown.length
                    ? {
                          shown: shown.length,
                          next: Math.min(LIST_STEP, rows.length - shown.length),
                          onMore: paging.more,
                      }
                    : undefined
            }
            draggable={plannable}
            onOpen={onOpen}
            mark="day"
        />
    );
}
