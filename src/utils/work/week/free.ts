/** The free time of a work day: working hours less meetings. Local time, so a day of a clock change has its true length. */
import { formatLocalDate, mondayOfWeek } from "@genesiscz/utils/date";

export interface BusyEvent {
    start: string;
    end: string;
    calendar: string;
    /** An all-day event says nothing about when somebody is busy. */
    allDay?: boolean;
}

export interface DayFree {
    day: string;
    past: boolean;
    meetings: { count: number; minutes: number };
    /** From now to the end of the working hours, less the meetings in that part. */
    freeMinutes: number;
}

/** The dates of the week of `anchor` whose weekday (1 is Monday) is a work day. */
export function workDays(anchor: Date, days: readonly number[]): Date[] {
    const monday = mondayOfWeek(anchor);
    return Array.from({ length: 7 }, (_, offset) => ({
        date: new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + offset),
        weekday: offset + 1,
    }))
        .filter(({ weekday }) => days.includes(weekday))
        .map(({ date }) => date);
}

function atClock(day: Date, clock: string): number {
    const [hours = 0, minutes = 0] = clock.split(":").map(Number);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes).getTime();
}

/** The minutes that the ranges cover inside [lo, hi]; overlaps count once. */
function covered(ranges: readonly (readonly [number, number])[], lo: number, hi: number): number {
    let end = lo;
    let total = 0;

    for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
        const start = Math.max(from, end);
        const stop = Math.min(to, hi);

        if (stop > start) {
            total += stop - start;
            end = stop;
        }
    }

    return Math.round(total / 60_000);
}

export function freeOfDay({
    day,
    from,
    to,
    events,
    calendars,
    now,
}: {
    day: Date;
    from: string;
    to: string;
    events: readonly BusyEvent[];
    /** Names that count; none named: every calendar. */
    calendars: readonly string[];
    now: Date;
}): DayFree {
    const open = atClock(day, from);
    const close = atClock(day, to);
    const wanted = new Set(calendars.map((name) => name.trim().toLowerCase()).filter((name) => name !== ""));
    const ranges = events
        .filter((event) => !event.allDay && (wanted.size === 0 || wanted.has(event.calendar.trim().toLowerCase())))
        .map((event) => [Date.parse(event.start), Date.parse(event.end)] as const)
        .filter(([start, end]) => end > open && start < close);
    const begins = Math.max(open, now.getTime());

    return {
        day: formatLocalDate(day),
        past: begins >= close,
        meetings: { count: ranges.length, minutes: covered(ranges, open, close) },
        freeMinutes: begins >= close ? 0 : Math.round((close - begins) / 60_000) - covered(ranges, begins, close),
    };
}
