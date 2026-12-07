// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/chip.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Chips (Vitrinka for Teams D11, D12): a property value in a composer row, a
// facet value, a focus a view holds. A pressable chip says aria-pressed; a
// removable one ends in its own named ✕ — never a click on the whole chip
// that silently removes. A count is the key after the label (Count), apart
// from the name ("Sprint 14" is a name, "Mine 10" a count); a chip that
// came from where the person stands (an inherited sprint, an assignee from
// the view) carries the quiet "from view" dot. A filter chip (Sprint 14 ·
// Urgent · Mine) is the toolbar's face (PM page grammar § 13a, polish loop 2
// P48): a GHOST at rest — no ring, the predicate ink, the hover wash — at
// --ctl-h-sm in the toolbar's one 13px/500 register, and pressed the task
// top bar's state-pill face: L3, a --hairline-2 ring, body ink. A filter is
// never red (pm real world loop 8, D89), and never the --text-2 ring that was
// the brightest line on the page.
//
// Polish loop 8 (K8-8b, § L8 § 13; P339): a DISABLED filter chip (a quick
// filter that does not apply) is the ghost chip in the faint ink with its
// count as plain text after the line's separator — "Mine · 0" — never a
// boxed zero, no hover wash.
//
// Unify Phase 1 (DESIGN.md § Type roles, "a count beside a word is key"):
// a chip's count is the kit Count — the mono key in the faint ink after the
// words, its number popping on a change — never a badge.
//
// Unify Phase 1 (DESIGN.md § Component map, "filter or quick-filter chip";
// the plan's "ONE filter face"): every Chip wears ONE face — the band's
// filter chip, the server facet trigger's twin (`.vt-facet-trigger`): 28
// (--ctl-h-sm) on --r-ctl, the meta role at 500 in the predicate ink, 8 in
// (a 1px transparent ring inside the 8), its parts 4 apart; a ghost at rest
// with the wash on hover, pressed the set face (L3, a --hairline-2 ring,
// body ink). The hover and press fade on --duration-quick --ease-smooth-out.
// The intent pill (its own --t-ui ring and the accent wash pressed) is
// retired: `tone` is accepted and ignored, so a pressed chip is never red.
// PlanChip and ChipGroup (plan-chip.tsx) stay the dialogs' planning chips.
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cn } from "../core/cn";
import { Count } from "./count";

/** The ONE chip face (a filter, a quick filter, a facet value): a ghost at
 *  rest, for a trigger another component owns too (a date picker's chip,
 *  a sort, the Properties menu), so a band reads as one row of controls. */
export const FILTER_CHIP =
  "inline-flex h-[var(--ctl-h-sm)] pointer-coarse:min-h-11 max-w-full items-center gap-1 rounded-[var(--r-ctl)] border border-transparent bg-transparent px-2 [font:var(--t-meta)] font-medium text-vk-muted-foreground transition-colors duration-[var(--duration-quick)] ease-[var(--ease-smooth-out)] motion-reduce:transition-none hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-vk-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-vk-muted-foreground";
/** The set face: L3, a --hairline-2 ring, body ink (never the accent). */
export const FILTER_CHIP_PRESSED = "border-hairline-2 bg-surface-2 text-vk-foreground hover:bg-surface-2";
/** A chip on a finger (vt-2669): the painted box keeps the band's 28 and a
 *  clear box around it carries the 44 touch floor, the facet's own way
 *  (app.css `.vt-facet`: its set face stays 28 inside a 44 trigger), so a
 *  set chip and a set facet in one band are one height (painted 44, the
 *  chip stood 16 taller than the State facet beside it). The clear box
 *  hangs off the chip's padding box, inside its 1px ring, so it reaches 9
 *  past that edge (8 measured 42 beside a facet's 44). Only for a chip that
 *  is ONE control: over a wrapper it would cover the controls inside. */
const CHIP_TOUCH = "pointer-coarse:relative pointer-coarse:min-h-0 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-[9px] pointer-coarse:after:content-['']";

export interface ChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  lead?: ReactNode;
  count?: number;
  /** Set (a facet value, a quick filter on): aria-pressed + the set face. */
  pressed?: boolean;
  /** The set face WITHOUT aria-pressed (A2.8): a menu or popover trigger
   *  that holds a value (the Work band's Filter with facets in it) — its
   *  trigger says aria-expanded, never pressed. */
  set?: boolean;
  /** The value came from the place the person stands, not from them. */
  inherited?: boolean;
}

export const Chip = forwardRef<HTMLButtonElement, ChipProps>(function Chip(
  { lead, count, pressed, set = false, inherited, className, children, type = "button", ...props },
  ref,
) {
  // K8-8b: a quick filter that does not apply (disabled, not set) — the
  // ghost in the faint ink, no hover wash, never a boxed zero. Its count is
  // the same key Count as a live chip's, after the word with no separator
  // ("Mine 0": the deeper round, D346 · F5 — ' · N' is a kicker line's). A set chip
  // that may not be unset keeps its face.
  const idle = !!props.disabled && !pressed && !set;
  return (
    <button
      ref={ref}
      type={type}
      aria-pressed={pressed}
      className={cn(
        FILTER_CHIP,
        CHIP_TOUCH,
        (pressed || set) && FILTER_CHIP_PRESSED,
        idle && "kit-chip-idle cursor-default text-faint opacity-100 hover:bg-transparent hover:text-faint",
        className,
      )}
      {...props}
    >
      {lead ? <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">{lead}</span> : null}
      <span className="truncate">{children}</span>
      {count !== undefined ? <Count n={count} /> : null}
      {inherited ? <span aria-label="from this view" className="size-1.5 shrink-0 rounded-full bg-faint" /> : null}
    </button>
  );
});

export interface FocusChipProps {
  /** What the view leaves out, e.g. "QA plans". */
  label: ReactNode;
  /** How many rows it leaves out (a server count). */
  count?: number;
  /** The accessible name of the ✕, e.g. "Show QA plans". */
  removeLabel: string;
  onRemove: () => void;
  className?: string;
}

/** One exclusion a view preset holds (Team work hides QA plans, journeys,
 *  meetings): visible, counted and removable — never a silent projection.
 *  It is always applied, so it wears the ONE chip face set (L3, a
 *  --hairline-2 ring, body ink; pm real world loop 9, F204 — a dashed ring
 *  said "empty"), and rides the band's quick group. Its ✕ is a 24 square
 *  inside the 28, 2 off the chip's end; its hover is the wash. On a finger
 *  the chip paints the same 28 (it is always set, and stood 44 beside a set
 *  facet's 28) and its ✕, the one control in it, takes the 44 from a clear
 *  box 10 around its square (vt-2669). */
export function FocusChip({ label, count, removeLabel, onRemove, className }: FocusChipProps) {
  return (
    <span className={cn(FILTER_CHIP, FILTER_CHIP_PRESSED, "pr-0.5 pointer-coarse:min-h-0", className)}>
      <span className="truncate">{label}</span>
      {count !== undefined ? <Count n={count} /> : null}
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="flex size-6 shrink-0 items-center justify-center rounded-[var(--r-check)] border-0 bg-transparent p-0 text-faint pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5 pointer-coarse:after:content-[''] transition-colors duration-[var(--duration-quick)] ease-[var(--ease-smooth-out)] motion-reduce:transition-none hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-vk-foreground focus-visible:outline-2 focus-visible:outline-vk-muted-foreground"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </button>
    </span>
  );
}
