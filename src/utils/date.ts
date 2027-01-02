/**
 * Shared date utilities -- browser-safe (no Node.js imports at top level).
 * For locale detection (requires Node.js), see ./date-locale.ts.
 */

/**
 * Parse a date string as UTC midnight, regardless of whether it contains a time part.
 * JS spec: "2026-03-02" → UTC, but "2026-03-02T00:00:00" → LOCAL time.
 * Stripping the time part ensures consistent UTC parsing.
 */
function parseUTCDate(s: string): Date {
    return new Date(s.split("T")[0]);
}

let _resolveLocale: (() => string) | undefined;

function resolveLocale(override?: string): string {
    if (override) {
        return override;
    }

    if (!_resolveLocale) {
        // Lazy require so Vite won't bundle node:child_process into client code. createRequire comes from
        // process.getBuiltinModule, not an import of node:module, so this file keeps no Node import; Vite's SSR
        // runner has no bare `require`.
        const requireLazy = process.getBuiltinModule("node:module").createRequire(import.meta.url);
        _resolveLocale = (requireLazy("./date-locale") as { getSystemLocale: () => string }).getSystemLocale;
    }

    return _resolveLocale();
}

// getSystemLocale uses node:child_process — import directly from ./date-locale
// when needed server-side. Do NOT re-export here (Vite would bundle it into client code).

// ============================================
// Locale-Aware Display Formatting
// ============================================

export type AbsoluteFormat =
    | "date" // "21. 3. 2026" (locale)
    | "time" // "20:53" (locale)
    | "datetime" // "21. 3. 2026 20:53" (locale)
    | "date-long" // "Saturday, 21 March 2026" (locale)
    | "date-short" // "21. 3." or "3/21" (locale, no year)
    | "datetime-long" // "Saturday, 21 March 2026, 20:53" (locale)
    | "weekday" // "Saturday" (locale)
    | "month-day" // "Mar 21" or "21. bře" (locale)
    | "time-seconds"; // "20:53:12" (locale)

export type RelativeFormat =
    | "this-day" // relative only within today, absolute otherwise
    | "two-days" // relative within 48h, absolute otherwise
    | "always-relative-short" // "2h ago", "3d ago"
    | "always-relative-long"; // "2 hours 30 minutes ago", shows seconds if < 1 min

export interface FormatDateTimeOptions {
    /** Show relative time. Controls the threshold for relative display. */
    relative?: RelativeFormat;
    /** Show absolute time. Controls the detail level. Default: "datetime" */
    absolute?: AbsoluteFormat;
    /**
     * When both relative and absolute are requested, which comes first?
     * Default: "absolute" → "22. 3. 2026, 20:04 (1h ago)"
     * "relative" → "1h ago (22. 3. 2026, 20:04)"
     */
    first?: "absolute" | "relative";
    /** Override locale (default: system locale via getSystemLocale()) */
    locale?: string;
}

/**
 * Format a date/time for CLI display using system locale.
 *
 * - `{ absolute: "datetime" }` → "21. 3. 2026 20:53" (locale-formatted)
 * - `{ relative: "two-days" }` → "2 hours ago" or absolute if older
 * - `{ relative: "two-days", absolute: "datetime" }` → "22. 3. 2026, 20:53 (2h ago)"
 * - `{ relative: "two-days", absolute: "datetime", first: "relative" }` → "2h ago (22. 3. 2026, 20:53)"
 * - No options → defaults to `{ absolute: "datetime" }`
 */
export function formatDateTime(date: Date | string | number, options: FormatDateTimeOptions = {}): string {
    const d = date instanceof Date ? date : new Date(date);
    const locale = resolveLocale(options.locale);
    const now = new Date();

    const hasRelative = options.relative !== undefined;
    const hasAbsolute = options.absolute !== undefined;

    if (!hasRelative && !hasAbsolute) {
        return absoluteFormat(d, "datetime", locale);
    }

    const relativeStr = hasRelative ? relativeFormat(d, now, options.relative!) : null;
    const absoluteStr = hasAbsolute ? absoluteFormat(d, options.absolute!, locale) : null;

    if (relativeStr && absoluteStr) {
        const first = options.first ?? "absolute";

        if (first === "relative") {
            return `${relativeStr} (${absoluteStr})`;
        }

        return `${absoluteStr} (${relativeStr})`;
    }

    if (hasRelative && !hasAbsolute) {
        return relativeStr ?? absoluteFormat(d, "datetime", locale);
    }

    return absoluteStr ?? absoluteFormat(d, "datetime", locale);
}

// ---- Absolute ----

