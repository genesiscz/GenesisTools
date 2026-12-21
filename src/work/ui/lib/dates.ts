/**
 * The one date format of the dashboard (W1-37) and the date words a person may type ("tomorrow", "fri", "+3d",
 * "dec 20", "2026-12-20"). The store keeps a day as YYYY-MM-DD and a moment as an ISO timestamp; a day is read in
 * the local calendar, never shifted by the time zone.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
/** The words a person may type for each weekday and month, Sunday and January first. */
const WEEKDAY_WORDS: readonly (readonly string[])[] = [
    ["sun", "sunday"],
    ["mon", "monday"],
    ["tue", "tues", "tuesday"],
    ["wed", "weds", "wednesday"],
    ["thu", "thur", "thurs", "thursday"],
    ["fri", "friday"],
    ["sat", "saturday"],
];
const MONTH_WORDS: readonly (readonly string[])[] = [
    ["jan", "january"],
    ["feb", "february"],
    ["mar", "march"],
    ["apr", "april"],
    ["may"],
    ["jun", "june"],
    ["jul", "july"],
    ["aug", "august"],
    ["sep", "sept", "september"],
    ["oct", "october"],
    ["nov", "november"],
    ["dec", "december"],
];
const DAY_MS = 86_400_000;

export type DateStyle = "day" | "dayTime" | "relative";

