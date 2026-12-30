---
status: Accepted
date: 2026-12-30 18:17
---

# One store for every usage event of the agents' transcripts

`ai-spend monitor` and `series` each kept a cache of the same events in a JSON file of its own. A file was read whole and written whole. The
monitor wrote 41 MB at each run that found one new line, about 330 times a day. `pivot`, `waste` and `plans` read the other file (94 MB) and,
as doors that write nothing, never brought it up to date: four days after its last write each `pivot` parsed those days again, 25 s of CPU.

## Decision

1. **One SQLite store** (`src/utils/ai/usage/spend/event-store.ts`, `ai-spend/cache/spend-events.db`), one row per event and transcript, and one
   way into it (`readIntoStore`). The monitor fills it every few minutes, so the reports find it fresh.
2. **One parser.** The store takes the events of `parseNativeChunk`. The monitor had its own, whose only other events were Claude's
   `<synthetic>` messages without tokens: half of its rows, and nothing in any total.
3. **An event keeps its token counts, not only its cost.** Another price table is one pass over the rows. Before, a new catalog price meant a
   new cache version, and with it a read of every transcript of the window.
4. **Copies stay.** A forked session holds the turns of its parent. Each copy is a row, marked as one, and the reader decides which counts,
   because that depends on the transcripts it was asked about.
5. **A door that may not write works on a copy in memory**, and so does a run on a full disk.

## Numbers

A frozen copy of 1,129 transcripts (40.7 GB), old against new code: all 32 numbers of the monitor and all 680 of `pivot` are equal.

| | Before | After |
| --- | --- | --- |
| `pivot --since 7d` | 26.8 s CPU, 1,314 MB peak | 0.7 s CPU, 307 MB peak |
| `monitor`, nothing new | 463 ms CPU, 257 MB peak | 332 ms CPU, 90 MB peak |
| `monitor`, one new line | the whole cache written (41 MB) | about 0.1 MB written |
| First fill (once) | 30 s CPU, 413 MB written | 41 s CPU, 488 MB written |
| Size | 41 MB and 94 MB | 33 MB |

## Considered

- **Fewer writes of the JSON file.** Rejected: it saves the writes and keeps the parse of 41 MB, and `pivot` stays as it was.
- **Totals per day instead of events.** Rejected: copies are told apart by the event, and `pivot` groups by hour, model, project and session.
- **The history index** (`claude-history/index.db`). Rejected: it holds usage history that cannot be made again; this store can be deleted.
