// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/view-activity.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
import { createContext, useContext, useEffect } from "react";

// A visited PM view keeps its DOM/state, but only the visible view observes
// queries or draws its canvas. The header/panel live outside this boundary.
export const ViewActivity = createContext(true);
export const useViewActive = () => useContext(ViewActivity);

/** Portals live outside a hidden pane's DOM. Close their transient state as
 *  the pane hides, and never resurrect an old picker when it returns. */
export function useViewOpen(open: boolean, onOpenChange: (open: boolean) => void): boolean {
  const active = useViewActive();
  useEffect(() => {
    if (!active && open) onOpenChange(false);
  }, [active, open, onOpenChange]);
  return active && open;
}
