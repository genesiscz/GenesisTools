---
status: Accepted
date: 2026-12-30 03:37
---

# The daily clones scan reads the folder states of du growth

Two background tasks walk the same trees. `tools du growth` lists only what changed, from a state file per root. The daily clones scan listed
all of it, 9.3 million files a night, although a file it can clone is at least 100 KB and few folders hold one.

## Decision

1. **The scan's walker takes the state files of `growth`, read only** (`clonesize --bigfiles --dir-state`, `dirStatesCovering()`). A folder is
   skipped when its change time equals the recorded one and its largest recorded file is below the floor. All others are listed.
2. **Every file in a plan comes from a listing made in that run.** A stale state can hide a candidate. It can never name a wrong one, and a clone
   is still compared byte by byte before the swap.
3. **Only the daily run does it.** The change time of a folder does not move when a file grows in place, so such a file is missed until the next
   weekly full walk of `growth`. The daily run comes back tomorrow. A plan that a person asked for lists everything.
4. **A state is refused, and the walk lists everything,** when it was written with excludes, belongs to another volume, is damaged, or its last
   full walk is three weeks old. Without `growth` the scan works as before.

The cost: the format of the state file has two readers now, both in `clonesize.c`.

## Considered

- **One walk for both tasks.** Rejected: they run at different times for different reasons, and a scan would depend on a task that is off by
  default. With the state the second walk costs one `lstat` per folder, mostly from memory.
- **A state file of the scan's own.** Rejected: a second copy of 136 MB with the same content, and a second owner of the weekly full walk.
- **The changed folders from the growth database.** Rejected: it stores folders of 1 MB or more and their sums, not each folder's change time.
