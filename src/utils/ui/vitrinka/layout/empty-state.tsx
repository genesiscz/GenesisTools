// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/layout/empty-state.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// EmptyState / QuietLine (DESIGN.md § Empty, loading, errors, receipts;
// § Motion "a list becomes empty by a change"): an empty place says what it
// is and holds the one verb that fills it — never a dead sentence.
//
// EmptyState is ONE face, on the content edge
// and capped at --w-read: a 40 L3 plate (--surface-2, --r-ctl, an inset
// --hairline-2 ring, the place's 20 glyph in the predicate ink), 16, the
// title (--t-h3: the h3 role lives only here and in dialogs, so the root
// stamps data-kit="empty-state"), 4, the hint (--t-ui, the predicate ink),
// 16, ONE verb (Button secondary sm) and one quiet second, 8 apart, then up
// to three `points`: unruled tiles of what lands here (the 16 glyph in the
// 20 lead box, the title --t-ui 500 at +28, its hint under it in --t-meta),
// 24 below the verbs. No box around it.
//
// The points lay their tracks from the host's `--lane-track` when it gives
// one (a board's lanes; the host sets `--kit-empty-gap` to its lane gap), so
// each point (`track`) stands on the lane it explains; otherwise they are
// three across the column (auto-fit, never under --w-point-min).
//
// Only a change moves (rule 1): first paint is still. `arrive` (the list just
// became empty by a change: its last row removed, a filter that matches
// nothing) lets the words rise in on the texts-reveal stagger (transitions
// .dev 18, --stagger-*); `useBecameEmpty` tells a list when that happened.
//
// QuietLine: a SECTION with nothing in it — one --row-list line in the meta
// voice in --text-3 on the rows' edge, no box, an optional quiet verb after
// it (Section's `empty`).
import { useRef, type CSSProperties, type ReactNode } from "react";
import { cn } from "../core/cn";
import { motionOff } from "../core/motion";

export interface EmptyStatePoint {
  glyph: ReactNode;
  title: ReactNode;
  hint?: ReactNode;
  /** The 1-based lane track the point stands on (the host's --lane-track,
   *  or `pointTracks`). */
  track?: number;
}

export interface EmptyStateProps {
  title: ReactNode;
  hint?: ReactNode;
  /** The verb that fills the place: ONE Button secondary sm. */
  action?: ReactNode;
  /** One quiet verb after `action`. */
  secondary?: ReactNode;
  /** The place's 20px glyph, on its plate. */
  glyph?: ReactNode;
  /** ≤ 3 unruled tiles of what lands here, 24px below the verbs. */
  points?: readonly EmptyStatePoint[];
  /** The list became empty by a change (never on first paint): the words
   *  rise in on the stagger (18). See useBecameEmpty. */
  arrive?: boolean;
  /** The points grid's grid-template-columns where the host sets no
   *  --lane-track; its gap is --kit-empty-gap (default the lane gap). */
  pointTracks?: string;
  /** The title's and the hint's max inline size (two lane tracks). */
  measure?: string;
  className?: string;
  "data-e2e"?: string;
}

/** The stagger's steps: plate, title, hint, verbs, points. */
const STEP = ["", "[animation-delay:var(--stagger-stagger)]", "[animation-delay:calc(var(--stagger-stagger)*2)]", "[animation-delay:calc(var(--stagger-stagger)*3)]", "[animation-delay:calc(var(--stagger-stagger)*4)]"] as const;

