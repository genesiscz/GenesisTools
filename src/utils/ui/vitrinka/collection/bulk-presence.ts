// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/collection/bulk-presence.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The selection bar's presence (P23-M1), a leaf apart from `BulkBar`: a host
// mounts its bar through `useBulkPresence(count)`, and a host on the PM first
// paint (the project app) imports this alone, so the bar itself stays in
// its lazy chunk until something is selected.
import { usePresence } from "../core/presence";

/** Whether a selection's bar stands (22): true while `count` > 0 and for
 *  --toast-close once it empties, so the bar sinks before its host lets it
 *  go; false at once with motion off (reduced motion, press). The bar
 *  reads the same clock, so a host that mounts it through this hook and
 *  the bar itself let go together. */
export function useBulkPresence(count: number): boolean {
  return usePresence(count > 0, "--toast-close");
}
