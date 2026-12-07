// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/domain/state-dot.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The state's dot (PM page grammar § 9; polish loop 2, P46): 8px, the
// state's colour (a token reference the caller hands in), paint only. Its
// own file so the first-paint rows (pm/components/task-bits, the kit
// TaskRow) carry the dot without StateMark (domain/marks.tsx), which rides
// the lazy chunks only.
//
// Polish loop 5 (K5-15, P204, P95): NOT STARTED IS HOLLOW. The to-do and
// backlog states paint a 1.5px ring, transparent inside — to do in the
// predicate ink, backlog in the faint ink — so the quiet end of the work is
// the quietest mark on a row (the near-white to-do dot was the brightest
// mark of every list, 04/045, 07/084). Filled dots mean the work moved.
// `ring` paints any colour hollow. StateMark, TaskRow, the lane heads and
// the PM StateDot inherit it through this one painter.
//
// Polish loop 6 (K6-3, P240): A PENDING DRAFT IS NOT STARTED. A dot with no
// colour — "Waiting for triage", "Waiting for review", no state token —
// wears the faint ring like backlog, never a filled grey disc above To do's
// ring (03/031, 02/017).
//
// Polish loop 7 (K7-6, P304): NOT STARTED READS APART BY INK. To do's ring is
// the body ink (--text), Backlog's and a pending draft's the faint ink
// (--text-3): in a 1.5px ring --text-2 and --text-3 antialiased to one grey
// on the page that defines them (01/009).
//
// Unify Phase 1 (DESIGN.md § Motion, "state dot, state word"): the dot OWNS
// its swap (transitions.dev icon swap, 09), so every surface that paints a
// state animates its change and none wraps it in IconSwap: a new state
// (its `k`, else its paint) cross-fades the old one out (blur, scale down) as the
// new one comes in. At rest it is ONE span — the class and className every
// host's selector reads stay on it; only while a swap plays it holds two
// layers. A first paint, reduced motion and press mode never move.
import type { CSSProperties } from "react";
import { useSwap } from "../atoms/motion";
import { cn } from "../core/cn";
import { tokenMs } from "../core/motion";

const TODO = "var(--color-state-todo";
const BACKLOG = "var(--color-state-backlog";

/** The ring's ink when a colour means "not started": to do → --text,
 *  backlog and no colour at all (a pending draft) → --text-3; null
 *  otherwise. A fallback after the token (the gallery's
 *  `var(--color-state-todo, var(--text-2))`) still reads as it. */
export function notStartedInk(colour: string | null | undefined): string | null {
  if (!colour) return "var(--text-3)";
  if (colour.startsWith(TODO)) return "var(--text)";
  if (colour.startsWith(BACKLOG)) return "var(--text-3)";
  return null;
}

interface DotPaint { hollow: string | null; c: string }

const paintStyle = (p: DotPaint) => (p.hollow ? { "--kit-dot-ring": p.hollow } : { background: p.c }) as CSSProperties;

export interface StateDotProps {
  colour?: string | null;
  ring?: boolean;
  /** What the dot says (the state's key or word): only a new `k` swaps, so
   *  a colour that resolves late under the same state (a workspace's
   *  override arriving after the rows painted) repaints still. Without it
   *  a change of paint swaps. */
  k?: string;
  className?: string;
}

/** The state's dot: 8px, the state's colour, paint only — a ring for to do,
 *  backlog and a pending draft (no colour), or any colour with `ring`. A
 *  change of state swaps in place (09). */
export function StateDot({ colour, ring = false, k, className }: StateDotProps) {
  const c = colour || "var(--text-3)";
  const hollow = notStartedInk(colour) ?? (ring ? c : null);
  const paint: DotPaint = { hollow, c };
  const s = useSwap<DotPaint>(k ?? (hollow ? `ring:${hollow}` : c), paint, () => tokenMs("--icon-swap-dur"));
  const face = "kit-dot inline-block size-2 shrink-0 rounded-full";
  if (s.prevOn && s.prev) {
    return (
      <span aria-hidden="true" className={cn(face, "relative", className)} data-swap="">
        <span key={"x" + s.n} className={cn("kit-dot-layer is-out", s.prev.hollow && "is-ring")} style={paintStyle(s.prev)} />
        <span key={"v" + s.n} className={cn("kit-dot-layer is-in", hollow && "is-ring")} style={paintStyle(paint)} />
      </span>
    );
  }
  return <span aria-hidden="true" className={cn(face, hollow && "is-ring", className)} style={paintStyle(paint)} />;
}
