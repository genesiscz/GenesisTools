---
status: Accepted
date: 2026-12-08
---

# Keep a tag a word on the item and add a registry of facts about the word

A tag was only a string in `items.tags`. Nothing said which tags are meant to exist, so "Perf", "perf" and "PERF"
became three tags, a typo spread, and a picker could not tell a chosen tag from a slip. The owner decided on
2026-12-08: "some can be saved, some are just here and now ... is_saved true/false, when unsaved, it wont show it in
the default list but will in autocomplete. also will show usages (count) per tag."

A tag stays a word in `items.tags`. The table `tags` (migration `2026-12-work-v5-tags`) adds facts about the word:
`saved`, `color`, `note`, and `scope` ("" for every project, a project name for that project only), keyed by
`(scope, name)` with `name` compared without case. The migration adds one unsaved row per tag in use, spelled as
most items spell it, and rewrites no item. Usages are counted at read time with `json_each` over `items.tags`,
case-insensitively, so no counter can drift (`src/utils/work/tags.ts`). An `add` or an `edit` writes a known tag in
the registry's spelling (else in the spelling most items use) and keeps one tag per name. A rename, a merge (a rename
onto a name that exists) and a delete are one write of one `edit` per item (the store verb `retag`), so the
journal, the connector sync and an undo see ordinary edits; then the registry row follows. A tag that a state gives
(`awaits-owner`) has no row and is never renamed.

Main disadvantage: every read of the counts scans the tags of every item in scope. On the live store (about 2,500
items) that is one pass of a few thousand rows; a store a hundred times larger would want an index table.

Rejected: a join table of item to tag id (every reader, the connectors and the Swift client read the JSON column, and
all of them would change); a counter column on the registry (it drifts on every write path that forgets it); a
rewrite of the items to one spelling in the migration (an item keeps the spelling it was given until the owner
renames or merges); a client loop of edits for a rename (not atomic, and one journal request per item).