/** A YYYY-MM-DD day as a local date at midnight; a timestamp as itself; undefined when it is not a date. */
function dateOf(iso: string): Date | undefined {
    const day = /^(\d{4})-(\d{2})-(\d{2})(?=$|[T ])/.exec(iso);

    if (day !== null) {
        // `new Date` rolls "2026-02-30" over to March; such a text is not a date.
        const valid = validDay(Number(day[1]), Number(day[2]) - 1, Number(day[3]));

        if (valid === undefined || day[0] === iso) {
            return valid;
        }
    }

    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

/** The local YYYY-MM-DD of a date. */
export function dayKey(date: Date): string {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function startOfDay(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date: Date, days: number): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function dayLabel(date: Date, now: Date): string {
    const label = `${MONTHS[date.getMonth()]} ${date.getDate()}`;
    return date.getFullYear() === now.getFullYear() ? label : `${label}, ${date.getFullYear()}`;
}

/** Whole calendar days from `now` to `date` (negative in the past). */
function daysBetween(now: Date, date: Date): number {
    return Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / DAY_MS);
}

/**
 * "Dec 18" (with the year when it is another year), "Dec 18, 20:26", or relative: "now", "5 min ago", "3 h ago",
 * "yesterday", "4 d ago", "tomorrow", "in 3 d"; a relative date further than two weeks away is a day. Text that is
 * not a date comes back as it was.
 */
export function formatDate(iso: string, style: DateStyle, now: Date = new Date()): string {
    const date = dateOf(iso);

    if (date === undefined) {
        return iso;
    }

    const isDay = /^\d{4}-\d{2}-\d{2}$/.test(iso);

    if (style === "day") {
        return dayLabel(date, now);
    }

    if (style === "dayTime") {
        return isDay
            ? dayLabel(date, now)
            : `${dayLabel(date, now)}, ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    const days = daysBetween(now, date);

    if (!isDay && days === 0) {
        const minutes = Math.round((now.getTime() - date.getTime()) / 60_000);

        if (Math.abs(minutes) < 1) {
            return "now";
        }

        if (Math.abs(minutes) < 60) {
            return minutes > 0 ? `${minutes} min ago` : `in ${-minutes} min`;
        }

        const hours = Math.round(minutes / 60);
        return hours > 0 ? `${hours} h ago` : `in ${-hours} h`;
    }

    if (days === 0) {
        return "today";
    }

    if (days === -1) {
        return "yesterday";
    }

    if (days === 1) {
        return "tomorrow";
    }

    if (Math.abs(days) <= 14) {
        return days < 0 ? `${-days} d ago` : `in ${days} d`;
    }

    return dayLabel(date, now);
}

function monthIndex(word: string): number {
    return MONTH_WORDS.findIndex((words) => words.includes(word.toLowerCase()));
}

function validDay(year: number, month: number, day: number): Date | undefined {
    const date = new Date(year, month, day);
    return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day ? date : undefined;
}

/** A day with no year: this year, or next year when it already passed. */
function nextYearly(month: number, day: number, today: Date): Date | undefined {
    const date = validDay(today.getFullYear(), month, day);

    if (date === undefined) {
        return undefined;
    }

    return date < startOfDay(today) ? validDay(today.getFullYear() + 1, month, day) : date;
}

/**
 * The day a person typed, as YYYY-MM-DD; null for a cleared field ("", "none", "no date"); undefined for text that
 * is not a date. Words: today, tomorrow, yesterday, a weekday ("fri" is the next Friday, today included; "next fri"
 * is after today), "next week" (Monday), "end of month" or "eom", "+3d", "+2w", "+1m", "in 3 days", "dec 20",
 * "20 dec", "20.12.2026", "20.12.", "2026-12-20".
 */
export function parseDateInput(text: string, today: Date = new Date()): string | null | undefined {
    const typed = text.trim().toLowerCase().replace(/\s+/g, " ");
    const base = startOfDay(today);

    if (typed === "" || typed === "none" || typed === "no date" || typed === "clear") {
        return null;
    }

    if (["today", "tod", "now"].includes(typed)) {
        return dayKey(base);
    }

    if (["tomorrow", "tom", "tmr"].includes(typed)) {
        return dayKey(addDays(base, 1));
    }

    if (typed === "yesterday") {
        return dayKey(addDays(base, -1));
    }

    if (typed === "next week") {
        const ahead = (8 - base.getDay()) % 7 || 7;
        return dayKey(addDays(base, ahead));
    }

    if (typed === "eom" || typed === "end of month") {
        return dayKey(new Date(base.getFullYear(), base.getMonth() + 1, 0));
    }

    const weekday = /^(next )?([a-z]{2,9})$/.exec(typed);

    if (weekday !== null) {
        const index = WEEKDAY_WORDS.findIndex((words) => words.includes(weekday[2] ?? ""));

        if (index >= 0) {
            const strict = weekday[1] !== undefined;
            let ahead = (index - base.getDay() + 7) % 7;

            if (strict && ahead === 0) {
                ahead = 7;
            }

            return dayKey(addDays(base, ahead));
        }
    }

    const offset = /^(?:\+|in )?(\d{1,3}) ?(d|day|days|w|wk|week|weeks|m|mo|month|months)$/.exec(typed);

    if (offset !== null && (typed.startsWith("+") || typed.startsWith("in ") || /^\d+ ?[a-z]+$/.test(typed))) {
        const count = Number(offset[1]);
        const unit = offset[2] ?? "d";

        if (unit.startsWith("w")) {
            return dayKey(addDays(base, count * 7));
        }

        if (unit.startsWith("m")) {
            const date = new Date(base.getFullYear(), base.getMonth() + count, base.getDate());
            return dayKey(date);
        }

        return dayKey(addDays(base, count));
    }

    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(typed);

    if (iso !== null) {
        const date = validDay(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
        return date === undefined ? undefined : dayKey(date);
    }

    const dotted = /^(\d{1,2})\.(\d{1,2})\.(\d{4})?$/.exec(typed);

    if (dotted !== null) {
        const day = Number(dotted[1]);
        const month = Number(dotted[2]) - 1;
        const date = dotted[3] === undefined ? nextYearly(month, day, base) : validDay(Number(dotted[3]), month, day);
        return date === undefined ? undefined : dayKey(date);
    }

    const monthFirst = /^([a-z]{3,9}) (\d{1,2})(?:,? (\d{4}))?$/.exec(typed);
    const dayFirst = /^(\d{1,2}) ([a-z]{3,9})(?:,? (\d{4}))?$/.exec(typed);
    const named = monthFirst ?? dayFirst;

    if (named !== null) {
        const monthWord = monthFirst !== null ? named[1] : named[2];
        const dayWord = monthFirst !== null ? named[2] : named[1];
        const month = monthIndex(monthWord ?? "");

        if (month < 0) {
            return undefined;
        }

        const day = Number(dayWord);
        const date = named[3] === undefined ? nextYearly(month, day, base) : validDay(Number(named[3]), month, day);
        return date === undefined ? undefined : dayKey(date);
    }

    return undefined;
}

/** A range typed as "a - b", "a to b" or "a..b"; each side as parseDateInput reads it. Undefined when not a range. */
export function parseDateRange(text: string, today: Date = new Date()): { start: string; due: string } | undefined {
    const parts = text.split(/\s+(?:-|to)\s+|\.\./);

    if (parts.length !== 2) {
        return undefined;
    }

    const start = parseDateInput(parts[0] ?? "", today);
    const due = parseDateInput(parts[1] ?? "", today);

    if (typeof start !== "string" || typeof due !== "string") {
        return undefined;
    }

    return start <= due ? { start, due } : { start: due, due: start };
}

/** The value of a range field: "start/due" (an ISO 8601 interval of two days). */
export function rangeValue(range: { start: string; due: string }): string {
    return `${range.start}/${range.due}`;
}

export function rangeOf(value: string | undefined): { start: string; due: string } | undefined {
    const [start, due] = (value ?? "").split("/");
    return start && due ? { start, due } : undefined;
}
