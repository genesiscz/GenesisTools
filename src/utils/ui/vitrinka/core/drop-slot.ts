// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/drop-slot.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Where a moved row lands in a rank-ordered list, in the rank door's words
// (POST /tasks/{id}/rank, store.RankTask): `before` is the neighbour that
// ends up ABOVE the moved row, `after` the one BELOW it — the server refuses
// a pair whose `before` does not currently rank ahead of `after`. Every
// surface that moves a row by hand (the Kanban's lanes, list groups, backlog
// panes, the QA panel's journey arrows) reads its neighbours here, never
// inline. Its own leaf, apart from the drag core: a first-paint surface
// that ranks by arrows imports no @dnd-kit through it.

export interface DropSlot<K = number> {
  /** The slot among the rows WITHOUT the moved one; 0 = top. */
  index: number;
  /** The neighbour that will sit above the moved row. */
  before?: K;
  /** The neighbour that will sit below it. */
  after?: K;
}

/** The slot a drop on `over` takes in `order` — the painted ids, the moved row
 *  included when it comes from this list. The row takes `over`'s place, as
 *  dnd-kit's `arrayMove` paints it: dragged down it lands under `over`,
 *  dragged up above it, and a row from elsewhere lands above `over`. No
 *  `over` is the list's end (the empty space under the last row); an `over`
 *  the list does not hold answers null. */
export function dropSlot<K>(order: readonly K[], moving: K): DropSlot<K>;
export function dropSlot<K>(order: readonly K[], moving: K, over: K | undefined): DropSlot<K> | null;
export function dropSlot<K>(order: readonly K[], moving: K, over?: K): DropSlot<K> | null {
  const rest = order.filter((id) => id !== moving);
  const index = over === undefined ? rest.length : order.indexOf(over);
  if (index < 0) return null;
  return { index, before: rest[index - 1], after: rest[index] };
}
