// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/came-by.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// How a change came (DESIGN.md § Motion rule 1, convergence P21-M7): a hand
// (a press, a key) or a restore (a reload or a link landing before any hand
// touched the document, Back or Forward a moment ago). ONE reading for every
// host that moves on a change — RecordHost defaults `opened` and `still` to
// it, and the PM's RightPanel reads it when its panel opens — so a history
// replay stands still wherever it lands.

/** A Back or Forward this recent put the change there: it restores, still. */
const RESTORE_MS = 400;
let poppedAt = Number.NEGATIVE_INFINITY;
/** No hand has touched this document yet: whatever opens now came from its
 *  address (a reload, a link landing on ?task= or ?sprintcard=). */
let touched = false;
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => { poppedAt = performance.now(); });
  const touch = () => { touched = true; };
  window.addEventListener("pointerdown", touch, { capture: true, passive: true });
  window.addEventListener("keydown", touch, { capture: true, passive: true });
}

/** The cause of the change being rendered now. */
export function cameBy(): "hand" | "restore" {
  return !touched || performance.now() - poppedAt < RESTORE_MS ? "restore" : "hand";
}