export function EmptyState({ title, hint, action, secondary, glyph, points, arrive = false, pointTracks, measure, className, "data-e2e": e2e }: EmptyStateProps) {
  const shown = points?.slice(0, 3) ?? [];
  const cap = measure ? ({ maxInlineSize: measure } as CSSProperties) : undefined;
  // Each part rises in after the one before it, only on a change.
  let step = 0;
  const rise = () => (arrive ? cn("kit-reveal", STEP[Math.min(step++, STEP.length - 1)]) : undefined);
  return (
    <div role="status" data-kit="empty-state" className={cn("kit-empty is-start flex flex-col items-start text-left", className)} data-e2e={e2e}>
      {glyph ? (
        <div aria-hidden="true" className={cn("kit-empty-plate mb-4 flex size-10 shrink-0 items-center justify-center rounded-[var(--r-ctl)] bg-surface-2 text-vk-muted-foreground shadow-[inset_0_0_0_1px_var(--hairline-2)] [&_svg]:size-5", rise())}>{glyph}</div>
      ) : null}
      <p className={cn("m-0 max-w-[var(--w-read)] [font:var(--t-h3)] text-vk-foreground", rise())} style={cap}>{title}</p>
      {hint ? <p className={cn("m-0 mt-1 max-w-[min(56ch,var(--w-read))] [font:var(--t-ui)] text-vk-muted-foreground", rise())} style={cap}>{hint}</p> : null}
      {action || secondary ? (
        <div className={cn("mt-4 flex flex-wrap items-center gap-2", rise())}>{action}{secondary}</div>
      ) : null}
      {shown.length ? (
        <ul role="list" aria-label="What lands here"
          className={cn("kit-empty-points m-0 mt-6 grid w-full list-none gap-y-6 p-0 text-left", pointTracks ? "is-tracked" : "max-w-[var(--w-read)]", rise())}
          style={pointTracks ? ({ gridTemplateColumns: pointTracks } as CSSProperties) : undefined}>
          {/* Unruled tiles: the glyph in the lead box, the title at +28, its
              hint under it — explanation, never a row to press. A tile
              shorter than its grid row keeps its lines at the top. */}
          {shown.map((p, i) => (
            <li key={i} className="kit-empty-point grid min-w-0 grid-cols-[var(--row-col-type)_minmax(0,1fr)] content-start gap-x-2"
              style={p.track ? ({ gridColumn: p.track, gridRow: 1 } as CSSProperties) : undefined}>
              <span aria-hidden="true" className="flex h-5 items-center text-vk-muted-foreground [&_svg]:size-4">{p.glyph}</span>
              <span className="min-w-0 [font:var(--t-ui)] font-medium text-vk-foreground">{p.title}</span>
              {p.hint ? <span className="col-start-2 min-w-0 [font:var(--t-meta)] text-vk-muted-foreground">{p.hint}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Whether a list just became empty by a CHANGE (its rows were there, now
 *  they are not), for EmptyState's `arrive`. False on first paint, false
 *  while `ready` is false (a first load), false with motion off; true while
 *  the emptiness that change brought lasts. */
export function useBecameEmpty(empty: boolean, ready = true): boolean {
  const last = useRef<boolean | null>(null);
  const arrived = useRef(false);
  if (!ready) return false;
  if (last.current === null) last.current = empty;
  else if (empty !== last.current) {
    last.current = empty;
    arrived.current = empty && !motionOff();
  }
  return empty && arrived.current;
}

export interface QuietLineProps {
  children: ReactNode;
  /** One quiet verb after the words ("Report a bug"). */
  action?: ReactNode;
  /** The list just became empty by a change (`useBecameEmpty`): the words,
   *  then the verb, rise in on the stagger (18), as EmptyState's do. */
  arrive?: boolean;
  className?: string;
  "data-e2e"?: string;
}

export function QuietLine({ children, action, arrive = false, className, "data-e2e": e2e }: QuietLineProps) {
  return (
    <div className={cn("kit-quiet flex min-h-[var(--row-list)] items-center gap-3 [font:var(--t-meta)] text-faint", className)} data-e2e={e2e}>
      <p className={cn("m-0 min-w-0", arrive && "kit-reveal")}>{children}</p>
      {action ? <span className={cn("flex shrink-0 items-center", arrive && cn("kit-reveal", STEP[1]))}>{action}</span> : null}
    </div>
  );
}
