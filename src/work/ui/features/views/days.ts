/**
 * Day arithmetic on "YYYY-MM-DD" strings for the calendar, the workload and the charts. A day is counted in UTC, so a
 * summer-time change never turns one day into two; "today" is the local day.
 */

const DAY_MS = 86_400_000;

function utc(day: string): number {
    const [year, month, date] = day.split("-").map(Number);
    // Date.UTC reads a year below 100 as 19xx; setUTCFullYear keeps it.
    return new Date(0).setUTCFullYear(year ?? 1970, (month ?? 1) - 1, date ?? 1);
}

function keyOf(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

export function isDay(value: unknown): value is string {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** The local day of a moment. */
export function localDay(now: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function addDays(day: string, count: number): string {
    return keyOf(utc(day) + count * DAY_MS);
}

/** Whole days from a to b (b later: positive). */
export function daysBetween(a: string, b: string): number {
    return Math.round((utc(b) - utc(a)) / DAY_MS);
}

/** 0 for Monday up to 6 for Sunday. */
export function weekdayOf(day: string): number {
    return (new Date(utc(day)).getUTCDay() + 6) % 7;
}

/** The Monday of the day's week. */
export function weekOf(day: string): string {
    return addDays(day, -weekdayOf(day));
}

export function isWeekend(day: string): boolean {
    return weekdayOf(day) >= 5;
}

/** "2026-12" of a day. */
export function monthOf(day: string): string {
    return day.slice(0, 7);
}

export function addMonths(month: string, count: number): string {
    const [year, number] = month.split("-").map(Number);
    const index = (year ?? 1970) * 12 + (number ?? 1) - 1 + count;
    return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** Every day from a to b, both included. */
export function dayRange(from: string, to: string): string[] {
    const out: string[] = [];

    for (let day = from; day <= to; day = addDays(day, 1)) {
        out.push(day);
    }

    return out;
}

const MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "December 2026". */
export function monthLabel(month: string): string {
    const [year, number] = month.split("-").map(Number);
    return `${MONTHS[(number ?? 1) - 1]} ${year}`;
}

/** "7 Dec". */
export function shortDay(day: string): string {
    const [, month, date] = day.split("-").map(Number);
    return `${date} ${SHORT_MONTHS[(month ?? 1) - 1]}`;
}

export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