const ABSOLUTE_OPTIONS: Record<AbsoluteFormat, Intl.DateTimeFormatOptions> = {
    date: { year: "numeric", month: "numeric", day: "numeric" },
    time: { hour: "2-digit", minute: "2-digit" },
    datetime: {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
    },
    "date-long": { weekday: "long", year: "numeric", month: "long", day: "numeric" },
    "date-short": { month: "numeric", day: "numeric" },
    "datetime-long": {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
    },
    weekday: { weekday: "long" },
    "month-day": { month: "short", day: "numeric" },
    "time-seconds": { hour: "2-digit", minute: "2-digit", second: "2-digit" },
};

function absoluteFormat(date: Date, format: AbsoluteFormat, locale: string): string {
    return new Intl.DateTimeFormat(locale, ABSOLUTE_OPTIONS[format]).format(date);
}

// ---- Relative ----

function relativeFormat(date: Date, now: Date, mode: RelativeFormat): string | null {
    const diffMs = now.getTime() - date.getTime();
    const isFuture = diffMs < 0;
    const absDiffMs = Math.abs(diffMs);

    const seconds = Math.floor(absDiffMs / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    const suffix = isFuture ? "from now" : "ago";

    switch (mode) {
        case "this-day": {
            if (!isSameCalendarDay(date, now)) {
                return null;
            }

            break;
        }

        case "two-days": {
            if (absDiffMs > 48 * 60 * 60 * 1000) {
                return null;
            }

            break;
        }

        case "always-relative-short":
        case "always-relative-long":
            break;
    }

    if (mode === "always-relative-long") {
        return relativeFormatLong(days, hours, minutes, seconds, suffix);
    }

    return relativeFormatShort(days, hours, minutes, seconds, suffix);
}

function relativeFormatLong(days: number, hours: number, minutes: number, seconds: number, suffix: string): string {
    if (seconds < 60) {
        return `${seconds} second${seconds !== 1 ? "s" : ""} ${suffix}`;
    }

    if (minutes < 60) {
        const remSec = seconds % 60;
        const parts = [`${minutes} minute${minutes !== 1 ? "s" : ""}`];

        if (remSec > 0) {
            parts.push(`${remSec} second${remSec !== 1 ? "s" : ""}`);
        }

        return `${parts.join(" ")} ${suffix}`;
    }

    if (hours < 24) {
        const remMin = minutes % 60;
        const parts = [`${hours} hour${hours !== 1 ? "s" : ""}`];

        if (remMin > 0) {
            parts.push(`${remMin} minute${remMin !== 1 ? "s" : ""}`);
        }

        return `${parts.join(" ")} ${suffix}`;
    }

    const remHours = hours % 24;
    const parts = [`${days} day${days !== 1 ? "s" : ""}`];

    if (remHours > 0) {
        parts.push(`${remHours} hour${remHours !== 1 ? "s" : ""}`);
    }

    return `${parts.join(" ")} ${suffix}`;
}

function relativeFormatShort(days: number, hours: number, minutes: number, seconds: number, suffix: string): string {
    if (seconds < 60) {
        return `${seconds}s ${suffix}`;
    }

    if (minutes < 60) {
        return `${minutes}m ${suffix}`;
    }

    if (hours < 24) {
        return `${hours}h ${suffix}`;
    }

    return `${days}d ${suffix}`;
}

function isSameCalendarDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

// ============================================
// Date Parsing & Calendar Utilities
// ============================================

/**
 * Parse a date string (e.g. "YYYY-MM-DD") and throw on invalid input.
 */
export function parseDate(value: string): Date {
    const d = new Date(value);

    if (Number.isNaN(d.getTime())) {
        throw new Error(`Invalid date: ${value}`);
    }

    return d;
}

/** Local midnight of `now`'s day. */
export function startOfDay(now = new Date()): Date {
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    return day;
}

/** A real day: `new Date` and `Date.parse` roll month 13 or February 30 into another date instead of failing. */
function isCalendarDay(year: number, month: number, day: number): boolean {
    // setUTCFullYear, not Date.UTC: Date.UTC reads years 0-99 as 1900-1999.
    const at = new Date(0);
    at.setUTCFullYear(year, month - 1, day);
    return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day;
}

/** True for a real day written YYYY-MM-DD. */
export function isIsoDay(value: string): boolean {
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return day !== null && isCalendarDay(Number(day[1]), Number(day[2]), Number(day[3]));
}

/** Local midnight of a checked calendar day; `new Date(y, m, d)` would move years 0-99 to 1900-1999. */
function localMidnight(year: number, month: number, day: number): Date {
    const at = new Date(0);
    at.setFullYear(year, month - 1, day);
    at.setHours(0, 0, 0, 0);
    return at;
}

/**
 * `--since`: undefined = midnight, `HH:MM` = that time today, else an ISO date or time; null when
 * unreadable. `Date.parse` alone takes "9" and "Sep 24" as dates in 2001, and `setHours` rolls
 * "25:99" into tomorrow, so both forms are checked before they are read.
 */
export function parseSince(value: string | undefined, now = new Date()): Date | null {
    if (!value) {
        return startOfDay(now);
    }

    const text = value.trim();
    const clock = /^(\d{1,2}):(\d{2})$/.exec(text);

    if (clock) {
        const hours = Number(clock[1]);
        const minutes = Number(clock[2]);

        if (hours > 23 || minutes > 59) {
            return null;
        }

        const at = startOfDay(now);
        at.setHours(hours, minutes);
        return at;
    }

    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);

    if (day) {
        // A bare date is that day's local midnight, like the default; `Date.parse` would read UTC.
        const [year, month, date] = [Number(day[1]), Number(day[2]), Number(day[3])];
        return isCalendarDay(year, month, date) ? localMidnight(year, month, date) : null;
    }

    const stamp = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
        text
    );

    if (!stamp || !isCalendarDay(Number(stamp[1]), Number(stamp[2]), Number(stamp[3]))) {
        return null;
    }

    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? new Date(parsed) : null;
}

