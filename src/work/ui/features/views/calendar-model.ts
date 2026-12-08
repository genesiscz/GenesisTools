/**
 * The calendar by due day (M2-16): a month of Monday-first weeks or one week, each day with the items due on it, the
 * start of a span, and in the week view every day a span covers. Overdue and unscheduled open items sit beside it.
 */
import { OPEN_STATES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { addDays, dayRange, isDay, monthOf, weekOf } from "./days";

export const CALENDAR_MODES = ["month", "week"] as const;
export type CalendarMode = (typeof CALENDAR_MODES)[number];

export type EntryRole = "due" | "start" | "span";

export interface CalendarEntry {
    node: OutlineNode;
    role: EntryRole;
}

const OPEN: ReadonlySet<string> = new Set(OPEN_STATES);

export function isOpenNode(node: Pick<OutlineNode, "state">): boolean {
    return OPEN.has(node.state);
}

/** The items of an outline read: the project rows of a read across projects are not items. */
export function itemNodes(nodes: readonly OutlineNode[]): OutlineNode[] {
    return nodes.filter((node) => node.type !== "project");
}

/** The Monday-first weeks that hold every day of the month. */
export function monthWeeks(month: string): string[][] {
    const first = `${month}-01`;
    const weeks: string[][] = [];

    for (let monday = weekOf(first); monthOf(monday) <= month || weeks.length === 0; monday = addDays(monday, 7)) {
        if (monthOf(monday) > month) {
            break;
        }

        weeks.push(dayRange(monday, addDays(monday, 6)));
    }

    return weeks;
}

export function weekDays(day: string): string[] {
    const monday = weekOf(day);
    return dayRange(monday, addDays(monday, 6));
}

const ROLE_ORDER: Record<EntryRole, number> = { due: 0, start: 1, span: 2 };

/**
 * The entries of each shown day. An item is due on its due day; an item with an earlier start also starts on its
 * start day, and the week view marks each day between as part of its span.
 */
export function entriesByDay(
    nodes: readonly OutlineNode[],
    days: readonly string[],
    mode: CalendarMode
): Map<string, CalendarEntry[]> {
    const shown = new Set(days);
    const out = new Map<string, CalendarEntry[]>(days.map((day) => [day, []]));
    const add = (day: string, entry: CalendarEntry) => {
        if (shown.has(day)) {
            out.get(day)?.push(entry);
        }
    };

    for (const node of itemNodes(nodes)) {
        const due = isDay(node.due) ? node.due : undefined;
        const start = isDay(node.start) ? node.start : undefined;

        if (due !== undefined) {
            add(due, { node, role: "due" });
        }

        if (start === undefined || (due !== undefined && start >= due)) {
            continue;
        }

        add(start, { node, role: "start" });

        if (mode === "week" && due !== undefined) {
            for (const day of days) {
                if (day > start && day < due) {
                    add(day, { node, role: "span" });
                }
            }
        }
    }

    for (const list of out.values()) {
        list.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.node.title.localeCompare(b.node.title));
    }

    return out;
}

/** Open items whose due day has passed, the oldest first. */
export function overdueNodes(nodes: readonly OutlineNode[], today: string): OutlineNode[] {
    return itemNodes(nodes)
        .filter((node) => isOpenNode(node) && isDay(node.due) && node.due < today)
        .sort((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
}

/** Open items with no due day: the ones a drag onto a day plans. */
export function unscheduledNodes(nodes: readonly OutlineNode[]): OutlineNode[] {
    return itemNodes(nodes).filter((node) => isOpenNode(node) && !isDay(node.due));
}
