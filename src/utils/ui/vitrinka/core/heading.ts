// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/heading.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
import { createContext, useContext } from "react";

// The heading outline a block stands in (C1.2): how many levels a host's
// own title already takes. A page names itself with its h1 (depth 0: a
// section is an h2, a group an h3); a drawer or modal record host's title
// is the h2, so inside one (RecordHost provides 1) a section is an h3 and a
// group an h4 — on the record's own page its title is the h1 (depth 0).
// SectionHead reads it; a caller's `as` still wins.
export const HeadingDepth = createContext(0);
export const useHeadingDepth = () => useContext(HeadingDepth);

// Whether a block stands inside a headed Section's body (convergence
// P21-G7): a group head (SectionHead level="group", GroupHead) heads one
// level under its host's sections there, and on the sections' own level
// with no Section around it, so a page's peer groups (the List's state and
// person groups, Activity's days) are h2 like the desk's sections and the
// outline never skips from h1 to h3. A Section with a kicker or a `head`
// provides it to its body; an untitled Section (its first child is its
// head) does not.
export const InSection = createContext(false);

const HEADINGS = ["h2", "h3", "h4"] as const;
/** A group head's element: one level under the host's sections inside a
 *  headed Section, on their level outside one (HeadingDepth still steps
 *  both down inside a drawer or modal record host). */
export function useGroupHeading(): "h2" | "h3" | "h4" {
  const depth = useContext(HeadingDepth);
  const nested = useContext(InSection);
  return HEADINGS[Math.min(2, depth + (nested ? 1 : 0))] ?? "h4";
}
