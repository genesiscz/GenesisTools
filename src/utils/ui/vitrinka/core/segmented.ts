// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/segmented.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The segmented control's ONE contract, shared by the DOM control
// (ui/dom/segmented.ts), the React adapter (ui/react/segmented.tsx) and the
// server-rendered markup (templates/shell.html's module switcher): the same
// classes, the same custom properties, the same roving-focus rule.
//
// Markup: <div class="vt-seg" role="radiogroup" style="--vt-seg-n:N;--vt-seg-i:I">
//           <span class="vt-seg-thumb" aria-hidden="true"></span>
//           <button class="vt-seg-btn" role="radio" aria-checked …>Label</button>…
//         </div>
// Variants stack as classes: vt-seg-sm · vt-seg-mono · vt-seg-quiet (no
// track, thumb measured by the React face) · vt-seg-icons (implies quiet: a
// glyph per item, the checked one unfolds its word — work chrome calm D1/D4).
// The thumb slides by CSS alone (translate by --vt-seg-i thumb widths), so a
// server-rendered control is already in place before any script runs and a
// change is one custom-property write — no layout read, no measurement.

export const SEG_CLASS = "vt-seg";
export const SEG_THUMB_CLASS = "vt-seg-thumb";
export const SEG_ITEM_CLASS = "vt-seg-btn";

export type SegmentedSize = "default" | "sm";

export interface SegmentedStyleOptions {
  size?: SegmentedSize;
  /** Mono micro-labels (the sidebar rail); default is the sans label. */
  mono?: boolean;
  /** Quiet-wire words on NO track (the board's island rows): every word at
   *  its natural width and the thumb measured under the checked one by the
   *  React face (transform + width, transitions.dev tabs-sliding) instead of
   *  the 1/n custom-property slide. The ONE mark of an active word. */
  quiet?: boolean;
  /** Icon row (work chrome calm D1): every item is a glyph, the checked one
   *  unfolds its word inside the pill, the rest name themselves by tooltip.
   *  Implies `quiet`: the classes are `vt-seg vt-seg-quiet vt-seg-icons`. */
  icons?: boolean;
  /** Fitted to its content (polish loop 6, K6-19, P164): on the track, each
   *  segment at its own width with equal inner padding, the thumb measured
   *  under the checked one as `quiet`'s is (never the 1/n slide of the
   *  widest word). Class `vt-seg-fit`. */
  fit?: boolean;
  className?: string;
}

export function segmentedClassName({ size = "default", mono = false, quiet = false, icons = false, fit = false, className }: SegmentedStyleOptions = {}): string {
  return [SEG_CLASS, size === "sm" && "vt-seg-sm", mono && "vt-seg-mono", (quiet || icons) && "vt-seg-quiet", icons && "vt-seg-icons", fit && !quiet && !icons && "vt-seg-fit", className]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");
}

/** Inline style carrying the segment count and the checked index. */
export function segmentedVars(count: number, index: number): Record<"--vt-seg-n" | "--vt-seg-i", string> {
  return { "--vt-seg-n": String(Math.max(1, count)), "--vt-seg-i": String(Math.max(0, index)) };
}

/** Roving focus: arrows wrap, Home/End jump; anything else is not ours. */
export function nextSegmentIndex(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** Where a measured thumb lands under `item` (polish loop 7, K7-10, P164):
 *  the item's box relative to the track's padding box — the thumb's own
 *  containing block — read from the two bounding boxes, never from
 *  offsetLeft / offsetParent, so a fitted track lands under its checked
 *  segment inside a FilterBar or a Toolbar wherever the nearest positioned
 *  ancestor is (it landed ~170px right inside the register's filter bar).
 *  The bounding boxes are screen px and the thumb is placed in the track's
 *  own px, so a control inside a scaled ancestor (a board card at 56%) is
 *  read back through that scale; it painted a sliver under its tab. */
export function segmentThumbBox(root: HTMLElement, item: HTMLElement): { x: number; y: number; w: number; h: number } {
  const track = root.getBoundingClientRect();
  const box = item.getBoundingClientRect();
  const sx = root.offsetWidth > 0 && track.width > 0 ? track.width / root.offsetWidth : 1;
  const sy = root.offsetHeight > 0 && track.height > 0 ? track.height / root.offsetHeight : 1;
  return { x: (box.left - track.left) / sx - root.clientLeft, y: (box.top - track.top) / sy - root.clientTop, w: box.width / sx, h: box.height / sy };
}

/** Every item of a rendered control, in DOM order. */
export function segmentItems(root: HTMLElement): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>(`:scope > .${SEG_ITEM_CLASS}`));
}

/**
 * Paint the checked item on a rendered control: aria-checked + tabindex on
 * every item and the thumb's custom property on the root. Pure DOM; safe to
 * call from a server-rendered page and from the DOM control alike.
 */
export function paintSegmented(root: HTMLElement, index: number): void {
  const items = segmentItems(root);
  items.forEach((item, i) => {
    const on = i === index;
    item.setAttribute("aria-checked", on ? "true" : "false");
    item.tabIndex = on ? 0 : -1;
    item.classList.toggle("is-on", on);
  });
  root.style.setProperty("--vt-seg-n", String(Math.max(1, items.length)));
  root.style.setProperty("--vt-seg-i", String(Math.max(0, index)));
}
