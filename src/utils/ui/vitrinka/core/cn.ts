// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/cn.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Class composition for the Tailwind-backed React primitives (shadcn's `cn`):
// clsx for conditionals, tailwind-merge so a caller's `p-2` beats the
// primitive's `p-4`. The DOM primitives keep `classes()` from
// control-variants — they compose fixed `.btn`/`.sd-*` contracts, not
// utilities.
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
