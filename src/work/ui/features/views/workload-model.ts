/**
 * The workload (M2-17, M3-25): the estimated hours of open items per person per week. An item with a start and a due
 * day spreads its estimate evenly over the working days between them; one with a single day puts it all in that
 * day's week. Days before the first shown week fall into "Overdue", days after the last into "Later", items with no
 * day into "No dates". A parent's own estimate counts only while nothing below it has one, so no hour counts twice.
 */
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { addDays, daysBetween, isDay, isWeekend, weekOf } from "./days";

/** The week counts the workload page offers. It lives here so the route reads it without loading the page (W3-49). */
export const WORKLOAD_WEEKS = [4, 8, 12] as const;

export const LOAD_BY = ["worker", "for"] as const;
export type LoadBy = (typeof LOAD_BY)[number];

export const OVERDUE = "overdue";
export const LATER = "later";
export const NO_DATES = "none";

/** Work still to do: a fixed item waits only for the owner's confirm. */
const PLANNED: ReadonlySet<string> = new Set(["spotted", "open", "active", "reopened"]);

export interface LoadShare {
    node: OutlineNode;
    hours: number;
}

export interface LoadRow {
    /** The worker id or the owner name; "" for nobody. */
    person: string;
    /** Column key (a Monday, OVERDUE, LATER or NO_DATES) to the shares in it. */
    cells: Map<string, LoadShare[]>;
    total: number;
}

export function weekColumns(from: string, count: number): string[] {
    const monday = weekOf(from);
    return Array.from({ length: count }, (_, index) => addDays(monday, index * 7));
}

function earlier(a: string, b: string): string {
    return a < b ? a : b;
}

function later(a: string, b: string): string {
    return a > b ? a : b;
}

/** Every day from a to b, both included. */
function daysIn(from: string, to: string): number {
    return daysBetween(from, to) + 1;
}

/** Monday to Friday from a to b, both included: whole weeks by arithmetic, the rest day by day. */
function weekdaysIn(from: string, to: string): number {
    const days = daysIn(from, to);
    let count = Math.floor(days / 7) * 5;

    for (let at = 0; at < days % 7; at++) {
        count += isWeekend(addDays(from, at)) ? 0 : 1;
    }

    return count;
}

/** The hours of one item per column. */
export function spreadHours(node: OutlineNode, weeks: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    const hours = node.estimate ?? 0;
    const start = isDay(node.start) ? node.start : undefined;
    const due = isDay(node.due) ? node.due : undefined;
    const first = weeks[0];
    const last = weeks.at(-1);
    const columnOf = (day: string): string => {
        if (first === undefined || last === undefined) {
            return NO_DATES;
        }

        if (day < first) {
            return OVERDUE;
        }

        return day >= addDays(last, 7) ? LATER : weekOf(day);
    };
    const add = (column: string, value: number) => out.set(column, (out.get(column) ?? 0) + value);

    if (hours <= 0) {
        return out;
    }

    if (start !== undefined && due !== undefined && start <= due) {
        // The span is counted per column, not day by day: a plan of years costs what a plan of a week does.
        const working = weekdaysIn(start, due);
        const count = working > 0 ? weekdaysIn : daysIn;
        const total = count(start, due);
        const share = (column: string, from: string, to: string) => {
            const days = from <= to ? count(from, to) : 0;

            if (days > 0) {
                add(column, (hours * days) / total);
            }
        };

        if (first === undefined || last === undefined) {
            share(NO_DATES, start, due);
            return out;
        }

        const end = addDays(last, 7);
        share(OVERDUE, start, earlier(due, addDays(first, -1)));

        for (const week of weeks) {
            share(week, later(start, week), earlier(due, addDays(week, 6)));
        }

        share(LATER, later(start, end), due);
        return out;
    }

    const day = due ?? start;
    add(day === undefined ? NO_DATES : columnOf(day), hours);
    return out;
}

export function personOf(node: OutlineNode, by: LoadBy): string {
    return (by === "worker" ? node.worker : node.for) ?? "";
}

/**
 * The refs with an estimated item of work still to do somewhere below them in the read. A closed item's estimate counts
 * in no row, so it must not take its parent's hours away.
 */
export function estimatedAbove(nodes: readonly OutlineNode[]): Set<string> {
    const out = new Set<string>();

    for (const node of nodes) {
        if (!PLANNED.has(node.state) || (node.estimate ?? 0) <= 0) {
            continue;
        }

        // Every place of the item counts (its epic and its handoff), and a place's key is its path from the root.
        for (const up of node.key.split(">").slice(0, -1)) {
            out.add(up);
        }
    }

    return out;
}

/** One row per person with planned hours, the busiest first, nobody's work last. */
export function workloadRows(nodes: readonly OutlineNode[], by: LoadBy, weeks: readonly string[]): LoadRow[] {
    const rows = new Map<string, LoadRow>();
    const covered = estimatedAbove(nodes);
    const seen = new Set<string>();

    for (const node of nodes) {
        // A member of a handoff shows twice in the outline; its hours count once.
        if (
            node.type === "project" ||
            !PLANNED.has(node.state) ||
            (node.estimate ?? 0) <= 0 ||
            covered.has(node.ref) ||
            seen.has(node.ref)
        ) {
            continue;
        }

        seen.add(node.ref);

        const person = personOf(node, by);
        const row = rows.get(person) ?? { person, cells: new Map<string, LoadShare[]>(), total: 0 };

        for (const [column, hours] of spreadHours(node, weeks)) {
            const list = row.cells.get(column) ?? [];
            list.push({ node, hours });
            row.cells.set(column, list);
            row.total += hours;
        }

        rows.set(person, row);
    }

    return [...rows.values()].sort((a, b) => {
        if ((a.person === "") !== (b.person === "")) {
            return a.person === "" ? 1 : -1;
        }

        return b.total - a.total || a.person.localeCompare(b.person);
    });
}

export function cellHours(shares: readonly LoadShare[] | undefined): number {
    return (shares ?? []).reduce((sum, share) => sum + share.hours, 0);
}

/** "12.5 h", "0.5 h"; the nearest half hour. */
export function hoursLabel(hours: number): string {
    const half = Math.round(hours * 2) / 2;
    return `${half % 1 === 0 ? half.toFixed(0) : half.toFixed(1)} h`;
}

export type LoadTone = "quiet" | "ok" | "warn" | "danger";

/** Against a week's capacity: over it is danger, from 80% warm. */
export function loadTone(hours: number, capacity: number): LoadTone {
    if (hours <= 0) {
        return "quiet";
    }

    if (capacity <= 0) {
        return "ok";
    }

    return hours > capacity ? "danger" : hours >= capacity * 0.8 ? "warn" : "ok";
}
