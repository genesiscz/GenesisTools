// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/skeleton.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Skeleton: a surface-2 block under the ONE shimmer (`.kit-shimmer`, the
// motion tokens; polish loop 3 K3-20), still under reduced motion. Used for FIRST loads only — background refreshes keep the
// populated content visible (handoff: never a page-level loading message).
import type { ComponentProps } from "react";
import { cn } from "../core/cn";

export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return <div aria-hidden="true" className={cn("kit-shimmer rounded-ctl bg-surface-2", className)} {...props} />;
}
