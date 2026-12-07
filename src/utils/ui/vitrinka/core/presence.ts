// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/presence.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The one presence clock (de-duplicated from the menu's, the dialog's and
// the selection bar's own copies): something a host mounts on demand stands
// while it is on and for its close token's duration once it turns off, so
// its exit plays before the host lets it go. Each face keeps its own hook
// (dropdown-menu `useMenuPresence`, layout/modal-presence, collection/
// bulk-presence) and names its clock.
import { useEffect, useState } from "react";
import { motionOff, tokenMs, type MotionToken } from "./motion";

/** True while `on` and for `close` (a :root duration token) once it turns
 *  false; false at once with motion off (reduced motion, press). */
export function usePresence(on: boolean, close: MotionToken): boolean {
  const [held, setHeld] = useState(on);
  const [was, setWas] = useState(on);
  if (on !== was) {
    setWas(on);
    setHeld(on || !motionOff());
  }
  useEffect(() => {
    if (on || !held) return;
    const t = setTimeout(() => setHeld(false), tokenMs(close));
    return () => clearTimeout(t);
  }, [on, held, close]);
  return on || held;
}
