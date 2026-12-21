// Copied from vitrinka/internal/web/src/kit/collection/values.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Value printers (Vitrinka for Teams D9, D12): how a property's value reads
// in a row, a card or a property block — one printer per kind, so a date, a
// person, a state or a count reads the same on every surface. Dates and
// counts read the key role (mono, tabular: the deeper round, D346), the
// key in --text-2, dates and counts in the faint ink. An unset value prints nothing: the row hides it and the property
// block folds it under "+ N more".
//
// Unify Phase 1 (DESIGN.md § Copy voice): every date here is month first
// through core/day.ts ("Oct 31", "Fri", "Tue Nov 10, 13:19") — never the
// browser's locale; a calendar day (a date-only string or a noon-UTC
// stamp) reads as that day everywhere.
import type { ReactNode } from "react";
import { NumberPop } from "../atoms/motion";
import { cn } from "../core/cn";
import { calendarDay, clock, day as dayWords, dayAgainst, weekDay, weekdayName } from "../core/day";

const day = 86_400_000;

/** "Today", "Tomorrow", "Fri", "Oct 31", "Oct 31, 2027" — the near reads
 *  as a word, the far as a month-first date (core/day.ts); `now` is
 *  injectable for tests. */
export function printDate(iso: string | undefined, now = new Date()): string {
  const d = calendarDay(iso);
  if (!d) return "";
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(d) - start(now)) / day);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  if (diff > 1 && diff < 7) return weekdayName(d);
  return dayAgainst(d, now);
}

/** A date standing alone (a cell, a fact value, a card's foot): the key
 *  role, tabular, in the faint ink (the deeper round, D346: ONE face per
 *  value kind). A host whose control prints the date itself (a picker's
 *  trigger) takes the same face through DATE_FACE. */
export const DATE_FACE = "[font:var(--t-id)] tabular-nums text-faint";

/** A count of points in words (P22-G1): "5 pt", "1.5 pt" — one decimal at
 *  most. Every host prints a task's or a sprint's points through it. */
export function pointsWords(n: number): string {
  return `${Math.round(n * 10) / 10} pt`;
}

/** THE points printer (P22-G1, D346, D354): "N pt" in the key role, faint,
 *  as a date standing alone; `over` the amber of a load past what a sprint
 *  usually finishes. A host whose cell or line already sets the key face
 *  (the List's points cell, a MetaLine mono part) prints `pointsWords`. */
export function PointsValue({ points, over, className }: { points: number; over?: boolean; className?: string }) {
  return <span className={cn("kit-points", DATE_FACE, over && "text-[var(--color-state-in_progress)]", className)}>{pointsWords(points)}</span>;
}

/** THE duration printer (P23-G4): a duration's words ("12h 30m") in the
 *  key role, faint, as a date standing alone; a re-read that changes them
 *  pops the digits on 02 (P22-M2), first paint stands still. The host
 *  writes the words: the kit owns no duration grammar. */
export function DurationValue({ value, className }: { value: string; className?: string }) {
  return <span className={cn(DATE_FACE, className)}><NumberPop value={value} /></span>;
}

export type DueTone = "overdue" | "soon" | "";

/** A deadline's tone, derived ONCE (G6): gone by is "overdue", within two
 *  days "soon". DateValue `due` reads it; a host that prints a word beside
 *  the date ("overdue") or tints a row reads it here, never its own copy. */
export function dueToneOf(iso: string | null | undefined, now = Date.now()): DueTone {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  if (t < now) return "overdue";
  if (t - now < 2 * 86_400_000) return "soon";
  return "";
}

/** The date face in a tone's ink: what a control that prints the date
 *  itself (a picker's trigger, the drawer's Due) takes, so it agrees with
 *  the List's cell and the Board card's foot. */
export function dateFace(tone: DueTone = ""): string {
  return cn(DATE_FACE, tone === "overdue" ? "text-[var(--color-type-bug)]" : tone === "soon" && "text-vk-foreground");
}

/** THE date printer (D346): the key role, faint; `overdue` in the bug hue,
 *  `soon` in --text. `due` says the date is an open deadline: the printer
 *  derives overdue / soon itself (dueToneOf), so every host agrees. `to`
 *  prints a range, "Oct 31 → Nov 13", each end its own day, the arrow the
 *  line's faint separator (RG2); one end alone prints by itself.
 *  `children` replaces the printed words where a surface keeps its own
 *  (the due cell's "Nov 9"), never the face. */
