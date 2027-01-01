/** The lists a routine tells: read from the store at that moment, never kept. */
import type { Database } from "bun:sqlite";
import { formatLocalDate } from "@genesiscz/utils/date";
import type { Item } from "../model/item";
import { SEVERITIES, type Severity } from "../model/vocab";
import { waitsForOwner } from "../model/wait";
import { selectAllItems } from "../store/view";
import type { RoutineListName } from "./shapes";

/** A wait for somebody else is worth a line after this many days. */
export const LONG_WAIT_DAYS = 3;
const OPEN = ["spotted", "open", "active", "fixed", "reopened"];

export interface RoutineLine {
    ref: string;
    title: string;
    project: string;
    /** "due 2026-12-30", "Petr, since 2026-12-12", "Design review". */
    note: string | null;
}

export interface RoutineList {
    heading: string;
    lines: RoutineLine[];
}

export interface NextMeeting {
    id: string;
    title: string;
    start: Date;
    link: string | null;
}

export interface ReadsContext {
    db: Database;
    now: Date;
    meeting: NextMeeting | null;
}

type ReadList = (open: readonly Item[], ctx: ReadsContext, only: string | null) => RoutineList;

const line = (item: Item, note: string | null): RoutineLine => ({
    ref: item.id,
    title: item.title,
    project: item.project,
    note,
});
/** What the rules of a day read of an item. A row that a server's list gave holds the same facts. */
export interface DayFacts {
    state: string;
    severity?: Severity | undefined;
    due?: string | undefined;
    /** For whom it waits. */
    waitsFor?: string | undefined;
}

const weight = ({ severity }: DayFacts) => (severity === undefined ? SEVERITIES.length : SEVERITIES.indexOf(severity));

/** Due, late or critical, the most important one first. Few items have a due day, so a critical one counts without it. */
export function dueOn<T>(rows: readonly T[], factsOf: (row: T) => DayFacts, today: string): { row: T; note: string }[] {
    return rows
        .flatMap((row) => {
            const facts = factsOf(row);
            const day = (facts.due ?? "9999").slice(0, 10);
            const late = day <= today;
            const judged = facts.state !== "spotted" && facts.state !== "fixed";
            return judged && (late || facts.severity === "critical")
                ? [{ row, facts, day, note: late ? `due ${day}` : "critical" }]
                : [];
        })
        .sort((a, b) => weight(a.facts) - weight(b.facts) || a.day.localeCompare(b.day))
        .map(({ row, note }) => ({ row, note }));
}

/** A finished item that the owner confirms, or one whose wait is for him. */
export const waitsHere = ({ state, waitsFor }: DayFacts) =>
    state === "fixed" || (waitsFor !== undefined && waitsForOwner(waitsFor));

const factsOf = ({ state, severity, fields }: Item): DayFacts => ({
    state,
    severity,
    due: fields.due,
    waitsFor: fields.waitingFor?.who,
});
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const LISTS: Readonly<Record<RoutineListName, ReadList>> = {
    today(open, { now }) {
        const due = dueOn(open, factsOf, formatLocalDate(now));
        return { heading: "Due today, late or critical", lines: due.map(({ row, note }) => line(row, note)) };
    },
    "waits-for-me"(open) {
        const mine = open.filter((item) => waitsHere(factsOf(item)));
        return {
            heading: "Waits for you",
            lines: mine.map((item) => line(item, item.state === "fixed" ? "to confirm" : "asked")),
        };
    },
    "waits-for-others"(open, { now }) {
        const before = new Date(now.getTime() - LONG_WAIT_DAYS * 86_400_000).toISOString();
        const waits = open.flatMap((item) => {
            const wait = item.fields.waitingFor;
            return wait !== undefined && !waitsForOwner(wait.who) && wait.since <= before ? [{ item, wait }] : [];
        });
        waits.sort((a, b) => a.wait.since.localeCompare(b.wait.since));
        return {
            heading: `You wait for longer than ${LONG_WAIT_DAYS} days`,
            lines: waits.map(({ item, wait }) =>
                line(item, `${wait.who}, since ${formatLocalDate(new Date(wait.since))}`)
            ),
        };
    },
    found(open, _ctx, only) {
        const found = open.flatMap((item) => {
            const { origin } = item.fields;
            const wanted = origin !== undefined && (only === null || origin.key.startsWith(`${only}:`));
            return wanted ? [{ item, origin }] : [];
        });
        found.sort((a, b) => a.origin.at.localeCompare(b.origin.at));
        return {
            heading: "Found and still open",
            lines: found.map(({ item, origin }) =>
                line(item, `${origin.place}, ${formatLocalDate(new Date(origin.at))}`)
            ),
        };
    },
    "done-today"(_open, { db, now }) {
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
        const done = selectAllItems(db, { states: ["done"], closedSince: midnight });
        done.sort((a, b) => b.updatedTs.localeCompare(a.updatedTs));
        return { heading: "Done today", lines: done.map((item) => line(item, null)) };
    },
    "last-time"(open, { meeting }) {
        const place = meeting?.title ?? "";
        const left = open.filter(({ fields }) => fields.origin !== undefined && sameName(fields.origin.place, place));
        return {
            heading: "Still open from the last time",
            lines: left.map(({ fields, ...item }) =>
                line(
                    { ...item, fields },
                    fields.origin === undefined ? null : formatLocalDate(new Date(fields.origin.at))
                )
            ),
        };
    },
};

function isListName(name: string): name is RoutineListName {
    return Object.hasOwn(LISTS, name);
}

export function readLists(reads: readonly string[], ctx: ReadsContext): RoutineList[] {
    const open = selectAllItems(ctx.db, { states: OPEN, snoozed: "hide" });
    return reads.flatMap((read) => {
        const [name = "", only = null] = read.split(":");
        return isListName(name) ? [LISTS[name](open, ctx, only)] : [];
    });
}
