// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/day.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The repository's noon-UTC day semantics: a day picked in any timezone is
// stored as that calendar day at 12:00Z so it never shifts. A leaf beside
// the range picker (ui/react/date-range-picker.tsx), so a row that only
// prints a date never loads the picker and its natural-date parser — the
// PM initial payload stays inside its budget (vt-1730).
//
// Polish loop 8 (K8-17, § L8 § 8; P360): DATES SPEAK ONE VOCABULARY, MONTH
// FIRST — "Nov 8", "Tue Nov 10", "Nov 8, 13:19", "November 2026", "Oct 29 →
// Nov 11" — in en-US names through cached formatters, never the browser's
// locale, never day first, never numerals. A calendar day (a date-only
// "2026-11-14" or the repository's noon-UTC stamp) reads as that day
// everywhere (isoToDay); any other instant reads in the viewer's zone.
// Another year's day carries its year ("Nov 8, 2025").

/** Calendar day (local) → the repository's RFC 3339 noon-UTC instant. */
export function dayToISO(day: Date): string {
  return new Date(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate(), 12)).toISOString();
}

/** RFC 3339 → the calendar day it names (UTC date parts, so a 12:00Z stamp
 *  reads as the same day everywhere). */
export function isoToDay(iso: string | null): Date | undefined {
  if (!iso) return undefined;
  const t = new Date(iso);
  if (!Number.isFinite(+t)) return undefined;
  return new Date(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
}

/** A date-only string, or a stamp at exactly noon UTC: a calendar day. */
const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}(?:T12:00(?::00(?:\.0+)?)?(?:Z|[+-]00:00))?$/;

/** What a printer reads: a calendar day as that day (local midnight), any
 *  other instant as itself; undefined for nothing or an unreadable value. */
function readDay(at: string | number | Date | null | undefined): Date | undefined {
  if (at === null || at === undefined || at === "") return undefined;
  if (typeof at === "string" && CALENDAR_DAY.test(at)) {
    const [y, m, d] = at.slice(0, 10).split("-").map(Number) as [number, number, number];
    return new Date(y, m - 1, d);
  }
  const t = at instanceof Date ? at : new Date(at);
  return Number.isFinite(+t) ? t : undefined;
}

// Shell and page bundles both import this leaf. Construct only the faces
// actually printed, not five Intl formatters each just to evaluate the module.
const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", o);
function face(options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat | undefined;
  return { format: (d: Date) => (formatter ??= fmt(options)).format(d) };
}
const MONTH_DAY = face({ month: "short", day: "numeric" });
const MONTH_DAY_YEAR = face({ month: "short", day: "numeric", year: "numeric" });
const WEEKDAY = face({ weekday: "short" });
const MONTH_YEAR = face({ month: "long", year: "numeric" });
const TIME = face({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const thisYear = (d: Date) => d.getFullYear() === new Date().getFullYear();

/** "Nov 8"; another year's "Nov 8, 2025". */
export function day(at: string | number | Date): string {
  const d = readDay(at);
  return d ? (thisYear(d) ? MONTH_DAY : MONTH_DAY_YEAR).format(d) : "";
}

/** The calendar day a value names (a date-only string or a noon-UTC stamp
 *  as that day, any other instant as itself); undefined for nothing or an
 *  unreadable value. For a printer that decides its own words ("Today"). */
export function calendarDay(at: string | number | Date | null | undefined): Date | undefined {
  return readDay(at);
}

/** "Nov 8" against `now`'s year, else "Nov 8, 2025": `day` for a caller
 *  with its own clock (a test, a frozen shot). */
export function dayAgainst(at: string | number | Date, now: Date): string {
  const d = readDay(at);
  return d ? (d.getFullYear() === now.getFullYear() ? MONTH_DAY : MONTH_DAY_YEAR).format(d) : "";
}

/** "Oct 21, 2026": the day with its year whatever the year — a labelled
 *  chronology ("Created Oct 21, 2026"). */
export function dayYear(at: string | number | Date): string {
  const d = readDay(at);
  return d ? MONTH_DAY_YEAR.format(d) : "";
}

/** "Fri": the weekday alone (a day within the coming week). */
export function weekdayName(at: string | number | Date): string {
  const d = readDay(at);
  return d ? WEEKDAY.format(d) : "";
}

/** "13:19" on the 24-hour clock: an instant's time here (a stamp is never
 *  read as a calendar day). */
export function clock(at: string | number | Date): string {
  const d = at instanceof Date ? at : new Date(at);
  return Number.isFinite(+d) ? TIME.format(d) : "";
}

// The exact instant's faces, made on first use (only tips and screen
// readers ask for them).
let seconds: Intl.DateTimeFormat | undefined;
let zone: Intl.DateTimeFormat | undefined;

/** "Wed Oct 21, 2026, 20:31:07 GMT+2": the exact instant to the second in
 *  the viewer's zone, month first — what a tip and a screen reader get. A
 *  noon-UTC stamp reads as the instant it is here, never as a day. */
export function instant(at: string | number | Date): string {
  const d = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(+d)) return "";
  seconds ??= fmt({ hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  zone ??= fmt({ timeZoneName: "short" });
  const tz = zone.formatToParts(d).find((p) => p.type === "timeZoneName")?.value;
  return `${WEEKDAY.format(d)} ${MONTH_DAY_YEAR.format(d)}, ${seconds.format(d)}${tz ? ` ${tz}` : ""}`;
}

/** "Tue Nov 10" (another year's "Tue Nov 10, 2025"). */
export function weekDay(at: string | number | Date): string {
  const d = readDay(at);
  return d ? `${WEEKDAY.format(d)} ${day(d)}` : "";
}

/** "Nov 8, 13:19" on the 24-hour clock (another year's "Nov 8, 2025, 13:19"). */
export function dayTime(at: string | number | Date): string {
  const d = readDay(at);
  return d ? `${day(d)}, ${TIME.format(d)}` : "";
}

/** "November 2026". */
export function month(at: string | number | Date): string {
  const d = readDay(at);
  return d ? MONTH_YEAR.format(d) : "";
}

/** "Oct 29 → Nov 11" — each end its own day, the year only where it is
 *  another year's. */
export function dayRange(from: string | number | Date, to: string | number | Date): string {
  const a = day(from), b = day(to);
  return a && b ? `${a} → ${b}` : a || b;
}

/** A calendar day's words (the stored noon-UTC day read as that day): the
 *  `day` face by default (polish loop 8, K8-17); `opts` picks other parts,
 *  still in en-US month-first names. */
export function formatDay(iso: string | null | undefined, opts?: Intl.DateTimeFormatOptions): string {
  const d = isoToDay(iso ?? null);
  if (!d) return "";
  return opts ? d.toLocaleDateString("en-US", opts) : day(d);
}
