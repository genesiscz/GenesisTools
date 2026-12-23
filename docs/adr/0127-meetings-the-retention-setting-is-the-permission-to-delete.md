---
status: Accepted
date: 2026-12-22 23:59
---

# The retention setting of the meetings is the permission to delete

The daily pass moves the pictures of a meeting older than `capture.retentionDays` into the trash of `tools rm`. It moved
only what a rule of `tools rm` allows. No rule names a folder of the meetings store, so each path ended at the last rule:
ask the owner. Nobody is there to ask in a daily pass, so no picture ever went. A pass with a limit of 30 days on
2026-12-15 planned several meetings and moved nothing. With the default of 365 days nobody would have seen it for a year.

## Decision

1. **A path that the pass planned goes when the only answer is the last rule, `default`.** The setting names the paths and
   the age, so the owner answered already.
2. **Every rule that found something still keeps the path**: git tracks it, a repository is inside, only an administrator
   can move it, a live cache, or a hard refusal. The day log and `retention-last.json` name what stays.
3. **The way stays the trash.** `tools rm restore <batch>` brings a batch back for `grace.otherMinutes` (60). After that
   the pictures are gone.

## Rejected

- **A trusted root for the meetings store.** Then every caller of `tools rm` could delete a meeting without a question,
  also an agent. Only the pass has the owner's setting behind it.
- **One question for each batch.** The setting is the answer to that question, and a question that nobody sees keeps the
  pictures for ever again.
- **A plain delete.** The trash gives an hour to undo a wrong setting.

## Consequences

- A lower `retentionDays` deletes at the next pass, within a day. It asks nothing.
- The words from the screen, the frame list, the record and the sound stay, as before. The sound goes only when
  `capture.audioRetentionDays` is set.
