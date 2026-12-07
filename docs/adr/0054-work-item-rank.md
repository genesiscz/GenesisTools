---
status: Accepted
date: 2026-12-07
---

# Order siblings with one rank per item in one key space

The work store already kept the tree: an item has at most one `parent` reference. It had no manual order, so
children and board cards came in creation order. The web asked for a drag that puts an item between two others, in
the tree and on the board.

An item has one `rank` (`items.rank`, migration `2026-12-work-v3-rank`): a base-36 fractional key from
`rankBetween` (`src/utils/work/model/rank.ts`). The migration ranks every row once, in creation order, in ONE key
space, and a new item gets the key after the highest. `move` sets or removes the parent and writes exactly one
`ranked` change with a key between the two neighbours. `SIBLING_ORDER` (`rank, created_ts, id`) orders the children
of a parent and the roots; paged lists keep `created_ts, id`, because their cursor depends on it. A `ranked` change
never changes the revision or the update time of an item and never marks it for a connector push: one drag under
an epic with 150 paired children must not send 150 items outside.

Main disadvantage: the order is one for the whole store, so the tree and the board cannot differ, and the outside
tracker never sees it. Keys grow when many moves land on one spot, and nothing rebalances them yet.

Rejected: a rank on the parent reference (a board column has no parent, so its cards would have no order); a rank
that is filled lazily for each set of siblings (a board column mixes the children of many parents, and two sets
with equal keys leave no key between two cards); a sync of the order to the tracker (the tracker has its own order,
and each drag would be a write outside).
