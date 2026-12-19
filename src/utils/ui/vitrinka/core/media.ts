// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/media.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Media-query hooks: the narrow composition, the reduced-motion path and the
// touch device are decided once here, not per component (pm/state/media.ts
// re-exports these for the PM app's older imports).
//
// `useCoarsePointer` is the JS half of a CSS/JS twin (project-mobile-touch):
// `(hover: none) and (pointer: coarse)` is the ONE device gate, written
// identically in the sheets — change one, change all.
import { useEffect, useState, useSyncExternalStore } from "react";
import { pressMode } from "./motion";

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (typeof matchMedia === "function" ? matchMedia(query).matches : false));
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** The device gate: a finger, no hover (phones, iPads). */
export const COARSE_POINTER_QUERY = "(hover: none) and (pointer: coarse)";

export const useNarrow = () => useMediaQuery("(max-width: 760px)");
export const useReducedMotion = () => useMediaQuery("(prefers-reduced-motion: reduce)");
/** Whether scripted motion is off: the reduced-motion preference, or press
 *  (html[data-press], stamped from the first byte) — the hook twin of
 *  motion.ts `motionOff`. Press never animates. */
export const useMotionOff = () => useReducedMotion() || pressMode();
export const useCoarsePointer = () => useMediaQuery(COARSE_POINTER_QUERY);
/** A phone: a finger on a `phone:` wide screen. A narrow desktop window is
 *  not one (its targets stay 28, so its bars keep their room), and neither
 *  is a tablet. */
export const usePhone = () => useMediaQuery(`(max-width: 760px) and ${COARSE_POINTER_QUERY}`);

const subscribeKeyboard = (changed: () => void) => {
  const seen = new MutationObserver(changed);
  seen.observe(document.documentElement, { attributes: true, attributeFilter: ["data-kb"] });
  return () => seen.disconnect();
};
/** The on-screen keyboard is up. The touch shell stamps `html[data-kb]` off
 *  the visual viewport (mobile-shell.ts); a floating layer that measured its
 *  room before the keyboard rose re-reads it on this (kit/core/edge-room). */
export const useKeyboardUp = () =>
  useSyncExternalStore(subscribeKeyboard, () => document.documentElement.hasAttribute("data-kb"), () => false);
