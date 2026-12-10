// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/fold-chevron.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// FoldChevron (PM page grammar § 8, polish loop 1 P11): the ONE chevron a
// fold turns — a sprint, a release, a state group, the kit Fold. A
// ChevronRight on its own 16px (or 12px) box that turns 90° as the fold
// opens on the fold's own clock (--acc-chevron, --acc-ease: transitions.dev
// 21); reduced motion holds it still in its end position. Paint only: the
// button around it names the fold and says aria-expanded.
import { cn } from "../core/cn";
import { ChevronRight } from "./icons";

export interface FoldChevronProps {
  open: boolean;
  /** The box: 16 on a group head's edge, 12 inside a quiet line. */
  size?: 12 | 16;
  className?: string;
}

const BOX = { 12: "size-3", 16: "size-4" } as const;

export function FoldChevron({ open, size = 16, className }: FoldChevronProps) {
  return (
    <span aria-hidden="true" className={cn("kit-fold-chevron inline-flex shrink-0 items-center justify-center", BOX[size], className)} data-open={open || undefined}>
      <ChevronRight
        size={size}
        className={cn(
          "transition-transform duration-[var(--acc-chevron)] ease-[var(--acc-ease)] motion-reduce:transition-none",
          open ? "rotate-90" : "rotate-0",
        )}
      />
    </span>
  );
}
