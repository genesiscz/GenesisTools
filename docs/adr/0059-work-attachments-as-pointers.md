---
status: Accepted
date: 2026-12-09
---

# Attachments are pointers, and a pasted file is a copy in the work store's folder

The item detail listed links and file paths only as words in the text and the comments, added a link as a comment, and
refused a pasted screenshot because the store had no place for a file. A bug needs its failing screenshot, its PR and
its log file as parts of the item that a reader, an agent and the CLI find in one place.

An attachment is a row of the existing `pointers` table. Two methods write them: `point { ref, kind, target, label?,
mime? }` (a `pointed` change; the same kind and target again updates the meta) and `unpoint { ref, kind, target }`
(a new change kind `unpointed` that deletes the row; the journal keeps it). A link is kind `url`, a typed path is
kind `file`. A pasted or dropped file goes to the web door, `POST /api/work/attach/<ref>?name=<name>` with the bytes as
the body (at most 20 MB): the door copies it to `<work store>/attachments/<item id>/<sha256 prefix>-<safe name>` and
points the item at that absolute path with kind `file` and the meta `label` and `mime`
(`src/utils/work/attachments.ts`, `src/work/lib/server/http.ts`). `GET /api/work/attachment/<item id>/<file>` serves
the copy to the dashboard. The CLI and the MCP tools reach `point` and `unpoint` through the method table; an agent
opens a stored file by its path with any file tool.

Main disadvantage: the copies sit beside `work.db` and are not in it, so a copy of the database alone loses them, and
`unpoint` leaves the copy on disk (a later clean-up pass can drop the files no pointer names).

Rejected: the file inside `work.db` as a blob (the database grows with every screenshot, and every reader of the
journal pays for it); a content-hash name with no item folder (no way to see or clean up one item's files); the
link as a comment (decision 3 of P18; a comment cannot be removed as an attachment, and the item has no list of them);
base64 in the JSON body of `/api/work/call/point` (the door caps a body at 1 MB, smaller than a Retina screenshot).

Update 2026-12-09 01:38 (w_tgovp3em): the clean-up happens at the unpoint itself. When the last pointer that names a stored copy
goes, the `unpoint` handler deletes the copy, and the item's folder when it is left empty. The journal keeps the old
path as text only. A path outside the attachments folder is never deleted, and a dry run deletes nothing. A periodic
sweep was the alternative; it was not chosen because the web has no undo for an unpoint, so nothing could need the file
again, and a sweep would need its own schedule.

Update 2027-01-01 19:21: the web now has an Undo for the removal of an attachment, so the update above no longer holds.
`unpoint` keeps the stored copy. The periodic `triggersRun` pass removes a copy whose last pointer the journal says
was removed more than 30 days ago, and that no pointer, item text or comment names. Main disadvantage: on a Mac where
the triggers task is not installed, the copy stays until somebody runs `triggersRun` by hand.