/** `--until`: undefined = now; else the `--since` grammar. A bare date means the end of that day. */
export function parseUntil(value: string | undefined, now = new Date()): Date | null {
    if (!value) {
        return now;
    }

    const parsed = parseSince(value, now);

    if (parsed && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
        parsed.setDate(parsed.getDate() + 1);
        return new Date(parsed.getTime() - 1);
    }

    return parsed;
}

/**
 * Get the date range for a given month.
 * @param month - Month in "YYYY-MM" format
 * @returns Object with `since` (first day) and `upto` (last day) in "YYYY-MM-DD" format
 */
export function getMonthDateRange(month: string): { since: string; upto: string } {
    const [year, monthNum] = month.split("-").map(Number);

    const since = `${year}-${String(monthNum).padStart(2, "0")}-01`;
    const lastDay = new Date(year, monthNum, 0).getDate();
    const upto = `${year}-${String(monthNum).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

    return { since, upto };
}

/**
 * Get all dates in a month as an array of "YYYY-MM-DD" strings.
 * @param month - Month in "YYYY-MM" format
 */
/**
 * Format a Date to "YYYY-MM-DD".
 */
export function formatDate(d: Date): string {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Format a Date to "YYYY-MM-DD" using local timezone.
 */
export function formatLocalDate(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Local midnight of the Monday of `date`'s week. */
export function mondayOfWeek(date: Date): Date {
    const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    // getDay(): Sunday=0 … Saturday=6; Monday-start offset.
    const offset = (midnight.getDay() + 6) % 7;
    midnight.setDate(midnight.getDate() - offset);

    return midnight;
}

interface LocalDateTimeOptions {
    seconds?: boolean;
}

interface LocalFileTimestampOptions {
    separator?: "T" | "_";
    milliseconds?: boolean;
}

function coerceDate(date: Date | string | number): Date {
    return date instanceof Date ? date : new Date(date);
}

/**
 * Format a date/time as a local, sortable timestamp for CLI display.
 *
 * Use this instead of `toISOString().slice(...).replace("T", " ")` when the
 * string is shown to humans. ISO strings are UTC and look like local time after
 * slicing, which creates timezone-skewed output.
 */
export function formatLocalDateTimeStamp(date: Date | string | number, options: LocalDateTimeOptions = {}): string {
    const d = coerceDate(date);
    const h = String(d.getHours()).padStart(2, "0");
    const m = String(d.getMinutes()).padStart(2, "0");
    const s = String(d.getSeconds()).padStart(2, "0");
    const time = options.seconds === false ? `${h}:${m}` : `${h}:${m}:${s}`;

    return `${formatLocalDate(d)} ${time}`;
}

/**
 * Format a local timestamp safe for filenames/IDs.
 */
export function formatLocalFileTimestamp(
    date: Date | string | number = new Date(),
    options: LocalFileTimestampOptions = {}
): string {
    const d = coerceDate(date);
    const h = String(d.getHours()).padStart(2, "0");
    const m = String(d.getMinutes()).padStart(2, "0");
    const s = String(d.getSeconds()).padStart(2, "0");
    const ms = String(d.getMilliseconds()).padStart(3, "0");
    const separator = options.separator ?? "T";
    const suffix = options.milliseconds ? `-${ms}` : "";

    return `${formatLocalDate(d)}${separator}${h}-${m}-${s}${suffix}`;
}

/**
 * ISO 8601 in the local zone with its offset, e.g. `2026-11-02T15:00:54.219+01:00`.
 */
export function formatLocalIso(date: Date | string | number): string {
    const d = coerceDate(date);
    const pad = (value: number, width = 2) => String(value).padStart(width, "0");
    const offset = -d.getTimezoneOffset();
    const sign = offset >= 0 ? "+" : "-";
    const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;

    return `${formatLocalDate(d)}T${time}${zone}`;
}

export function formatLocalMonth(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * Get the ISO week (Mon–Sun) range for a given date.
 */
export function getWeekRange(date: Date): { start: Date; end: Date } {
    const d = new Date(date);
    const day = d.getUTCDay();
    const diff = d.getUTCDate() - day + (day === 0 ? -6 : 1);
    const start = new Date(d);
    start.setUTCDate(diff);
    start.setUTCHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setUTCDate(start.getUTCDate() + 6);
    return { start, end };
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * Add one day to a "YYYY-MM-DD" date string.
 */
export function addDay(date: string): string {
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() + 1);
    return formatDate(d);
}

/**
 * Subtract one day from a "YYYY-MM-DD" date string.
 */
export function subtractDay(date: string): string {
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() - 1);
    return formatDate(d);
}

/**
 * Test a date against a reporting period whose finish is EXCLUSIVE.
 *
 * Clarity timesheet periods and similar calendars share a boundary date: one period ends on
 * 2026-08-24 while the next starts on it. An inclusive comparison puts that day in both, so the
 * finish never counts. Accepts plain dates or ISO timestamps on any argument.
 *
 * 🛑 Feed this the EXCLUSIVE end. In Clarity that is `CarouselEntry.finish_date`. The timesheet's
 * own `timePeriodFinish` is INCLUSIVE and sits one day earlier for the same week, so passing it
 * here silently drops the last day of every period. Convert it with `addDay` first.
 */
export function isDateInHalfOpenRange(date: string, start: string, finish: string): boolean {
    const day = date.split("T")[0];

    return day >= start.split("T")[0] && day < finish.split("T")[0];
}

export interface PeriodDay {
    label: string;
    date: string;
    /** Day of week as JS reports it: 0 = Sunday, 1 = Monday. */
    dow: number;
}

/**
 * Get all days in a date range as labeled entries.
 * Start is inclusive, finish is exclusive (standard half-open interval).
 * Format: "YYYY-MM-DD".
 */
export function getDaysInPeriod(periodStart: string, periodFinish: string): PeriodDay[] {
    const start = parseUTCDate(periodStart);
    const finish = parseUTCDate(periodFinish);
    const days: PeriodDay[] = [];
    const current = new Date(start);

    while (current < finish) {
        const dow = current.getUTCDay();
        days.push({ label: `${DAY_NAMES[dow]} ${current.getUTCDate()}`, date: formatDate(current), dow });
        current.setUTCDate(current.getUTCDate() + 1);
    }

    return days;
}

/**
 * Days of a period whose finish is INCLUSIVE, which is how Clarity's `timePeriodFinish` reports
 * the last day of a week. Use `getDaysInPeriod` for an exclusive end such as the carousel's
 * `finish_date`; mixing the two silently drops or adds a day of hours.
 */
export function getDaysInPeriodInclusive(periodStart: string, periodFinishInclusive: string): PeriodDay[] {
    return getDaysInPeriod(periodStart, `${addDay(periodFinishInclusive.split("T")[0])}T00:00:00`);
}

/**
 * Convert minutes to seconds.
 */
export function minutesToSeconds(minutes: number): number {
    return minutes * 60;
}

/**
 * Build a per-day value array for every day in a half-open [start, finish) period.
 * Returns one entry per day with date string and computed value.
 */
export function buildDailyValues<T>(
    periodStart: string,
    periodFinish: string,
    getValue: (date: string) => T
): Array<{ date: string; iso: string; value: T }> {
    const result: Array<{ date: string; iso: string; value: T }> = [];
    const start = parseUTCDate(periodStart);
    const end = parseUTCDate(periodFinish);
    const current = new Date(start);

    while (current < end) {
        const dateStr = formatDate(current);
        result.push({ date: dateStr, iso: `${dateStr}T00:00:00`, value: getValue(dateStr) });
        current.setUTCDate(current.getUTCDate() + 1);
    }

    return result;
}

export function getDatesInMonth(month: string): string[] {
    const { since, upto } = getMonthDateRange(month);
    const dates: string[] = [];

    const start = new Date(since);
    const end = new Date(upto);

    const current = new Date(start);
    while (current <= end) {
        dates.push(current.toISOString().split("T")[0]);
        current.setUTCDate(current.getUTCDate() + 1);
    }

    return dates;
}
