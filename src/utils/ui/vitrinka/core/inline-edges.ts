// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/inline-edges.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// A one-line strip that can run out of room (the phone head's hubs, the
// task panel's tab strip) scrolls sideways instead of wrapping a label or
// slicing it mid-glyph, and says so: the cut edge fades. The inline twin of
// ui/react/scroll-edges (which answers above / below). The caller puts
// `ref` and `data-edge={edge || undefined}` on the scroller and
// INLINE_EDGE_FADE in its classes.
import { useLayoutEffect, useState } from "react";

export type InlineEdge = "" | "start" | "end" | "both";

const FADE = 24;

/** The 24px fades, keyed on `data-edge`. */
export const INLINE_EDGE_FADE =
  "data-[edge=both]:[mask-image:linear-gradient(90deg,transparent,#000_24px,#000_calc(100%-24px),transparent)] data-[edge=end]:[mask-image:linear-gradient(90deg,#000_calc(100%-24px),transparent)] data-[edge=start]:[mask-image:linear-gradient(90deg,transparent,#000_24px)]";

/**
 * The strip's cut edges, live. `current` names the item that must stay in
 * full view (`[aria-current="page"]`, `[data-state="active"]`); whenever
 * `reveal` changes it is scrolled fully into the strip.
 */
export function useInlineEdges(current: string, reveal: unknown): { ref: (node: HTMLElement | null) => void; edge: InlineEdge } {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [edge, setEdge] = useState<InlineEdge>("");
  useLayoutEffect(() => {
    if (!node) return;
    const item = node.querySelector<HTMLElement>(current);
    if (item) {
      // Clear of the 24px fade too, so the current item never reads faded;
      // the browser clamps at either end, where no fade is drawn.
      const n = node.getBoundingClientRect();
      const c = item.getBoundingClientRect();
      if (c.right > n.right - FADE) node.scrollLeft += c.right - n.right + FADE;
      else if (c.left < n.left + FADE) node.scrollLeft -= n.left + FADE - c.left;
    }
    const sync = () => {
      const more = node.scrollWidth - node.clientWidth;
      const start = node.scrollLeft > 1;
      const end = node.scrollLeft < more - 1;
      setEdge(start && end ? "both" : start ? "start" : end ? "end" : "");
    };
    sync();
    node.addEventListener("scroll", sync, { passive: true });
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    watch?.observe(node);
    return () => {
      node.removeEventListener("scroll", sync);
      watch?.disconnect();
    };
  }, [node, current, reveal]);
  return { ref: setNode, edge };
}
