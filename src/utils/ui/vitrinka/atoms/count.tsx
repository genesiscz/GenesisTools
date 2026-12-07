// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/count.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Count (DESIGN.md § Type roles, § Copy voice, § Motion; unify Phase 1): the
// ONE face of a number that counts the words before it — never a
// concatenated " · N" string, never a badge. Two voices:
//
//   key (default)  a mono N after a word: the `key` role (--t-id, tabular)
//                  in the faint ink — the crumb's count, a named group's,
//                  a tab's, a chip's, a segment's, the sidebar's. The gap
//                  is the host's (its flex gap, 8 after a name, or a
//                  margin); a visually hidden space keeps the name "Mine 3",
//                  never "Mine3".
//   kicker         " · N" riding a kicker line (a section head, a category
//                  group head) in that line's own voice: it takes the
//                  line's font and ink, and adds only the separator.
//
// `tone="open"` is the ONE open-problem mark of a view (the accent ink);
// quiet (default) never goes red (§ Marks: a count never does). A change of
// number pops through NumberPop (02); a first paint is still.
import type { CSSProperties } from "react";
import { cn } from "../core/cn";
import { NumberPop } from "./motion";

export interface CountProps {
  /** The number; a string passes through as written ("12+"). */
  n: number | string;
  voice?: "key" | "kicker";
  tone?: "quiet" | "open";
  className?: string;
  "data-e2e"?: string;
}

/** The space between a word and its count, in the a11y tree only: inline
 *  (the control also paints on pages without the Tailwind sheet) and `pre`,
 *  so the lone space stays in layout where the tree reads it. */
export const COUNT_GAP: CSSProperties = {
  position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "pre",
};

export function Count({ n, voice = "key", tone = "quiet", className, "data-e2e": e2e }: CountProps) {
  const open = tone === "open" && "text-vk-accent";
  if (voice === "kicker") {
    return <span className={cn("kit-count tabular-nums", open, className)} data-voice="kicker" data-e2e={e2e}>{" · "}<NumberPop value={n} /></span>;
  }
  return (
    <>
      <span style={COUNT_GAP}>{" "}</span>
      <span className={cn("kit-count shrink-0 whitespace-nowrap [font:var(--t-id)] tabular-nums", open || "text-faint", className)} data-voice="key" data-e2e={e2e}>
        <NumberPop value={n} />
      </span>
    </>
  );
}
