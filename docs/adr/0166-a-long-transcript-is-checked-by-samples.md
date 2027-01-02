---
status: Accepted
date: 2026-12-30 16:57
---

# A long transcript is checked by samples, and its scans outlive the process

Readers of agent transcripts resume where they stopped. Before they resume, they prove that the part they know is still the same. Until now
that proof hashed every known byte again after each append, and what a scan had found was kept only in the memory of one process. Sessions
have grown to 2.86 GB. One appended line then cost 219 ms of CPU and, when the file had left the memory cache, a read of 2.86 GB. A new
process (the hub server after each code change, a command without a server) read 14 GB for one tree of 150 sessions.

## Decision

1. **A known part is hashed whole up to 16 MB. After that one block of 4 KB per MB is hashed, and the last whole block before the end**
   (`readPrefixMark` in `src/utils/ai/transcripts/file-scan.ts`). Six readers use this one function.
2. **What the byte scans found is stored** in `~/.genesis-tools/ai/cache/transcript-scans.db` (`scan-store.ts`), one row per scan and file. A file
   with the same inode, size and change times is not opened for its scan. A file that grew is checked as above and read from the stored end.
3. **An append during a read does not throw the read away.** The bytes that were read are hashed a second time, and they count when they are
   the same (`finishPrefix`). A rewrite during a read still leaves nothing.
4. **The store is a cache.** A missing, old or broken row costs a scan. A row goes after 30 days.

## What it gives up

Bytes past 16 MB that change in place, at the same length, between two samples are not seen, whether the file then grows or only gets a new
time. A change of the length moves all later bytes, so it is seen. The harnesses only append, and our own tools write a new file and rename it,
which is another inode. Until this record the check saw every changed byte.

The turn index uses the same check, so its totals have the same limit. A stricter rule there would build the index of every large open session
again at each new time, which is once an hour.

The cursor of `appendedCalls` uses it too. It reads no byte of a file whose size, inode and change times did not move.

## Considered

- **A mark over the last bytes only.** Rejected before (2026-10-08) and now: an edit with a new length far from the end is seen only because the
  bytes before the end move, and a file of repeated lines can hide that. The samples add a check in each MB for almost nothing.
- **A full hash once an hour.** Rejected: it is again a read of gigabytes, only at another time.
- **The counts in the session index.** Rejected: that database also holds usage history that cannot be made again, and these rows can.