export function DateValue({ iso, to, due, overdue, soon, tip, children, className }: { iso?: string | null; /** The range's end: prints "from → to". */ to?: string | null; /** An open deadline: the tone derives from `iso`. */ due?: boolean; overdue?: boolean; soon?: boolean; /** The hover tip ("Due Nov 9"). */ tip?: string; children?: ReactNode; className?: string }) {
  const tone: DueTone = overdue ? "overdue" : soon ? "soon" : due ? dueToneOf(iso) : "";
  const at = iso ?? undefined;
  if (to !== undefined && children === undefined) {
    const a = at ? dayWords(at) : "", b = to ? dayWords(to) : "";
    if (!a && !b) return null;
    if (!a || !b) return <time dateTime={a ? at : to ?? undefined} data-tip={tip} className={cn("kit-date", dateFace(tone), className)}>{a || b}</time>;
    return (
      <span data-tip={tip} className={cn("kit-date kit-date-range whitespace-nowrap", dateFace(tone), className)}>
        <time dateTime={at}>{a}</time>
        <span className="kit-meta-sep text-faint"> →</span>{" "}
        <time dateTime={to ?? undefined}>{b}</time>
      </span>
    );
  }
  const text = children ?? printDate(at);
  if (text === null || text === undefined || text === "") return null;
  return (
    <time dateTime={at} data-tip={tip} className={cn("kit-date", dateFace(tone), className)}>
      {text}
    </time>
  );
}

/** A state as its dot and word; the dot's colour is the state's token. */
export function StateValue({ word, colour, className }: { word: string; colour?: string; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 [font:var(--t-ui)] text-vk-muted-foreground", className)}>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ background: colour ?? "var(--text-3)" }} />
      {word}
    </span>
  );
}

/** A count that changes when rows move between groups. */
export function CountValue({ n, className }: { n: number | undefined; className?: string }) {
  if (n === undefined) return null;
  return <span className={cn(DATE_FACE, className)}>{n}</span>;
}

/** A person: their atom (the caller's avatar) then the name. */
export function PersonValue({ name, avatar, className }: { name?: string; avatar?: ReactNode; className?: string }) {
  if (!name) return null;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 [font:var(--t-ui)] text-vk-muted-foreground", className)}>
      {avatar}
      <span className="truncate">{name}</span>
    </span>
  );
}

/** Up to `max` set values for a row's trailing meta: the rest live in the
 *  peek, never in a wider row. */
export function trailing<T>(values: (T | null | undefined | false | "")[], max = 3): T[] {
  // (GenesisTools) Zero is a set value: only the empty sentinels drop.
  return values.filter((v): v is T => v !== null && v !== undefined && v !== false && v !== "").slice(0, max);
}

const minute = 60_000;

/** How long ago, in ONE mono voice (polish loop 2, P93): "now" under a
 *  minute, "4m", "3h" within the day, the weekday within the week ("Thu"),
 *  else the date ("Oct 29", with the year once it is another year's).
 *  `now` is injectable for tests and frozen shots.
 *
 *  Polish loop 8 (K8-25, P368): a FUTURE instant is never "now" — past the
 *  minute a clock may skew by, it prints its distance ("in 5m", "in 3h",
 *  "in 2d") within the week, else its day ("Nov 14"). */
export function formatAge(at: string | number | Date | undefined, now: Date = new Date()): string {
  if (at === undefined || at === "") return "";
  const d = at instanceof Date ? at : new Date(at);
  const t = d.getTime();
  if (Number.isNaN(t)) return "";
  const ago = now.getTime() - t;
  const date = () => dayAgainst(d, now);
  if (ago <= -minute) {
    const ahead = -ago;
    if (ahead < 60 * minute) return `in ${Math.floor(ahead / minute)}m`;
    if (ahead < day) return `in ${Math.floor(ahead / (60 * minute))}h`;
    if (ahead < 7 * day) return `in ${Math.floor(ahead / day)}d`;
    return date();
  }
  if (ago < minute) return "now";
  if (ago < 60 * minute) return `${Math.floor(ago / minute)}m`;
  if (ago < day) return `${Math.floor(ago / (60 * minute))}h`;
  if (ago < 7 * day) return weekdayName(d);
  return date();
}

/** An age's tone (polish loop 6, K6-23): `late` a due day gone by in the bug
 *  hue, as DateValue's overdue (D346); `warn` the working amber; none, the faint ink. */
export type AgeTone = "late" | "warn";
const AGE_TONE: Record<AgeTone, string> = { late: "text-[var(--color-type-bug)]", warn: "text-[var(--color-state-in_progress)]" };

/** An age as a row's last cell or an item's end: mono --t-id in the faint
 *  ink (or its `tone`), the moment itself in the tip. */
export function Age({ at, now, tone, className }: { at: string | number | Date | undefined; now?: Date; tone?: AgeTone; className?: string }) {
  const text = formatAge(at, now);
  if (!text) return null;
  const d = new Date(at as string | number | Date);
  const exact = `${weekDay(d)}, ${clock(d)}`; // "Tue Nov 10, 13:19": month first, the 24-hour clock
  return <time dateTime={d.toISOString()} data-tip={exact} data-tone={tone} className={cn("kit-age whitespace-nowrap [font:var(--t-id)] text-faint tabular-nums", tone && AGE_TONE[tone], className)}>{text}</time>;
}
