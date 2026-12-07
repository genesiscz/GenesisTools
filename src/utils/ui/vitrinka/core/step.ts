// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/step.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The 04 step in place (DESIGN.md § Motion "a walk or a settle steps the
// record"; blocker round P23-M4): when the subject a body shows changes
// after first paint, the body cross-fades on --duration-quick — ONE hook
// for every host that steps a record (RecordHost; the docs reader and the
// Eve page adopt it), so none restates the cause, the guard or the class.
//
// The step plays only between two subjects: a key turning from none
// (null / undefined) to one is a first paint, never a step. A change that
// came by Back, Forward or a reload is still — `still`, by default the
// kit's one reading of the cause (core/came-by `cameBy() === "restore"`,
// read at the render that changes the key); a host whose subject lands
// later than its cause (an async read) passes the cause it captured. With
// motion off (reduced motion, press) nothing replays (core/motion
// `replay`). The class is STEP_CLASS on the host's element, or on the
// children `parts` names (a :scope selector) when the record's head and
// body are siblings.
import { useLayoutEffect, useRef, type RefObject } from "react";
import { cameBy } from "./came-by";
import { replay } from "./motion";

/** The one-shot class each stepping host's stylesheet rule keys its 04
 *  fade on. */
export const STEP_CLASS = "is-stepping";

export interface StepOptions {
  /** This change lands still (a history replay, a restore). Default: the
   *  kit's reading of the change's cause at this render. */
  still?: boolean;
  /** The children that step, as a :scope selector, instead of the host. */
  parts?: string;
}

/** Steps `ref`'s element (or its `parts`) when `key` moves from one subject
 *  to another; returns whether this render steps, so a host can advance
 *  what swaps with the body (its bar's words through TextSwap). */
export function useStep(ref: RefObject<Element | null>, key: unknown, opts: StepOptions = {}): boolean {
  const still = opts.still ?? cameBy() === "restore";
  const last = useRef<unknown>(key);
  const stepped = !still && last.current != null && key != null && last.current !== key;
  const { parts } = opts;
  useLayoutEffect(() => {
    if (last.current === key) return;
    last.current = key;
    if (!stepped) return;
    const el = ref.current;
    if (!el) return;
    for (const part of parts ? Array.from(el.querySelectorAll(parts)) : [el]) replay(part, STEP_CLASS);
    // `stepped` and `parts` belong to the render that moved the key.
  }, [key]);
  return stepped;
}
