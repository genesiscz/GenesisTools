// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/scroll-edges.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// One answer to "is there more above / below this scroller?", so a list that
// runs under a footer or a dialog edge can say so with a short fade instead
// of ending on a half-drawn row. The caller renders the fade — this only
// reports the edges (`data-more-up` / `data-more`, the attributes the
// `.pm-picker-scroll` and `.pm-filter-facets` rules key on).
//
// A CALLBACK ref, not a RefObject: the lists this serves live inside radix
// popovers and dialogs that mount in their own commit, so an effect keyed on
// "open" can run before the node exists.
import { useEffect, useState } from "react";

export interface ScrollEdges {
  /** Put this on the scrolling element: `ref={ref}`. */
  ref: (node: HTMLElement | null) => void;
  /** `{...edgeProps}` on the same element. */
  edgeProps: { "data-more"?: true; "data-more-up"?: true };
}

export function useScrollEdges(): ScrollEdges {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [edges, setEdges] = useState({ up: false, down: false });
  useEffect(() => {
    if (!node) return;
    const measure = () =>
      setEdges((prev) => {
        const next = { up: node.scrollTop > 2, down: node.scrollTop + node.clientHeight < node.scrollHeight - 2 };
        return prev.up === next.up && prev.down === next.down ? prev : next;
      });
    measure();
    node.addEventListener("scroll", measure, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    ro?.observe(node);
    // Rows come and go as the type-ahead filters: watch the subtree too.
    const mo = typeof MutationObserver === "function" ? new MutationObserver(measure) : null;
    mo?.observe(node, { childList: true, subtree: true });
    return () => {
      node.removeEventListener("scroll", measure);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [node]);
  return {
    ref: setNode,
    edgeProps: { ...(edges.down ? { "data-more": true as const } : {}), ...(edges.up ? { "data-more-up": true as const } : {}) },
  };
}
