// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/window-row-motion.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The row motion of a WINDOWED list (kit/core/row-motion § A WINDOWED list;
// D351, D357), its own leaf: useRowMotion rides the PM first paint, while
// every windowed list (Work › List, the Backlog, the Table, the Board's
// lanes through the kit Kanban) is a lazy view, so this stays in their
// chunks (TestPMInitialPayloadWithinBudget).
import { useCallback, useLayoutEffect, useRef } from "react";
import { useRowMotion } from "./row-motion";

/** A windowed list's rows carry the virtualiser's `data-index`; its spacers
 *  and its retry row do not. */
const isWindowRow = (el: Element) => el.hasAttribute("data-index");

/** The row motion of a windowed list (Work › List, the Backlog, the Table:
 *  D351; the owner's call, D357; a windowed Kanban lane, D363). The
 *  result is the ref of the element holding the rows and the spacers
 *  (`position: relative`: the ghosts stand in it), handed on to the
 *  virtualiser's own `containerRef`. `model` is the row model the window
 *  paints: a commit under the same model only moved the window (a scroll),
 *  so it re-measures and stays still (rule 5). A change of `fold` is still
 *  too: a windowed fold plays its own reveal (`revealAfter`). `dragging`:
 *  a drag holds the list, now or at the last commit, so it stays still
 *  (rule 1: dnd-kit owns that motion). A drag's pickup can change the model
 *  before any row carries its transform (a grouped List stands every group
 *  while a card is dragged), and dnd-kit measures its droppables in that
 *  same frame: a FLIP in flight there lands the drop on the wrong row.
 *  `stand`: a caller's own say on this commit (a Kanban lane's dropped
 *  card, kit/collection/kanban useLandedRows): `still` adds to the above,
 *  `rows` narrows the window's rows, `relaid` is useRowMotion's. */
export function useWindowRowMotion(containerRef: (el: HTMLElement | null) => void, model: unknown, fold?: unknown, dragging = false, stand: { still?: boolean; rows?: (el: Element) => boolean; relaid?: string; enter?: boolean } = {}): (el: HTMLElement | null) => void {
  const box = useRef<HTMLElement | null>(null);
  const seen = useRef<{ model: unknown; fold: unknown; dragging: boolean } | null>(null);
  const ref = useCallback((el: HTMLElement | null) => { box.current = el; containerRef(el); }, [containerRef]);
  const { rows } = stand;
  useRowMotion(box, { windowed: true, still: seen.current?.model === model || seen.current?.fold !== fold || dragging || !!seen.current?.dragging || !!stand.still, rows: rows ? (el) => isWindowRow(el) && rows(el) : isWindowRow, relaid: stand.relaid, enter: stand.enter });
  useLayoutEffect(() => { seen.current = { model, fold, dragging }; });
  return ref;
}
