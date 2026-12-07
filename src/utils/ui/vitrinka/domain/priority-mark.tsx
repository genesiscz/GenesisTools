// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/domain/priority-mark.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The priority mark (PM page grammar § 9; polish loop 2, P46 — split off
// domain/marks.tsx so the first-paint rows carry it without StateMark):
//
// - PriorityGlyph: three signal bars on a 16px optical box (all three
//   drawn, the unfilled ones faint, so High, Medium and Low share one size
//   and Low never reads as a stray dot); Urgent is its own rounded square
//   with "!" in the bug red (--color-type-bug) — never the accent, which is
//   the open problem's and the primary's.
// - PriorityMark: glyph, word or both; the bars in body ink (F254: Medium
//   and Low read apart by their fill), Urgent's square in the bug red. The
//   GLYPH carries the tone and the word reads its line's ink (the deeper
//   round, D346): --text-2 on its own --t-meta, the host's with "inherit"
//   or inside a MetaLine; `quiet` draws only urgent and
//   high (the ordinary case says nothing); no priority draws nothing.
//   Polish loop 8 (K8-19, P362): `size="inherit"` takes the host's font
//   (inside a value or a sentence — never a `[font:inherit]` patch) with
//   the glyph on its 16px box; a number still names the glyph's box on the
//   mark's own --t-meta.
import { cn } from "../core/cn";
import { PriorityUrgent } from "../atoms/icons";
import { PRIORITY_LABEL, type PriorityKey } from "./task";

export { PRIORITY_LABEL, type PriorityKey } from "./task";

/** How many of the three signal bars a priority fills. */
const PRIORITY_BARS: Record<Exclude<PriorityKey, "" | "urgent">, 1 | 2 | 3> = { high: 3, medium: 2, low: 1 };

/** The three bars, all drawn from y 4 to 20 on Urgent's optical box. */
function PriorityBars({ filled, size }: { filled: 1 | 2 | 3; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" aria-hidden="true" focusable="false">
      {([[6, 14], [12, 9], [18, 4]] as const).map(([x, top], i) => <path key={x} d={`M${x} 20V${top}`} opacity={i < filled ? 1 : 0.28} />)}
    </svg>
  );
}

export interface PriorityGlyphProps {
  priority: Exclude<PriorityKey, "">;
  /** The optical box: 12 inline and in a picker row (default); PriorityMark
   *  draws it at 16 in a row's cell and a property. */
  size?: number;
  className?: string;
}

/** The priority's glyph, decorative: the caller says the word once. The
 *  filled bars are body ink over faint empty ones, so Medium and Low read
 *  apart (pm real world loop 9, F254); Urgent's square is the bug red. */
export function PriorityGlyph({ priority, size = 12, className }: PriorityGlyphProps) {
  return (
    <span className={cn("kit-pri-glyph inline-flex shrink-0 items-center", priority === "urgent" ? "text-[var(--color-type-bug)]" : "text-vk-foreground", className)} aria-hidden="true">
      {priority === "urgent" ? <PriorityUrgent size={size} /> : <PriorityBars filled={PRIORITY_BARS[priority]} size={size} />}
    </span>
  );
}

export interface PriorityMarkProps {
  priority: PriorityKey;
  show?: "glyph" | "word" | "both";
  /** Only urgent and high speak; the ordinary case draws nothing. */
  quiet?: boolean;
  /** The glyph's optical box (default 16) on the mark's own --t-meta, or
   *  "inherit": the host's font, the glyph on its 16px box (K8-19). */
  size?: number | "inherit";
  className?: string;
  "data-e2e"?: string;
}

export function PriorityMark({ priority, show = "both", quiet = false, size = 16, className, "data-e2e": e2e }: PriorityMarkProps) {
  if (!priority) return null;
  if (quiet && priority !== "urgent" && priority !== "high") return null;
  const word = PRIORITY_LABEL[priority];
  const inherit = size === "inherit";
  return (
    <span
      className={cn("kit-pri-mark inline-flex min-w-0 items-center gap-1 whitespace-nowrap", inherit ? "is-inherit" : "[font:var(--t-meta)] text-vk-muted-foreground", className)}
      data-priority={priority}
      data-tip={show === "glyph" ? word : undefined}
      data-e2e={e2e}
    >
      {show === "word" ? null : <PriorityGlyph priority={priority} size={inherit ? 16 : size} />}
      {show === "glyph" ? <span className="sr-only">{word}</span> : <span className="kit-pri-word truncate">{word}</span>}
    </span>
  );
}
