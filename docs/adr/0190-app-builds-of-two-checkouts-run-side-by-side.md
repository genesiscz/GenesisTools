---
status: Accepted
date: 2027-01-02 18:46
---

# App builds and tests of two checkouts run side by side when the pool is on

One lock held every build and test of the app on the Mac (0177 gave both one key), so with several agents most of them
waited. The user of the Mac wants them to run at the same time, with fewer cores while somebody works there.

## Decision

1. Each Swift tree has its own lock, and the pool's key is the tree, not the Mac.
2. The one lock of the Mac covers only the swap of the installed bundle, up to the restart of its faces and the daemon.
3. With the pool off for a session a whole run still takes the lock of the Mac: nothing else limits the load then.

## Rejected

- **Side by side also with the pool off.** Every waiting agent would start a full Swift build at once.
- **A new lock for the swap.** Checkouts with older code hold the old lock for their whole build; a new name would let
  them swap at the same moment as a new one.

## Consequences

- Two app tests at once take more memory. While the user is at the Mac they get fewer workers each (state `on`).
- A build checks again before the swap that it does not drop a part that another build installed meanwhile.
