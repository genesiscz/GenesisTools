// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/chosen-mark.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The chosen one's mark (P25-G2, D346): a menu, a picker or a switcher marks
// the current or picked row ONE way — a 16px check in body ink in the row's
// end slot, never a leading tick that indents every row, never a bolded
// label, never an accent. aria-hidden: the row says its state itself
// (aria-checked, aria-selected, aria-current).
import { cn } from "../core/cn";
import { Check } from "./icons";

export function ChosenMark({ className }: { className?: string }) {
  return <Check size={16} aria-hidden="true" className={cn("shrink-0 text-vk-foreground", className)} />;
}
