// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/collection/bulk-bar.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// BulkBar (Vitrinka for Teams D11): what a selection can do, floating at the
// foot of the list while rows are selected — "3 selected" first, then the
// verbs (status, assign, label, move, delete), then Clear. Reversible verbs
// act at once and offer Undo in a toast; only a delete confirms. It rises
// with the toast timing and leaves when the selection empties; Esc clears.
//
// Polish loop 7 (K7-21, P233): THE SELECTION'S BAR ON EVERY LIST — one
// count, the setters (`children`), the quiet verbs (`verbs`, after the
// setters), Clear. A toolbar named "Bulk edit" by default (`aria-label`),
// with its `data-e2e` hook, its paddings on the 4px grid.
//
// Unify Phase 1 (DESIGN.md § Motion, "bulk bar in / out": transitions.dev
// 22 toast): it rises from the foot on the open clock (--toast-open: a
// --toast-distance rise, --toast-scale, --toast-blur, --toast-ease) and,
// when the selection empties, sinks back on the quicker close clock
// (--toast-close) still showing the last selection before it unmounts.
// Its numbers swap through NumberPop (02). Reduced motion and press mode
// show and drop it at once (motionOff, the CSS guard).
//
// It fits the screen it floats on (vt-2541): its own width up to the
// viewport less --sp-3 a side, never the half it is centred on; past that
// it wraps its own lines, centred, so a phone keeps the count and Clear in
// view (the PM bar's phone placement, now every bar's). On the touch shell
// it stands above the tab bar and the home indicator (app.css
// .kit-bulk-bar), never over the tabs.
//
// It belongs to the list it acts on (vt-2541): a host whose list stands
// beside an open record stamps the list's element `data-bulk-anchor`, and
// the bar centres on that element and keeps inside its width, so it never
// lies across the record. An anchor a drawer floats over declares that
// room as `--bulk-inset-end` (any length), and the bar keeps clear of it.
// With no anchor above it the bar centres on the page as before. The anchor is looked up from the bar's own node at mount,
// never cached (the kit's slot rule), and followed while it resizes.
//
// Blocker round (P23-M1): the sink only plays while the bar stays mounted,
// so a host mounts it through `useBulkPresence(count)` — true while
// anything is selected and for --toast-close after, on the bar's own clock
// — never `count ? <BulkBar/> : null`, which cut it out in one frame on
// Clear, Esc and every bulk write. A host painting its setters from the
// selection holds the last selection while the bar sinks.
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "../core/cn";
import { kitButtonClass } from "../core/control-variants";
import { NumberPop } from "../atoms/motion";
import { useBulkPresence } from "./bulk-presence";

export { useBulkPresence };

export interface BulkBarProps {
  count: number;
  /** "of 48" when the selection could grow: the server total. */
  total?: number;
  /** The setters (state, people, sprint…): ghost sm Buttons or pickers. */
  children: ReactNode;
  /** Quiet Buttons after the setters, before Clear (Move to sprint, Delete). */
  verbs?: ReactNode;
  onClear: () => void;
  clearLabel?: string;
  /** The toolbar's name (default "Bulk edit"). */
  "aria-label"?: string;
  "data-e2e"?: string;
  className?: string;
}

const RULE = <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-hairline-2" />;

export function BulkBar({ count, total, children, verbs, onClear, clearLabel = "Clear", "aria-label": label = "Bulk edit", "data-e2e": e2e, className }: BulkBarProps) {
  useEffect(() => {
    if (count === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClear();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [count, onClear]);
  // The selection it last showed, painted while the bar sinks out.
  const last = useRef({ count, total });
  if (count > 0) last.current = { count, total };
  const present = useBulkPresence(count);
  const bar = useRef<HTMLDivElement>(null);
  const follow = useRef<{ el: HTMLElement | null; anchor: HTMLElement | null; off: () => void }>({ el: null, anchor: null, off: () => {} });
  // Every render asks again, since a host stamps its anchor only while the
  // record stands beside the list; the same bar over the same anchor keeps
  // its watch.
  useLayoutEffect(() => {
    const el = bar.current;
    const anchor = el?.parentElement?.closest<HTMLElement>("[data-bulk-anchor]") ?? null;
    const was = follow.current;
    if (was.el === el && was.anchor === anchor) return;
    was.off();
    follow.current = { el, anchor, off: () => {} };
    if (!el) return;
    if (!anchor) {
      el.style.removeProperty("--bulk-x");
      el.style.removeProperty("--bulk-w");
      return;
    }
    // The anchor's middle and width, as the variables the bar's left and
    // max-width read; a sidebar or a record resize moves both.
    const place = () => {
      const r = anchor.getBoundingClientRect();
      el.style.setProperty("--bulk-x", `${r.left + r.width / 2}px`);
      el.style.setProperty("--bulk-w", `${r.width}px`);
    };
    place();
    const seen = new ResizeObserver(place);
    seen.observe(anchor);
    window.addEventListener("resize", place);
    follow.current.off = () => { seen.disconnect(); window.removeEventListener("resize", place); };
  });
  useEffect(() => () => follow.current.off(), []);
  if (!present) return null;
  const leaving = count === 0;
  const shown = leaving ? last.current : { count, total };
  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={label}
      // inert alone takes the sinking bar out of the focus order and the accessibility tree; an aria-hidden here
      // warned while the verb button the closed dialog handed the focus back to still held it.
      inert={leaving || undefined}
      data-e2e={leaving ? undefined : e2e}
      data-leaving={leaving || undefined}
      className={cn(
        "kit-bulk-bar fixed bottom-6 left-[calc(var(--bulk-x,50%)-var(--bulk-inset-end,0px)/2)] z-[var(--z-dialog)] flex w-max max-w-[calc(var(--bulk-w,100vw)-var(--bulk-inset-end,0px)-var(--sp-6))] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-[var(--r-panel)] border border-hairline-2 bg-surface p-1 shadow-[var(--shadow-card)]",
        className,
      )}
    >
      <span className="kit-bulk-count shrink-0 whitespace-nowrap px-3 [font:var(--t-ui)] font-medium text-vk-foreground tabular-nums">
        <NumberPop value={shown.count} /> selected{shown.total !== undefined ? <span className="text-faint"> of <NumberPop value={shown.total} /></span> : null}
      </span>
      {RULE}
      {children}
      {verbs ? <span className="kit-bulk-verbs flex shrink-0 items-center gap-4 px-2">{verbs}</span> : null}
      {RULE}
      <button type="button" onClick={onClear} className={cn(kitButtonClass({ variant: "ghost", size: "md" }), "shrink-0 font-normal")}>
        {clearLabel}
      </button>
    </div>
  );
}
