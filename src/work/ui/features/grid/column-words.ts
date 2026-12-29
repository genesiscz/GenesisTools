/**
 * The words of the grid's columns: the head, the Columns menu, the Settings page and the CSV export say the same word
 * for one column (W1-15, w_h1ccwkuh). Plain data, so the export reads it without the cells.
 */
import type { GridColumn } from "@app/work/ui/features/grid/rows";

/** One name for each column, in the head, the Columns menu and the Settings page (W1-15). */
export const COLUMN_LABEL: Record<GridColumn, string> = {
    type: "Type",
    ref: "Ref",
    title: "Title",
    state: "State",
    severity: "Severity",
    worker: "Worker",
    for: "For",
    assignee: "Assignee",
    waiting: "Waiting for",
    tags: "Tags",
    // The closed share below an item (done and dropped), in the Overview's word for the same measure (W-08).
    progress: "Closed",
    due: "Due",
    updated: "Updated",
    created: "Created",
    start: "Start",
    estimate: "Estimate",
    hours: "Hours",
    stateSince: "In state",
    parent: "Parent",
    project: "Project",
    // The day it closed; "Closed" is the share below an item.
    closed: "Closed on",
    waitingSince: "Waiting since",
    snoozedUntil: "Snoozed until",
};

/** What each column shows, for the Columns menu and the Settings page. */
/**
 * The words over a column whose whole name does not fit its default width (V-17): the head says the short word, and
 * its tooltip, its name for a screen reader and the Columns menu say the whole one. "Waiting" over a time reads as how
 * long the item waits, "Snoozed" over a day as the day it comes back.
 */
export const COLUMN_HEAD: Partial<Record<GridColumn, string>> = {
    // Beside the title's head, "Closed" read as a state or a day; the Columns menu and the CSV keep "Closed".
    progress: "Progress",
    waitingSince: "Waiting",
    snoozedUntil: "Snoozed",
};

/** The words a column's head shows. */
export function headWords(column: GridColumn): string {
    return COLUMN_HEAD[column] ?? COLUMN_LABEL[column];
}

export const COLUMN_DETAIL: Record<GridColumn, string> = {
    type: "The item's type as a glyph.",
    ref: "The item's id; a click copies it.",
    title: "The item's name. It always shows.",
    state: "Its state, with the verbs that change it.",
    severity: "How bad it is. A click changes it.",
    worker: "Who works on it now.",
    for: "Who it is for. A click changes it.",
    assignee: "Who should do it, known before anyone claims it. A click changes it.",
    waiting: "Whom it waits for, for what, and how long. A click changes who.",
    tags: "Its tags. A click changes them.",
    progress: "Items below it that are done or dropped, of all below it.",
    due: "The day it is due, coloured when it is overdue, today or soon. A click changes it.",
    updated: "When anything about it last changed; an open item quiet for long is marked.",
    created: "When it was added.",
    start: "The day the work starts.",
    estimate: "Its own estimate in hours. A click changes it.",
    hours: "Hours logged of the estimate, for it and everything below it.",
    stateSince: "How long it is in its state; a stale one is marked.",
    parent: "The item it hangs under.",
    project: "The project it belongs to.",
    closed: "When it was done or dropped.",
    waitingSince: "Since when it waits for someone; a long wait is marked.",
    snoozedUntil: "The day a snoozed item comes back to the list.",
};
