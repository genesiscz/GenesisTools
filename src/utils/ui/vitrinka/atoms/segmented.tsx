// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/segmented.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Segmented control (iOS-style sliding thumb) — the React face of
// ui/core/segmented's contract. Same markup and classes as the DOM control
// and the shell template, so `.vt-seg` in style.css paints all three.
//
// `quiet` is the board's variant (settle vt-723): words at natural width on
// no track, so the thumb cannot be a 1/n slide — this face measures the
// checked word (offsetLeft / offsetWidth) and writes transform + width onto
// the thumb, the transitions.dev tabs-sliding wire-up: a change tweens on
// `--tabs-dur`, first paint and every resize land with the transition
// suspended and a forced reflow, so the pill never animates in from x=0.
//
// `icons` (work chrome calm D1/D4) is quiet with a glyph per item: only the
// checked one unfolds its word (`.vt-seg-word`, a 0fr → 1fr track on
// `--tabs-dur`), the others carry a top tooltip. The word cell is mid-tween
// when the effect measures, so the thumb's target is DERIVED: every other
// cell ends at 0, the checked cell at its inner span's natural width — the
// pill's width tween and the word's track tween share `--tabs-dur`, so they
// arrive together; a snap after `transitionend` settles sub-pixel rounding.
//
// Polish loop 7 (K7-10, P164): a measured thumb (`fit`, `quiet`) reads the
// checked segment's and the track's bounding boxes (`segmentThumbBox`),
// never offsetLeft, and re-measures whenever the track OR any segment
// resizes (a count landing in one segment moves the next without resizing
// the track), so a fitted track lands under its checked segment in a
// FilterBar or a Toolbar.
//
// Unify Phase 1 (DESIGN.md § Component map, "one exclusive choice in a
// band"): a band's Segmented is `quiet`; the mono caps face is retired. A segment's
// count is the kit Count (the key voice, its number popping on a change).
import { useCallback, useId, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import {
  SEG_ITEM_CLASS,
  SEG_THUMB_CLASS,
  nextSegmentIndex,
  segmentedClassName,
  segmentedVars,
  segmentThumbBox,
  type SegmentedStyleOptions,
} from "../core/segmented";
import { tokenMs } from "../core/motion";
import { Count } from "./count";
import { Tooltip } from "./tooltip";

export interface SegmentedItem<V extends string = string> {
  value: V;
  label: ReactNode;
  /** The glyph (icons mode): drawn before the word, which stays the
   *  accessible name — hidden-by-width text is still in the a11y tree. */
  icon?: ReactNode;
  ariaLabel?: string;
  /** A mono count after the label (hidden at 0 / undefined). */
  count?: number;
  /** Shown, never chosen: the arrows, Home and End step past it. */
  disabled?: boolean;
  /** The id of the words that say why it stands disabled (or what it
   *  does), tied to it as its description. */
  describedBy?: string;
}

export interface SegmentedProps<V extends string = string> extends Omit<SegmentedStyleOptions, "mono"> {
  items: readonly SegmentedItem<V>[];
  value: V;
  onChange: (value: V) => void;
  "aria-label"?: string;
  /** Same as `aria-label`, for callers that prefer the camelCase prop. */
  ariaLabel?: string;
  "aria-labelledby"?: string;
  id?: string;
}

// The word and its count are two inline spans, so the radio's name would
// read "Active3": Count carries the visually hidden space (the count's own
// margin, `.vt-seg-n`, is the visible gap) that makes it "Active 3".

interface ThumbBox { x: number; y: number; w: number; h: number }

/** The measured thumb's target: the checked word's own box on the track
 *  (bounding boxes, K7-10). The quiet row wraps (seven intents in a 320px
 *  face), so the thumb takes the word's row too. */
function wordBox(root: HTMLElement, btn: HTMLElement): ThumbBox {
  return segmentThumbBox(root, btn);
}

/** The icons thumb's target, derived from where the tween ENDS rather than
 *  read off a mid-tween layout: every cell before the checked button folds to
 *  0 (so its left edge moves back by their current widths), and the checked
 *  button's final width is read with its inner span forced to max-content
 *  for one synchronous layout — that feeds the 0fr track its min-content, so
 *  the cell measures at full word width whatever the tween is doing; the
 *  style is reset before any paint (style.css .vt-seg-word). */
function iconBox(buttons: HTMLElement[], index: number): ThumbBox {
  const btn = buttons[index]!;
  const cellOf = (b: HTMLElement) => b.querySelector<HTMLElement>(":scope > .vt-seg-word");
  let x = btn.offsetLeft;
  for (let i = 0; i < index; i++) x -= cellOf(buttons[i]!)?.offsetWidth ?? 0;
  const inner = cellOf(btn)?.firstElementChild;
  const prev = inner instanceof HTMLElement ? inner.style.width : null;
  if (inner instanceof HTMLElement) inner.style.width = "max-content";
  const box = { x, y: btn.offsetTop, w: btn.offsetWidth, h: btn.offsetHeight };
  if (inner instanceof HTMLElement && prev !== null) inner.style.width = prev;
  return box;
}

/** Land the thumb on `box`: tweened on a change, snapped (transition
 *  suspended + reflow) on first paint and resize. */
function moveThumb(thumb: HTMLElement, box: ThumbBox, animate: boolean) {
  const paint = () => {
    thumb.style.transform = `translate(${box.x}px, ${box.y}px)`;
    thumb.style.width = `${box.w}px`;
    thumb.style.height = `${box.h}px`;
  };
  if (animate) { paint(); return; }
  const prev = thumb.style.transition;
  thumb.style.transition = "none";
  paint();
  void thumb.offsetWidth;
  thumb.style.transition = prev;
}

export function Segmented<V extends string = string>({
  items,
  value,
  onChange,
  id,
  size,
  quiet,
  icons,
  fit,
  className,
  ariaLabel,
  ...aria
}: SegmentedProps<V>) {
  const autoId = useId();
  const groupId = id ?? autoId;
  const rootRef = useRef<HTMLDivElement>(null);
  const checked = Math.max(0, items.findIndex((it) => it.value === value));
  // A fitted track measures its thumb like the quiet row (K6-19).
  const measured = quiet || icons || fit;
  // The quiet thumb is measured, never derived: first paint snaps, a later
  // `checked` change tweens, a resize (font swap, sheet breakpoint) snaps.
  // The icons thumb is derived (iconBox) because the unfold itself resizes
  // the root: while its tween runs, a resize re-targets the running tween
  // instead of snapping, and the end of the tween snaps once onto the settled
  // layout.
  const painted = useRef(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!measured || !root) return;
    const thumb = root.querySelector<HTMLElement>(`:scope > .${SEG_THUMB_CLASS}`);
    const buttons = Array.from(root.querySelectorAll<HTMLElement>(`:scope > .${SEG_ITEM_CLASS}`));
    const btn = buttons[checked];
    if (!thumb || !btn) return;
    const target = () => (icons ? iconBox(buttons, checked) : wordBox(root, btn));
    let tweening = painted.current && Boolean(icons);
    moveThumb(thumb, target(), painted.current);
    painted.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (e?: TransitionEvent) => {
      // The press squish tweens `scale` on the same element; only the width
      // arriving means the unfold is over.
      if (!tweening || (e && e.propertyName !== "width")) return;
      tweening = false;
      clearTimeout(timer);
      moveThumb(thumb, target(), false);
    };
    if (tweening) {
      thumb.addEventListener("transitionend", settle);
      // Reduced motion fires no transitionend: a timer the micro beat past the
      // tabs slide settles.
      timer = setTimeout(settle, tokenMs("--tabs-dur") + tokenMs("--duration-micro"));
    }
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => moveThumb(thumb, target(), tweening));
    ro?.observe(root);
    // A segment that resizes inside an unchanged track (its count landing)
    // moves the ones after it: watch them too (K7-10).
    if (!icons) for (const b of buttons) ro?.observe(b);
    return () => {
      ro?.disconnect();
      clearTimeout(timer);
      thumb.removeEventListener("transitionend", settle);
    };
  }, [measured, icons, checked, items.length]);
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const buttons = rootRef.current ? Array.from(rootRef.current.querySelectorAll<HTMLButtonElement>(`:scope > .${SEG_ITEM_CLASS}`)) : [];
      const from = buttons.findIndex((b) => b === document.activeElement);
      if (from < 0) return;
      // A disabled item is stepped past, in the key's own direction (Home
      // forward from the first, End back from the last), wrapping as the
      // arrows do; with none to land on the key is not ours.
      let to = nextSegmentIndex(e.key, from, buttons.length);
      const step = e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "End" ? -1 : 1;
      for (let tries = 0; to !== null && items[to]?.disabled && tries < buttons.length; tries++) to = (to + step + buttons.length) % buttons.length;
      if (to === null || items[to]?.disabled || (to === from && e.key !== "Home" && e.key !== "End")) return;
      e.preventDefault();
      buttons[to]?.focus();
      const item = items[to];
      if (to !== checked && item) onChange(item.value);
    },
    [items, checked, onChange],
  );
  return (
    <div
      ref={rootRef}
      id={groupId}
      role="radiogroup"
      className={segmentedClassName({ size, quiet, icons, fit, className })}
      style={segmentedVars(items.length, checked) as CSSProperties}
      onKeyDown={onKeyDown}
      aria-label={ariaLabel ?? aria["aria-label"]}
      aria-labelledby={aria["aria-labelledby"]}
    >
      <span className={SEG_THUMB_CLASS} aria-hidden="true" />
      {items.map((it, i) => {
        // Every unchecked word rests in the control voice's --text-2, --text
        // on hover (the deeper round, D344 and G20: the quiet rows rested at
        // --text-3 beside Filter and the facets; on the tinted track --text-3
        // also measured ~4.15:1). The board's DOM island rows keep the sheet's
        // ink; its one React row (a draft's intents) reads the control voice.
        const on = i === checked;
        const button = (
          <button
            key={it.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={it.ariaLabel}
            aria-describedby={it.describedBy}
            tabIndex={on ? 0 : -1}
            disabled={it.disabled}
            className={on ? `${SEG_ITEM_CLASS} is-on` : `${SEG_ITEM_CLASS} text-vk-muted-foreground hover:text-vk-foreground`}
            data-value={it.value}
            onClick={() => { if (!on) onChange(it.value); }}
          >
            {icons ? it.icon : null}
            {icons ? <span className="vt-seg-word"><span>{it.label}</span></span> : it.label}
            {it.count ? <Count n={it.count} className="vt-seg-n" /> : null}
          </button>
        );
        // Icons mode: the unchecked glyphs name themselves by tooltip; the
        // checked one wears its word, so its tip is held closed (AC3). The
        // wrapper is constant so a change never remounts the buttons — a
        // remount would skip the unfold tween and drop roving focus.
        return icons ? <Tooltip key={it.value} label={it.label} side="top" disabled={on}>{button}</Tooltip> : button;
      })}
    </div>
  );
}
