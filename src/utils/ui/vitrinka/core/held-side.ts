// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/held-side.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// A picker holds the side it opened on (vt-2636). Radix re-places a popover
// whenever its content resizes, so a picker opened above its row (the whole
// list did not fit beneath) flipped below the row once a query shortened
// the list, and back above as the query cleared: the search field jumped
// ~420px under the typing hand. Read once radix has placed the layer, its
// side is handed back as `side` for the rest of the opening, and above its
// anchor the layer never shrinks (its floor is the tallest it has stood),
// so its head, the search field, stays where it opened and a shorter list
// ends sooner inside it. Below its anchor the head is already still. A
// real collision (the screen resized under it) still moves it.
//
// The ref goes on any element inside the popover's content: the layer is
// found from it (radix's wrapper), so the kit PopoverContent keeps its own
// ref. Imported by the lazy pickers only, never on the PM first paint.
//
// `reset` starts the hold over whenever it changes: an expandable picker
// passes its size mode, so a floor measured in the large spotlight size
// never holds the split size open, and a side read in one is never kept in
// the other (vt-2636).
import { useCallback, useRef, useState, type CSSProperties } from "react";

type Side = "top" | "right" | "bottom" | "left";

export interface HeldSide {
  /** On an element inside the popover content. */
  ref: (node: HTMLElement | null) => void;
  /** Pass to PopoverContent's `side`: undefined until placed. */
  side?: Side;
  /** Merge into PopoverContent's `style`: the floor while above. */
  style?: CSSProperties;
}

export function useHeldSide(reset?: unknown): HeldSide {
  const [side, setSide] = useState<Side>();
  const [floor, setFloor] = useState(0);
  const stop = useRef<() => void>(undefined);
  const ref = useCallback((node: HTMLElement | null) => {
    stop.current?.();
    stop.current = undefined;
    if (!node) {
      setSide(undefined);
      setFloor(0);
      return;
    }
    let frame = 0;
    let tries = 0;
    let ro: ResizeObserver | undefined;
    const check = () => {
      const wrapper = node.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
      const content = wrapper?.firstElementChild as HTMLElement | null | undefined;
      // Radix parks the wrapper at translate(0,-200%) until it has placed it.
      if (!content || wrapper!.getBoundingClientRect().bottom <= 0) {
        if (node.isConnected && tries++ < 30) frame = requestAnimationFrame(check);
        return;
      }
      const placed = content.dataset.side as Side | undefined;
      setSide(placed);
      if (placed !== "top" || typeof ResizeObserver !== "function") return;
      // offsetHeight: the layout box, never the opening zoom's scaled one.
      ro = new ResizeObserver(() => setFloor((f) => Math.max(f, content.offsetHeight)));
      ro.observe(content);
    };
    frame = requestAnimationFrame(check);
    stop.current = () => {
      cancelAnimationFrame(frame);
      ro?.disconnect();
    };
    // A new `reset` is a new ref: React hands the node back through null,
    // which clears the side and the floor, and then reads them afresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reset]);
  return {
    ref,
    side,
    // Never past the room radix leaves: a floor taller than the screen now
    // has would push the layer off it.
    style: floor ? { minHeight: `min(${floor}px, var(--radix-popover-content-available-height))` } : undefined,
  };
}
