---
status: Accepted
date: 2026-12-29 21:01
---

# The work web records each of its calls once

The status bar of the work web shows the last write with its time, and a refused write names the rule that refused it. Both need
to know each call this tab made, with its outcome.

## Decision

1. **`callWork` in `src/work/ui/lib/api.ts` is the one place that records a call**: `WorkCallRecord` holds the method, the refs,
   the time it took, whether it was a write, the request id, and the reason of a refusal. Listeners subscribe with `onWorkCall`.
2. **A read never counts as the last action.** `WORK_READ_METHODS` lists the reads by hand, because the method table pulls server
   code into the browser; a test fails when the list and the table differ. Dry runs and settings saves are left out too.
3. **The status bar and the refusal toast are readers** (`src/work/ui/lib/last-action.ts`, `src/work/ui/components/StatusBar.tsx`).
   No component keeps a second list of calls.

## Considered

- **The store's change journal as the source.** Rejected: a refused write leaves no change, and the time a person waited is the round
  trip of this tab, not the time of the write in the store.
- **A toast for every write.** Rejected as noise; only a refusal raises a toast.

## Cost

A tab knows only its own calls. A write from the CLI or another tab reaches the page through the live events and does not show as
the last action.
