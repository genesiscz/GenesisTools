# `tools du` — performance log

`src/du` exists for one reason: to be fast enough that a clone-aware scan of a
huge tree is worth running at all (a 22.7M-file home scan took 618s). Every
feature added to the native core sits in the hot loop, so an unmeasured feature
is a silent regression waiting to happen.

**Hard rule: read this file before touching `src/du/`, and append a section to it
for every feature you add.** No exceptions, including "this can't possibly cost
anything".

## How to measure

```bash
src/du/native/bench.sh <label>
```

The script rebuilds `native/clonesize.c` with `clang -O2 -pthread`, then runs
hyperfine (`--warmup 1 --runs 5`) over a fixed matrix:

| Name | Target | Mode |
|---|---|---|
| `T1 flat` | repo root | no `--depth` |
| `T1 depth2` | repo root | `--depth 2` |
| `T2 flat` | repo `node_modules` | no `--depth` |
| `T2 depth2` | repo `node_modules` | `--depth 2` |

It finishes by printing the `--json` totals for T1 so byte-level output can be
diffed across commits.

### Read the numbers correctly

- **System CPU time is the primary metric, not wall time.** The scan is
  syscall-bound (`getattrlistbulk` + `openat` + `fcntl`), and this machine is
  frequently under heavy load — the baseline below was taken at load average
  **109**, which inflates and destabilises wall time (σ ≈ 7%). System CPU time
  moves far less with unrelated load.
- **Treat < 15% wall-time movement as noise** unless system CPU time moved with
  it in the same direction.
- **Always record the load average** (`uptime`) next to the numbers.
- A run that changes `naive_bytes` / `unique_bytes` / `files_scanned` on an
  unchanged tree is a correctness bug, not a benchmark result. Check that first.

## Machine

- Mac16,5 · Apple M4 Max · 16 cores · macOS 26.3.1
- APFS, 995 GB Data volume

---

## 2026-07-27 23:05 — Baseline (before the 9-task feature wave)

Baseline commit state: `src/du/` as of `acb76f91f` (feature work stashed away for
this measurement). Load average at run time: **109.39** (heavily loaded machine).

| Benchmark | Wall mean ± σ | User | System |
|---|---|---|---|
| T1 flat | 14.150 s ± 0.914 s | 0.540 s | 76.359 s |
| T1 depth2 | 14.158 s ± 1.039 s | 0.540 s | 66.895 s |
| T2 flat | 1.356 s ± 0.180 s | 0.051 s | 6.455 s |
| T2 depth2 | 1.385 s ± 0.131 s | 0.052 s | 7.132 s |

Correctness totals for T1 (repo root), to diff against after every change:

```json
{
  "files_scanned": 711959,
  "files_listed": 713388,
  "files_opened": 468222,
  "extents": 472445,
  "threads": 16,
  "naive_bytes": 19616407552,
  "unique_bytes": 12157453308,
  "shared_bytes": 7458954244,
  "shared_pct": 38.02,
  "cross_group_shared_bytes": 253217023
}
```

Notes:

- `--depth 2` costs nothing measurable over flat — the per-file `FileRec` push
  and the node post-pass are both cheap next to the syscall load.
- 468k of 712k files get opened + extent-scanned; the private-file skip
  (`priv >= alloc && nlink <= 1 && alloc >= dlen`) avoids ~34% of the opens.
- `du -sh` on T1 runs in ~10 s and reports 18 GB against clonesize's 11.32 GB
  real unique, i.e. plain `du` overstates this tree by ~6.9 GB.

### Cross-engine reference (`tools du bench .`, same session)

| tool | wall | files/s | reported |
|---|---|---|---|
| `du -sh` | 10.01 s | - | 18G |
| clonesize (C ffi) | 12.73 s | 55,949 | 11.32 GB |
| clonesize (C proc) | 15.85 s | 44,907 | 11.32 GB |
| clonesize (Bun) | 19.84 s | 35,885 | 11.32 GB |

C-ffi and the Bun engine agreed byte-for-byte
(`naive=19616395264 unique=12157444559`) on a quiesced run.

---

## 2026-07-27 23:30 — Step 1: native-core feature wave (handoff h_c4x0xc9a t1/t3/t5/t7 + entry points for t2/t8)

What landed in `native/clonesize.c`:

- **Denial tracking** — every `open()`/`openat()` that fails with EACCES/EPERM is
  counted and the first 64 paths kept (`denied_dirs`, `denied_files`,
  `denied_paths[]`). Costs one `errno` check on an already-failing syscall.
- **`ATTR_CMN_MODTIME` added to the attrlist** (for `--changed-since`). This is
  the only change that touches the per-file hot path: the entry grew from 80 to
  96 bytes, so `getattrlistbulk` returns fewer entries per 64 KB buffer and the
  walk issues marginally more syscalls.
- **Sparse accounting** — `apparent_bytes`, `sparse_bytes`, `sparse_files`
  (per-node too). Two compares and two adds per file.
- **Second, block-aligned merge pass** — the cluster merge was extracted into
  `merge_pass(align)` and now runs twice over the same sorted extent array:
  raw (mapped bytes, unchanged semantics) and rounded out to 4096-byte
  allocation blocks (`unique_allocated_bytes`). This is the only added *pass*,
  and it is O(extents) with no extra sort.
- **`clonesize_volume_json`** (ATTR_VOL_SPACEUSED) and
  **`clonesize_partners_json`** (two-phase clone-partner query) — new entry
  points, zero cost to the normal scan path.

### A/B, same machine, binaries built from the same clang invocation

Baseline binary rebuilt from `git show HEAD:src/du/native/clonesize.c`, so this
is a true before/after rather than a comparison against yesterday's conditions.
Load average during the run: **79** (T2) / **~75** (T1).

T2 (`node_modules`), `--warmup 2 --runs 10`:

| | Wall mean ± σ | System CPU |
|---|---|---|
| BASE | 1.438 s ± 0.447 s | 5.856 s |
| NEW | 1.209 s ± 0.098 s | 6.233 s |

T1 (repo root, 712k files), `--warmup 1 --runs 5`:

| | Wall mean ± σ | System CPU |
|---|---|---|
| BASE | 13.242 s ± 1.574 s | 67.409 s |
| NEW | 12.700 s ± 0.475 s | 61.567 s |

**Verdict: no regression.** Wall time is flat-to-slightly-better on both targets
(inside σ either way). System CPU moved +6.4% on T2 and −8.7% on T1, i.e. the
two figures disagree in sign, which is the signature of machine load rather than
code. The added work (one extra O(extents) pass, a 16-byte-wider attribute entry)
is small next to the syscall floor.

An earlier single-sided run of `bench.sh` showed T2 flat at +21% wall; the direct
A/B above disproves it. **This is exactly why the A/B has to rebuild the baseline
binary rather than compare against a stored number.**

### Correctness (T1, unchanged tree semantics)

`unique_bytes`, `naive_bytes`, `extents` and `files_opened` all track the
baseline (the small drift is the live repo, ±130 KB across runs):

```
naive_bytes            19616546816
unique_bytes           12157523815   <- mapped, same definition as baseline
unique_allocated_bytes 13371289600   <- NEW: +1.21 GB the mapped figure was dropping
apparent_bytes         17448549166
private_sum_bytes       9956433920   <- "deleting this frees >= " floor
extents                     472443
files_opened                468220
```

The 1.21 GB gap between mapped and allocated on a single 712k-file repo is the
concrete evidence for handoff task t7: summing mapped extents understates real
consumption by the per-file sub-block slack, ~10% here.

---

## 2026-07-27 23:45 — Step 2: extent cache (`--no-cache` to bypass)

### Why this and not something else

Measured first, as the rule requires:

```
[profile] walk+scan 13.415s · merge 0.002s · sort+cluster 0.029s · total 13.445s
          (opened 468220/711981 files, 472443 extents)
```

**99.8% of a scan is the walk.** Merge, sort and clustering together are 0.03 s —
caching *those* would buy nothing. So the question is what inside the walk costs
the most, answered with the built-in `NOSKIP=1` escape hatch, which forces every
file open instead of only the shared ones:

| | files opened | walk+scan |
|---|---|---|
| normal | 468,220 | 13.781 s |
| `NOSKIP=1` | 711,981 | 17.969 s |

+243,761 opens cost +4.188 s → **~17.2 µs per `open()` + `fcntl(F_LOG2PHYS_EXT)`
loop + `close()`**. The 468,220 opens in a normal run are therefore ≈ **8.0 s of
the 13.8 s**. That is the thing worth caching, and nothing else is.

### What the cache stores

A file's physical extent list, keyed by `(fileid, mtime_ns, datalength, allocsize)`.
Anything that rewrites a file bumps its mtime; anything that changes its length
changes dlen/alloc. So an exact match means the extents cannot have moved and the
syscalls are skipped. `ATTR_CMN_FILEID` was added to the attrlist for the key
(entry size 96 → 104 bytes).

- One file per **volume**, `~/.genesis-tools/du/cache/extents-<fsid>.bin`, because
  fileids are volume-wide — one cache serves every scan root on that volume.
- mmap'd read-only and binary-searched, so worker threads share it lock-free.
- Written to a temp path and `rename(2)`d, so a killed scan cannot corrupt it.
- Records the previous run never saw are **carried over**, not dropped. Verified:
  scanning only `node_modules` against a whole-repo cache left the file at 29.8 MB
  rather than truncating it to the subtree.
- A fully-warm run (zero opens) **skips the rewrite entirely** — visible below as
  the merge phase going 0.500 s → 0.002 s.
- Not covered: an in-place rewrite that restores the exact mtime *and* size, and
  APFS relocating blocks without touching file metadata. `--no-cache` exists for
  both.

`--no-cache` suppresses reading only. The cache is still WRITTEN, so the run after
a `--no-cache` run is warm.

### Numbers (T1 = repo root, 712k files, 468k shared)

Phase timings from `PROFILE=1`, same session, back to back:

| run | walk+scan | merge | total | opened | cached |
|---|---|---|---|---|---|
| cold (`--no-cache`, writes) | 12.356 s | 0.487 s | 12.960 s | 468,220 | 0 |
| warm | 4.811 s | 0.198 s | 5.037 s | 0 | 468,220 |
| warm again | 4.194 s | 0.190 s | 4.413 s | 0 | 468,220 |

**~2.9× on a warm repeat scan** (12.96 s → 4.41 s), which lands within 15% of the
8.0 s the NOSKIP measurement predicted was removable.

End to end through the CLI (`tools du clonesize .`), including bun startup:

```
--no-cache   13.80s
(warm)        4.59s
```

Cache file: **29,815,928 bytes** for 468,220 records + 472,443 extents.

A later repeat under heavy load (load average ~90) measured 21.7 s → 6.6 s, i.e.
the ratio holds even when the absolute numbers do not.

### Cost when the cache is OFF

`--warmup 2 --runs 7`, step-1 binary vs step-2 binary, both without `--cache-dir`:

| | Wall mean ± σ | Wall min | System CPU |
|---|---|---|---|
| step1 (no cache code) | 23.106 s ± 3.085 s | **19.857 s** | 72.329 s |
| step2 (cache code, off) | 24.775 s ± 4.576 s | **19.827 s** | 67.290 s |

The means are useless here (σ > 3 s — a whole-volume scan was running alongside),
but the **minima are identical to 30 ms**, and system CPU is lower for step 2. The
cache code costs nothing when disabled.

⚠️ Methodology note learned the hard way: this run was polluted because a
`tools du volume` scan of the whole disk was running in the background. Never
benchmark while another scan is in flight — check `uptime` first, and compare
minima, not means, when the machine is busy.

### Correctness

Cold vs warm on `node_modules --depth 2`:

- every scalar total byte-identical (`naive_bytes`, `unique_bytes`,
  `unique_allocated_bytes`, `apparent_bytes`, `shared_bytes`,
  `cross_group_shared_bytes`, `private_sum_bytes`, `extents`, `files_scanned`)
- all **3,142 tree nodes identical** once sorted by path (the `nodes[]` array
  order and `parent` indices are thread-interning order and have never been
  stable across runs — that predates this change)
- only `files_opened` / `files_cached` differ, which is the point

Invalidation, on a fixture with three clones of one 4 MB file:

```
cold                        4 opened, 0 cached   unique 10.0 MB
warm                        0 opened, 4 cached   unique 10.0 MB
(rewrite one clone in place)
warm                        0 opened, 3 cached   unique 14.0 MB
--no-cache (ground truth)   3 opened, 0 cached   unique 14.0 MB
```

The rewritten file drops out of the cache and the total tracks the ground truth.

### Bug this caught

Adding `ATTR_CMN_FILEID` shifted every field after it in the `getattrlistbulk`
entry. The parser was updated but the *request* was not, so the scan read `dlen`
where `alloc` should be: `naive_bytes` silently became the old `apparent_bytes`
value and `files_opened` fell from 468,220 to 248,942. Nothing crashed; the output
just quietly lied. It was caught in one command by diffing against the correctness
totals recorded in this file — which is the entire reason the rule to record them
exists.

---

## 2026-07-28 00:45 — Step 3: filesystem and cloud-provider boundaries

Not a performance feature, but it changes what a scan measures, so it belongs in
this log.

### Foreign mounts

The walk now prunes mount points of *other* filesystems (`du -x` semantics),
collected once from `getmntinfo()` before the walk starts. Two spellings are
pruned, because macOS firmlinks mean the mount table records a network mount as
`/Users/<user>/<mount>` while a scan rooted at `/System/Volumes/Data` reaches the
same directory as `/System/Volumes/Data/Users/<user>/<mount>`. (Observed with an
NFS export published by a local container runtime.)
The second spelling is only generated when the scan root is under
`/System/Volumes/Data`, so ordinary scans get an empty list and pay nothing.

Cost: one `getmntinfo()` per scan, plus a string compare per directory push
against a list that is empty for normal roots.

### Cloud-provider roots — the one that actually mattered

`~/Library/CloudStorage/<provider>` and `~/Library/Mobile Documents` are **not
mounts** (same device id as everything else), so mount pruning cannot see them.

Measured failure, on the native binary directly, no bun wrapper involved: a
whole-volume scan reached 32 CPU-minutes and then stopped making progress. All 16
workers were parked in `getattrlistbulk`, and `lsof` on the process showed every
one of them sitting on a directory under
`~/Library/CloudStorage/<provider>/…`. The File Provider extension answers those
enumerations, and it was not answering.

Skipping them is also the correct measurement: the contents are largely dataless
placeholders whose bytes are on someone else's disk, and reading a placeholder can
trigger a download. A disk-usage tool must never quietly pull gigabytes over the
network in order to measure them. `--include-cloud` opts back in.

Detection is a name check (`CloudStorage` / `Mobile Documents`) plus an
8-character suffix compare on the parent (`…/Library`) — no `stat`, because
`stat`ing the provider root is itself a call that can block.

### The whole-volume reconcile this unlocked (handoff task t2)

```
Volume reconcile — /System/Volumes/Data
27,028,294 files  •  16 threads  •  804.2s

  Volume size                    994.7 GB
  Volume used (APFS)             953.2 GB  = diskutil 'Volume Used Space'
  Volume free                     14.9 GB
  Scanned unique (alloc)         897.0 GB
  UNACCOUNTED                     56.2 GB  (5.9% of used)

  ⚠ 2 cloud-provider root(s) were NOT walked
  12 mount point(s) of other filesystems were skipped
  ⚠ 276 unreadable path(s) — the prime suspect for the gap
     /System/Volumes/Data/.Spotlight-V100
     /System/Volumes/Data/.fseventsd
     /System/Volumes/Data/.DocumentRevisions-V100
     …
```

`diskutil info` read 953.7 GB immediately afterwards, against the 953.2 GB the
tool read at scan start — the volume is live and grew during the 13-minute scan.

The hand-rolled audit that produced this handoff had a **132 GB** unexplained
hole. It is now **56.2 GB**, and every remaining contributor is named on screen
instead of being invisible.

### Known limitation, unfixed

Parallelism is per-directory: one directory is one queue item, taken by one
worker. So a single pathological directory serialises the tail of a scan — the
other 15 threads finish and idle while one enumerates.

This run spent its last minutes exactly that way, inside a single application's
log directory under `/Library/Application Support/` that had accumulated **3.1M
files in one flat directory** (a crash-reporting loop writing ~36 files/minute for
60 days, 38 GB).

To be precise about what "big" means: the *directory itself* measured 99,184,928
bytes per `stat` — that is its entry storage, not any file inside it. Nothing read
a 99 MB file; a worker was calling `getattrlistbulk` in a loop over an enormous
entry list. For scale, `ls` on that directory never completed, and the cheapest
possible enumeration (name + type only) needed **357.8s at 8,671 entries/s**.

Splitting one directory's entries across workers would fix the serialisation, and
is not implemented.

**This is a case `tools du` should make easy to spot, and currently does not.**
A directory whose own `stat` size is tens of MB, or whose file count is in the
millions, is worth flagging on sight: it is both a scan bottleneck and almost
always a runaway-writer bug. Two cheap additions would surface it:

- a `--top-dirs-by-entry-count` style report, or simply flagging any single
  directory over ~100k entries in the `--depth` tree
- including the directory's own `stat` size in node output, since that is an O(1)
  proxy for entry count and needs no extra syscall

Until then the manual check is `stat -f '%z' <dir>` on anything that makes a scan
stall, and `tools du clonesize <dir> --changed-within 24h` to see whether it is
actively growing.

### Methodology warning that cost real time here

`tools <name>` runs the tool in a **child** bun process. Sampling or reading
`%CPU` from the process that `pgrep` finds first shows the *parent*, which sits in
`kevent64` at 0% CPU for the entire run and looks exactly like a hang. Two
"hangs" were diagnosed from that before the mistake was caught. Always resolve the
child (`pgrep -P <parent>`) before concluding anything about a running scan, and
prefer running `src/du/native/clonesize` directly when investigating.

---

## 2026-07-28 01:20 — Step 4: outside-scan sharing (handoff t10/t11)

### The bug being fixed

Scanning ONE SIDE of a clone pair reported the clone at full size with `0 B`
shared, because clone-dedup is only computed *within the scanned set* and nothing
in the output said so. `cp -Rcp orig clone` then scanning `clone` alone printed
naive 300 MB / unique 300 MB / shared 0 B — a free clone presented as a 300 MB
cost.

### Why the obvious detection does not work

The handoff suggested summing `allocsize − privatesize` per file. That fires just
as hard when BOTH sides are scanned (every file there is shared too), so it cannot
distinguish "shared with something I also counted" from "shared with something
outside". Working through the block algebra, the aggregate totals are degenerate:
`Σ(alloc − priv) − unique_shared − (naive − unique_alloc) ≡ 0` identically, so no
combination of existing scalars recovers the answer. It needs per-cluster file
identity.

### What was added

- `Ext` carries a `uint32 file` id, minted per worker without atomics (6 bits
  thread index, 26 bits sequence). **This grew the extent record from 24 to 32
  bytes**, which is the only reason this step needed a benchmark.
- The block-aligned merge pass sums the length of clusters touched by exactly ONE
  scanned file (`single_file`). Such a block was collected only because its file
  shares with *something* (fully private files are never opened), yet nothing else
  inside the scan references it.
- Those clusters also contain the file's own private blocks, so
  `outside_shared = single_file − Σ privatesize(opened files)`.

Human output now leads with `Deleting this frees ≥`, labels the unique figure
`(deduped WITHIN this scan only)`, and prints a yellow warning when
`outside_shared_bytes > 0`.

### Verification (the exact repro from the task)

```
scan PARENT (both sides)      naive 612.9 MB  unique 300.0 MB  shared 312.9 MB   no OUTSIDE line
scan ONE SIDE (clone only)    naive 300.0 MB  unique 300.0 MB  Shared OUTSIDE 300.0 MB + warning
```

Both halves of the acceptance hold: the one-sided scan surfaces ~300 MB, the
parent scan stays silent.

Incidentally, this repo reports **550 MB** of outside-scan sharing against the
wider volume — blocks shared with worktrees and the bun cache that a scan rooted
here counts as its own.

### Benchmark: the wider extent record

`--warmup 2 --runs 7`, T1 = repo root, previous commit's binary vs this one:

| | Wall mean ± σ | Wall min | System CPU |
|---|---|---|---|
| prev (`Ext` 24 B) | 12.117 s ± 0.751 s | 11.328 s | 66.506 s |
| now (`Ext` 32 B + file ids) | 13.271 s ± 2.489 s | **11.256 s** | 64.272 s |

The `now` mean carries an 18.6 s outlier (σ 2.489 s vs 0.751 s) from background
load. Judged the documented way — minima under load, and system CPU as the
tiebreak — the two are the same: minima differ by 0.6% in *favour* of the new
binary, and system CPU is 3% lower. No regression.

Correctness unchanged on T1: `extents` 472,443 and `files_opened` 468,220 are
byte-identical to the step-1 reference; byte totals track the live repo's drift.

Memory cost is real though unmeasured here: +8 bytes per extent is +3.8 MB on this
repo, but a whole-volume scan collects far more extents, so expect tens to
hundreds of MB more resident. Worth watching if a volume scan ever OOMs.

---

## 2026-07-29 06:14 — Review fix: file ids strided instead of bit-split

Not a feature. PR #296 review threads t23/t35 both flagged the same real defect in
the id minted by `next_file_id`, and the fix lands in the per-file hot path, so it
gets measured like everything else here.

### The defect

Ids were `(tid << 26) | (seq++ & 0x03FFFFFF)`: 6 bits of thread index, 26 bits of
sequence. `64 << 26` is 2^32, which is zero in a `uint32_t`, so worker 64 mints
exactly the same id sequence as worker 0. `--threads` accepts up to 1024
(`intOpt("--threads", { min: 1, max: 1024 })` in `src/du/index.ts`), so the
invariant the id scheme needed was never enforced anywhere. When two colliding
workers each hold a file whose blocks land in the same merged cluster,
`merge_pass` sees one file id instead of two, counts the cluster as single-file,
and inflates `outside_shared_bytes`. The 26-bit sequence was a second, softer
ceiling: 67M files per worker.

### The fix

Ids are now strided by the walk's worker count: worker `t` of `N` hands out
`t, t+N, t+2N, …`, so uniqueness holds at any thread count and the per-worker
file ceiling disappears. `spawn_walk` publishes `g_walk_threads` before creating
the workers; nothing else reads it, and `merge_pass` only ever compares ids for
equality, so no caller depended on the bit layout. The space still wraps at 2^32
ids, which is unreachable: every id owns at least one 32-byte `Ext`, so 4.3e9
files would be >137 GB of extent array and the scan dies on malloc first.

### Correctness

Old binary rebuilt from the pre-fix source into the scratchpad, so this is a true
A/B rather than a comparison against a stored number.

`node_modules`, `--json`, both thread counts, old vs new:

```
OLD t=16   extents 48483  unique_bytes 3318947018  outside_shared_bytes 361316352
OLD t=100  extents 48483  unique_bytes 3318947018  outside_shared_bytes 361316352
NEW t=16   extents 48483  unique_bytes 3318947018  outside_shared_bytes 361316352
NEW t=100  extents 48483  unique_bytes 3318947018  outside_shared_bytes 361316352
```

Byte-identical, i.e. the swap is output-neutral on the normal path. Note that the
100-thread OLD run did **not** diverge here: a collision additionally needs the
two colliding workers to hold files sharing one cluster AND to be at the same
sequence index, which is rare rather than impossible. The defect is proven by the
arithmetic, not by this run.

On a purpose-built fixture (40 x 2 MB files, `cp -Rc` clone, scanning ONE side)
the new binary returns `outside_shared_bytes = 83,886,080` identically at
`--threads` 1, 4, 16, 64, 100 and 300. Under the old scheme the 300-thread case
had no defined behaviour at all.

### Benchmark

`--warmup 2 --runs 7`, T2 = repo `node_modules`. Load average at run time:
**35.44** (busy machine).

| | Wall mean ± σ | Wall min | System CPU |
|---|---|---|---|
| OLD (bitfield id) | 1.717 s ± 0.261 s | 1.511 s | 9.773 s |
| NEW (strided id) | 1.619 s ± 0.056 s | **1.537 s** | 8.321 s |

**No regression.** Minima differ by 1.7%, far inside the documented 15% noise
band, and system CPU moved 15% in the new binary's favour. The change swaps a
shift+or for a multiply+add once per opened file, which is nothing next to the
~17 µs `open()` + `fcntl(F_LOG2PHYS_EXT)` + `close()` loop that the same file
pays for.

### `bench.sh` was aborting halfway (review thread t34)

Worth recording because it invalidates how the script's own output should be
read: `"$BIN" --json "$T1" | head -c 600` under `set -euo pipefail` killed the
run. The T1 JSON is ~213 KB (the `groups[]` array), far over the 64 KB pipe
buffer, so `head` closes the pipe, `clonesize` dies with SIGPIPE (141), and
`pipefail` propagates 141 into `set -e`. Reproduced directly: the script never
reached the line after the pipe. **Every `bench.sh` run since the extent-cache
section was added therefore skipped that section entirely.** Both pipes now
capture into a variable first and truncate from a herestring, verified to run
through to the end.

---

## 2026-07-29 06:57 — Review round (PR #302): tests only, native core untouched

**No benchmark was run, and none was needed.** This round changed no C: `git diff`
touches `src/du/lib/options.ts` (new), `src/du/lib/options.test.ts` (new),
`src/du/lib/cache.test.ts` (new), `src/du/index.ts` (imports), `src/du/lib/engine.ts`
(comment) and `src/utils/format.ts` (comment). `clonesize.c` is byte-identical, so
the hot loop cannot have moved. The rule in CLAUDE.md exists to catch unmeasured
*features*; recording the absence here keeps the log honest either way.

### What the new cache tests actually pin

eve's review thread t3 was right that the extent cache had ~200 lines of C and a
performance harness but no correctness suite. `src/du/lib/cache.test.ts` closes
that, darwin-gated (the fixture needs `cp -c`/clonefile(2)). Measured on a fixture
of one 4 MB file plus two clones:

| step | files_opened | files_cached | unique_bytes |
|---|---|---|---|
| cold (`--no-cache`, writes) | 3 | 0 | 4,194,304 |
| warm | 0 | 3 | 4,194,304 |
| after rewriting one clone in place | 0 | 2 | 8,388,608 |
| ground truth for that state (cache read off) | 2 | 0 | 8,388,608 |
| after corrupting the cache file | 3 | 0 | 4,194,304 |

Two things worth knowing for anyone extending these tests:

- **The rewritten clone is not re-opened, it is skipped.** Once it stops sharing
  blocks it becomes fully private, and the private-file skip
  (`priv >= alloc && nlink <= 1 && alloc >= dlen`) means it never gets opened at
  all. So the invalidation assertion has to be "totals track the no-cache ground
  truth", not "the file was re-opened".
- **A fully-warm scan skips the cache rewrite entirely** (`opened == 0` early
  return in `cache_write`). A carryover test that scans a subtree whose files are
  all already cached therefore never exercises the merge and passes vacuously. The
  test forces a miss by adding an unseen file first, then asserts
  `files_opened > 0` before checking the parent's records survived.

Carryover verified directly against the file header rather than inferred: `nrecs`
at offset 24 read **4** after a cold parent scan of 4 files, then **5** after a
scan of only the 2-file subdirectory. Truncation to the scanned subtree would have
left 2.

---

## 2026-07-29 07:05 — Review round 2 (PR #302): the eviction gap, answered

Still no C change, so still no benchmark owed (`clonesize.c` byte-identical since
`03a7ded22`).

Round 1 recorded `CACHE_MAX_RECS` eviction as an untested gap because crossing
2,000,000 records means creating two million shared files. The review asked the
obvious follow-up: can the branch be reached by forging the header's record count
instead of writing the files?

**No, and the reason is a guard worth knowing about.** `cache_open` computes the
bytes the header implies and refuses the file when they exceed its actual size:

```c
size_t need = sizeof(CacheHeader) + h->nrecs * sizeof(CacheEnt) + h->nexts * sizeof(CacheExt);
if (h->magic != CACHE_MAGIC || h->version != CACHE_VERSION || h->fsid != g_fsid ||
    need > (size_t)st.st_size) { munmap(...); return; }
```

Measured on the 3-file fixture: the real cache is **376 bytes** with `nrecs = 3`.
Forging `nrecs = 1,999,999` (offset 24) implies ~96 MB of records, so the whole
cache is dropped and the scan falls back to reading the filesystem:

| | files_opened | files_cached | unique_bytes |
|---|---|---|---|
| warm, real header | 0 | 3 | 4,194,304 |
| warm, `nrecs` forged to 1,999,999 | 3 | 0 | 4,194,304 |

So the forged-count route is closed by corruption detection, not by luck, and the
totals stay correct either way. Genuine eviction still needs 2M real records and
remains untested. `cache.test.ts` now pins the rejection.

### Also closed this round

`renderVolume` and `renderPartners` had zero coverage. Both are branch-heavy
(allocated-vs-mapped selection, `UNACCOUNTED` vs `over-counted`, cloud/mount/denial
sections, the 8-mount truncation, left-truncated paths), and one branch turned out
to be genuinely surprising: **`renderPartners` returns early when `partner_dirs` is
empty**, so a fixture with only `partner_files` never renders any file rows. A test
written without checking that passes for the wrong reason.

Worth recording for anyone extending `PartnersResult`: `clonesize_partners_json`
emits `denied_dirs` and `denied_files` but **never `denied_paths`**, so the partner
report's denial warning stands on counts alone and prints
`(N further denial(s) not listed)`.

---

## 2026-07-29 07:14 — Review round 3 (PR #302): eviction is reachable after all

Still no C change. This section exists to correct the one above, which overstated
its own result.

Round 2 claimed a forged record count "cannot reach the eviction branch". That is
wrong as written, and the review caught it. `cache_open`'s
`need > (size_t)st.st_size` is a **consistency** check, not a ceiling on the count:
it only rejects a cache too small for what its header claims. A file that claims
1,999,999 records **and is padded to actually hold them** passes it.

So eviction is testable in fixture time after all:

- header keeps the real magic / version / fsid, sets `nrecs = 1,999,999`, `nexts = 0`
- body is 1,999,999 zeroed `CacheEnt` records (48 bytes each) → 95,999,992 bytes
- the zeroed records have `fileid = 0`, so they match no real file: the scan opens
  all 3 fixture files and the byte totals stay correct
- `cache_write` then merges 1,999,999 carried-over records with this run's 3,
  reaching 2,000,002, which trips `n > CACHE_MAX_RECS` and the recency truncation

Result, measured: the rewritten cache holds **exactly 2,000,000** records, and the
whole scan takes **0.26s**. The eviction branch is now covered by
`cache.test.ts` ("evicts down to CACHE_MAX_RECS when the merged set overflows"),
and the full du + format suite still runs in well under a second.

The distinction worth keeping: the size check protects against an **inconsistent or
truncated** cache (out-of-bounds reads), and nothing more. It is not a bound on
`nrecs`, and it should not be described as one.

---

## 2026-07-29 07:44 — Review round 4 (PR #302): integer overflow in the cache header check

**This round DID change `clonesize.c`,** so unlike rounds 1-3 it gets measured. The
change is a security fix in `cache_open`, which runs **once per scan** (called from
`run_scan`, one call site), not in the per-file path. `cache_lookup` — the function
actually in the hot loop — is untouched.

### The bug

`cache_open` validated the header by multiplying the counts out first:

```c
size_t need = sizeof(CacheHeader) + (size_t)h->nrecs * sizeof(CacheEnt) + (size_t)h->nexts * sizeof(CacheExt);
if (... || need > (size_t)st.st_size) { munmap(...); return; }
```

`h->nrecs` is a `uint64_t` read straight off disk, and the product wraps a 64-bit
`size_t`. `sizeof(CacheEnt)` is 48, and **48 · 2^60 = 3 · 2^64 ≡ 0 (mod 2^64)** — so
`nrecs = 2^60` makes the record term exactly zero, `need` collapses to the 40-byte
header, the size check passes, and `g_cache_nents` becomes 1.15e18. `cache_lookup`
then binary-searches that many entries across a 280-byte mapping.

Verified on the pre-fix binary, four forged headers, same fixture:

| forged header | pre-fix | post-fix |
|---|---|---|
| `nrecs = 2^60` | **exit 139 (SIGSEGV)** | rejected, totals correct |
| `nrecs = UINT64_MAX` | rejected | rejected |
| `nexts = UINT64_MAX` | rejected | rejected |
| `nrecs = 2^60`, `nexts = UINT64_MAX` | **exit 139 (SIGSEGV)** | rejected, totals correct |

Two of four bypassed. `UINT64_MAX` alone does **not**: `(2^64−1)·48 mod 2^64` is
huge, so the sum stays over the file size. The dangerous shapes are the ones whose
product wraps *near zero*, which needs a count that is a multiple of 2^60 (for
`nrecs`) or a companion term that pulls the total back down.

### The fix

Bound each count by **division** against the bytes that are actually present, before
anything is scaled:

```c
size_t avail = (size_t)st.st_size - sizeof(CacheHeader);
if (... || h->nrecs > avail / sizeof(CacheEnt)) { munmap(...); return; }
size_t after_ents = avail - (size_t)h->nrecs * sizeof(CacheEnt);
if (h->nexts > after_ents / sizeof(CacheExt)) { munmap(...); return; }
```

Division cannot overflow, and the multiplication that remains is provably in range.
The earlier `st.st_size >= sizeof(CacheHeader)` check keeps `avail` from underflowing.

### Correctness

Byte totals on `node_modules`, pre-fix binary vs fixed, **all identical**:
`files_scanned` 94696 · `files_opened` 94691 · `extents` 95834 ·
`naive_bytes` 2461622272 · `unique_bytes` 2061258070 ·
`unique_allocated_bytes` 2289090560 · `shared_bytes` 400364202 ·
`outside_shared_bytes` 2257260544.

The padded-cache eviction test from round 3 still passes, which is the check that
matters for false rejection: a *legitimate* header claiming 1,999,999 records with
the bytes to back it up is still accepted.

### Benchmark, and why the numbers say nothing

T2 (`node_modules`), `--warmup 2 --runs 7`. Load average at run time: **54-65**.

| | Wall mean ± σ | Wall min | System CPU |
|---|---|---|---|
| OLD (multiply-then-compare) | 2.894 s ± 0.787 s | 2.084 s | 24.772 s |
| NEW (divide-then-bound) | 3.113 s ± 0.446 s | 2.564 s | 29.027 s |

Read naively that is a 23% regression on minima — which would be impossible, since
the change is two divisions executed **once per scan**. So the control was run: the
**same old binary against itself**, back to back.

| | Wall mean ± σ | Wall min | System CPU |
|---|---|---|---|
| CONTROL A (old binary) | 3.212 s ± 0.820 s | 2.141 s | 32.131 s |
| CONTROL B (same old binary) | 3.137 s ± 0.379 s | 2.543 s | 31.006 s |

**Identical code shows a 19% spread on minima and its own system CPU moved 24.8 s →
32.1 s across runs.** The OLD-vs-NEW difference is smaller than the noise floor of
the machine at this load, so the benchmark cannot resolve this change and no
conclusion should be drawn from it in either direction.

**Methodology note worth keeping:** when a measurement disagrees with the structure
of the change, run the same binary against itself before believing the measurement.
This log has twice recorded a "regression" that a control would have dismissed.

---

## 2026-07-29 08:11 — Review round 5 (PR #302): the same overflow, at two more sites

Round 4 fixed the header counts in `cache_open`. Review then found the identical
class one function away, and grepping for it found a third site nobody had
reported. **`cache_lookup` runs once per shared file, so this one IS in the hot
loop** and is measured below.

### The three sites

`off` and `count` are read straight out of the cache file, so `off + count` wraps
a 64-bit unsigned and lands back under the limit:

| site | check | status |
|---|---|---|
| `cache_open` header counts | `nrecs * sizeof(CacheEnt)` overflowed | fixed round 4, now routed through the helper |
| `cache_lookup` per entry | `e->ext_off + e->ext_count > g_cache_nexts` | **reported** (CodeRabbit, Critical) |
| `cache_write` carryover | `&g_cache_exts[g_cache_ents[oi].ext_off]`, **no check at all** | **found by grep, unreported** |

All three now go through one helper, per the repo's fix-at-the-root rule:

```c
static inline int range_within(uint64_t off, uint64_t count, uint64_t limit) {
    return off <= limit && count <= limit - off;
}
```

Call sites divide rather than multiply when the limit is in bytes, so nothing is
ever scaled before it is bounded.

### What the per-entry bug actually did (it does not crash)

Worth recording precisely, because the obvious guess is wrong. Forging one
record's `ext_off` to `UINT64_MAX` on the 3-clone fixture:

| | files_cached | files_opened | unique_bytes |
|---|---|---|---|
| pre-fix | 3 | 0 | **7,667,827,374,364,295,172** |
| post-fix | 2 | 1 | 4,194,304 |

**7.7 exabytes reported from 12 MB of files, silently, exit 0.** It does not
segfault because the pointer arithmetic wraps too: `ext_off * sizeof(CacheExt)`
lands just *before* `g_cache_exts`, which is still inside the mapping, so the
scan reads whatever bytes are there and believes them. On a large cache the same
wrap can reach past the end of the mapping. Silent wrong output is the realistic
failure, not a crash.

The fix degrades gracefully: only the poisoned record is dropped (`cached` 3 → 2)
and its file is re-read from disk (`opened` 0 → 1). Rejecting one entry never
throws the whole cache away.

### Correctness

Round-4 binary vs round-5 on `node_modules`, all ten totals identical:
`files_scanned` 94696 · `files_opened` 94691 · `files_cached` 0 · `extents` 95834 ·
`naive_bytes` 2461622272 · `unique_bytes` 2061258070 ·
`unique_allocated_bytes` 2289090560 · `shared_bytes` 400364202 ·
`outside_shared_bytes` 2257260544 · `private_sum_bytes` 282624.

### Benchmark: warm-cache path, where `cache_lookup` is hottest

T2 (`node_modules`) against a pre-warmed cache so every timed run is a pure
`cache_lookup` workload. `--warmup 2 --runs 7`, load average **54**. The control
(the R4 binary run a second time under a different label) is included in the same
invocation, which is the only way to read these numbers honestly:

| | Wall mean ± σ | Wall min | System CPU |
|---|---|---|---|
| R4 (add-then-compare) | 352.6 ms ± 23.9 ms | 332.7 ms | 4093.6 ms |
| R5 (`range_within`) | 341.9 ms ± 20.1 ms | 319.0 ms | 3558.0 ms |
| **CONTROL (R4 again)** | 298.3 ms ± 10.2 ms | 283.9 ms | 3054.9 ms |

**R4 disagrees with itself by 18% on the mean and 34% on system CPU, and R5 lands
between R4's two measurements.** The change swaps one add-and-compare for a
compare-subtract-compare once per cache hit; it is far below what this machine can
resolve. No regression, and no claim of an improvement either.

### `bench.sh` fixes from the same round

- **The caller's label no longer reaches a benched command.** `LABEL` (`$1`) was
  interpolated into `CACHE_DIR`, which is pasted into the single-quoted hyperfine
  command strings — a label containing `'` broke out and ran arbitrary commands.
  Verified: the old construction executed an injected `touch`, the new `mktemp -d`
  path does not. The label still appears in the human header, where it is echoed.
- **`uptime` is printed at start, after the matrix, and at the end.** The doc has
  required the load average since the first entry and the script never captured
  it. Immediately useful: the verification run started at load **14.48** and hit
  **87.64** by the end of the matrix, which is precisely the swing that makes
  single-sided wall-time numbers worthless.
- **The correctness cross-check prints the real totals**, not `head -c 600` of the
  JSON — a fixed byte prefix is arbitrary once `groups[]` grows, so a "correctness
  diff" could silently compare nothing.

## 2026-09-02 19:01 — `--bigfiles`: a listing-only pass for the clones dedupe walk

`tools macos clones reclaim` needs one thing from a 13.7M-file worktree fleet: the
few thousand regular files at or above its 10 MB floor, with size and mtime. The
in-process `walkFiles` generator did that at ~27k files/s (505 s of a 563 s cold
plan), so the walk moved into the native core as a separate mode. Nothing in the
`du` scan path changed: `--bigfiles` has its own attribute list, worker function
and output; `g_al`, `process_dir` and `run_scan` are untouched, and a `du` parity
run on this worktree's `node_modules` (old binary from the main checkout vs the
new one) reported identical `files_listed` / `files_scanned` / `naive_bytes` /
`unique_bytes`.

What the mode does differently from the scan, and why:

- **No `ATTR_CMNEXT_PRIVATESIZE`.** Measured on one 378,708-file `node_modules`
  with a probe that only varies the attribute set (16 threads, 3 interleaved
  runs each): name+type+datalength **~6 s system CPU**, the same plus
  privatesize **~12 s**. The dedupe pipeline resolves clone families for the
  candidates on the JS side (a few thousand `getattrlist` calls), so the walk
  does not pay for it on every entry.
- **No opens.** Nothing is extent-scanned; the pass is `open(dir)` +
  `getattrlistbulk` only.
- **Many roots in one queue.** The 233 fleet roots go into the same work queue,
  so small trees do not serialise behind big ones.
- **`--prune-name`.** Name-based pruning (`.git`) lives in the walker, which is
  what lets `duplicates` and the scan daemon use the native pass too.
- Output is sorted by path, so it is stable across worker interleavings.

Numbers (load average 13–22 throughout, other sessions active):

| target | files | dirs | wall | system CPU | big (≥10 MB) |
|---|---|---|---|---|---|
| one worktree `node_modules` | 378,708 | 36,054 | 0.89 s | 6.4 s | 76 |
| a 41-worktree fleet, 233 roots | 13,688,184 | 1,439,649 | 37.5 s | 303 s | 2,680 |

The fleet number is kernel-bound: 16 and 32 threads both land at ~38–40 s with
~310–365 s of system time, i.e. about 22 µs per entry with ~8 cores' worth of
parallelism before APFS stops scaling. `find -type f` over the same single tree
costs ~6 µs per entry (no per-inode lookup), which is the floor a walk that needs
sizes cannot reach. `searchfs(2)` over the whole Data volume (29M inodes,
datalength ≥ 10 MB) was also tried and did not return within 2 minutes.

### 2026-09-02 23:33 — `bench.sh bigfiles-after`: the fixed matrix, before and after the `--bigfiles` mode

Run with `src/du/native/bench.sh bigfiles-after` on this branch (the harness rebuilds the
binary from the working tree). The "old" binary is `clonesize.c` from the merge base
(`origin/feat/2026-08-30-enhancements`), built with the same `clang -O2 -pthread`.

- `uptime` at start: `load averages: 19.68 33.32 38.34`; after the matrix: `62.02 43.63 41.82`;
  at the end: `61.74 45.42 42.54` (32 users, a full test suite and an iOS build had just run).
  System CPU is the metric below; wall time on this load is not comparable to earlier sections.

| mode | wall (mean ± σ, 5 runs) | user | system CPU |
|---|---|---|---|
| T1 flat | 3.797 s ± 0.126 s | 0.150 s | 24.502 s |
| T1 depth2 | 4.516 s ± 0.865 s | 0.148 s | 19.717 s |
| T2 flat | 2.247 s ± 0.180 s | 0.080 s | 10.415 s |
| T2 depth2 | 2.091 s ± 0.081 s | 0.085 s | 13.052 s |
| T1 cache-cold (3 runs) | 3.726 s ± 0.097 s | 0.158 s | 23.610 s |
| T1 cache-warm (3 runs) | 524.5 ms ± 11.9 ms | 54.5 ms | 3.513 s |

`--json` totals, old binary vs new binary, same targets, run back to back. Every scalar the
harness diffs is byte-identical for both targets (the full per-group lines were compared too):

| target | files_scanned | files_listed | naive_bytes | unique_bytes | shared_bytes |
|---|---|---|---|---|---|
| T1 (this worktree), old = new | 174,671 | 175,246 | 3,616,108,544 | 2,836,356,762 | 779,751,782 |
| T2 (its node_modules), old = new | 100,501 | 100,647 | 2,557,087,744 | 2,133,221,171 | 423,866,573 |

Identical totals are the requirement here: `--bigfiles` is an additive mode and the scan
path did not change, so nothing may move. Nothing did.

## 2026-09-03 03:53 — --bigfiles prunes foreign mounts, reports roots and read errors

PR #345 review fixes in `src/du/native/clonesize.c`. Three changes, all inside the
`--bigfiles` path plus argument parsing:

1. `big_process_dir` now prunes a subdirectory that `is_excluded` names, so the big-file
   walk skips other volumes' mount points exactly as the scan path does.
   `collect_foreign_mounts` is split into `reset_foreign_mounts` + `add_foreign_mounts`,
   and `--bigfiles` collects for every root instead of only the last one.
2. `getattrlistbulk` returning -1 is counted as a read error (JSON `read_errors`, one
   stderr line each) and makes the binary exit 1, so the caller falls back to its own walk
   instead of reading a truncated listing as a clean one.
3. The positional-roots array grows on demand instead of dropping everything past 4096, and
   the JSON carries `roots` so the caller can compare roots sent against roots walked.

**What deliberately moves.** `--bigfiles` over a directory that contains a foreign mount now
returns the files on THIS volume only. Measured on `/Library/Developer/CoreSimulator/Volumes`,
which holds two read-only simulator runtime volumes:

| binary | files_listed | dirs | wall |
|---|---|---|---|
| before | 1,033,186 | 401,342 | > 60 s |
| after | 0 | 2 | 0.06 s |

Cross-volume pairs could never be cloned anyway (`clonefile(2)` needs one volume), so they
only inflated the reclaimable total and then failed at apply time.

**What must not move: the scan path.** `--json --quiet` over this worktree, old binary vs new
binary, back to back on the same tree: every scalar in the JSON is identical (diffed
programmatically, empty diff).

**Benchmark matrix** (`src/du/native/bench.sh`, hyperfine, 5 runs, warmup 1). The machine was
heavily loaded and the load moved a lot during both runs, so wall time is not comparable
between them; system CPU is the metric.

- baseline `uptime`: start `load averages: 16.72 19.94 20.94`, after the matrix `63.89 35.77 27.09`, end `71.37 42.59 30.10`.
- after `uptime`: start `load averages: 10.64 21.30 24.03`, after the matrix `48.27 32.44 28.08`, end `73.83 40.22 31.09`.

| mode | before wall | before system CPU | after wall | after system CPU |
|---|---|---|---|---|
| T1 flat | 7.160 s ± 0.659 s | 75.304 s | 7.505 s ± 0.231 s | 90.444 s |
| T1 depth2 | 7.374 s ± 0.369 s | 82.668 s | 7.093 s ± 0.281 s | 80.894 s |
| T2 flat | 4.463 s ± 0.270 s | 49.780 s | 4.259 s ± 0.181 s | 45.461 s |
| T2 depth2 | 3.873 s ± 0.703 s | 31.062 s | 4.212 s ± 0.301 s | 48.847 s |
| T1 cache-cold (3 runs) | 7.353 s ± 0.245 s | 75.047 s | 6.725 s ± 0.169 s | 53.621 s |
| T1 cache-warm (3 runs) | 661.8 ms ± 78.8 ms | 7.358 s | 640.2 ms ± 164.6 ms | 1.989 s |

The system-CPU spread across arms is larger than any effect these changes could have: the scan
path executes the same instructions (the split of `collect_foreign_mounts` is reset-then-append,
byte-identical in behaviour for a single root) and the identical `--json` totals prove it. Read
the table as "no regression visible above the noise on a load-average-30 machine", not as a
measurement of the change.

## 2026-09-03 04:27 — `--bigfiles` records every non-permission open failure

`big_process_dir` counted only EACCES/EPERM when `open` failed, so EMFILE, ENFILE, EIO, ENOENT
and ENOTDIR dropped a whole subtree with `read_errors` still zero and the process exiting 0.
The TS caller then accepted a truncated candidate list instead of falling back to the
in-process walk. Every other errno now goes through `note_read_error`, which is what makes the
exit code non-zero.

No measured number moves. This is error accounting only: the walk enters the same directories,
lists the same files, and emits the same `files_listed` / `dirs` / `files[]` on every tree that
scanned cleanly before. No bench matrix was run.
(lines)

---

## 2026-09-09 17:11 — Test suite speed: the 4100-root fixture stops writing 4.1 GB

**No benchmark matrix was run, and none was needed.** `clonesize.c` is byte-identical;
the only change is `src/du/lib/bigfiles.test.ts`.

The "reports the roots it accepted and no read errors" case exists for the 4096-root cap
that used to drop every root past it, so the ROOT COUNT is what it pins. It also gave every
one of those 4100 roots a one-megabyte file against a one-megabyte floor, which wrote
**4.1 GB** to the temp volume per run and then deleted it. The floor and the file now sit at
one byte each, so the same three assertions hold — `roots === 4100`, `files.length === 4100`,
`readErrors === 0` — on 4.1 KB of writes.

| | before | after |
|---|---|---|
| file wall time (`bun run test --profile --jobs 1`) | 29.7 s | 1.3 s |
| bytes written by the fixture | 4.1 GB | 4.1 KB |
| tests / assertions | 6 / unchanged | 6 / unchanged |

Nothing about the scan semantics moved: `min_bytes` is a filter the caller passes, and every
file in that fixture is above the floor in both arms, so `files_listed` is 4100 either way.

## 2026-09-16 21:39 — `macos clones measure` calls the du engine, and what that costs

`measure`'s "real" was Σ per-file PRIVATESIZE, which reads 0 for a tree whose files all clone
each other: `du clonesize` called the same 4 MB tree 4 MB unique while `measure` printed
`real: 0`. Each tool was wrong on the other's easy case. `measure` now calls `scanWithCFfi`
and reports both figures, `unique` (what it occupies) and `frees ≥` (what deleting returns).

**This deliberately changes what is counted**, per the rule at the top of this file: a new
`uniqueAllocated` total appears, and no existing total moves. Verified on the clones matrix —
8 cases changed output, all of them the added field, 0 otherwise.

### The cost, measured

It is a SECOND full walk of every root, on top of `gatherEnrichedRecords`. `PROFILE=clones`
attributes it as `measure.du-engine`:

| tree | files | `measure.du-engine` | measure total |
|---|---|---|---|
| fixture `c-worktrees` | ~50 | 117 ms | ~360 ms |
| a client app's `ios/Pods` | ~40 k | 119-204 ms warm | ~520 ms |
| a client monorepo with 19 worktrees | 5.8 M | — (`du clonesize --depth 1` alone is ~195 s) | — |

So on a multi-million-file tree this roughly doubles a read-only `measure`. `--no-unique`
skips it: the 40 k-file tree drops from ~0.52 s to 0.31 s.

### Filters are NOT passed through, on purpose

The du engine prunes by absolute subtree; `measure` filters by glob. Passing one as the other
would compute the two totals over DIFFERENT file sets. Verified before the fix: excluding one
framework subtree moved `allocated` by 20,480 B and left `uniqueAllocated` byte-identical, so
the output silently disagreed with itself. A run with `--include`/`--exclude` now returns
`uniqueAllocated: null` rather than a number that cannot be compared to the one beside it.

Raised by eve-bot-lovinka on PR #393; the perf half was its finding, the filter half fell out
of checking it.

## 2026-10-13 21:42 — `--index`: one listing walk per tree for the persisted index (`tools du index`)

A new mode of `clonesize.c` for `tools du index build|update|query|diff`. It has its own
`idx_process_dir` and attribute list; `g_al`, `process_dir`, `run_scan` and the `--bigfiles` walk
are untouched (only `main` gained flags, and an `--exclude` past the 256 cap is now an error in
`--index` mode instead of a silent drop). Each directory's direct files are summed in stack locals
and written once into its own node (nodes live in fixed 64k chunks, so no lock and no per-file
record), then one descending-id pass rolls up and folds every subtree under `--min-dir-bytes`
(1 MiB) into its stored ancestor. No file is opened. `--region DIR --keep-file F` re-walks one
stored directory for `update`, skipping its stored children whose name and inode match.

**What it counts.** The root row's `alloc_bytes` is `clonesize`'s `naive_bytes`: equal in every
round on GenesisPlayground (15,062,986,752) and, on the live GenesisTools checkout, in the rounds
where both arms saw the same tree state (25,929,195,520 and 25,929,383,936). `files` counts every
listed regular file (including `alloc == 0`), so it is `files_listed`, not `files_scanned`.

**Method.** `bun src/du/native/bench-index.ts` (new): every sample a fresh process under
`/usr/bin/time -l` (CPU = user + system, children included; peak RSS), arms interleaved (round r
starts at arm r), 5 rounds, load average recorded per sample, free space checked per round.
Targets: the GenesisTools main checkout and GenesisPlayground, each without its `.worktrees`.
`du` and `--depth 6` run at their default thread count (16), `--bigfiles` too; `--index` defaults
to `min(8, CPUs)`. The `before` arms ran with `clonesize.c` as of 041adfa93 (before this change), built into
scratch; the `after` arms with this commit's binary. Raw output: session scratch
`a1-du/before.{log,json}` and `a1-du/after.{log,json}`.

- before: 21:03 to 21:08, `load averages: 17.80 25.45 27.08` → `29.85 26.15 26.72`.
- after: 21:28 to 21:39, `load averages: 9.40 13.10 16.82` → `28.86 30.36 25.78` (peaked at 48
  in round 3 while other sessions built Swift). Wall time in the after run is noisy; CPU less so.

GenesisTools checkout (906,7xx files, 114,735 directories), medians of 5 (min to max):

| arm | wall | CPU (user + sys) | peak RSS |
|---|---|---|---|
| before `du -sk` | 16.06 s (14.50-17.02) | 6.18 s | 4 MB |
| before `clonesize --depth 6` | 29.81 s (20.71-33.81) | 320.4 s | 109 MB |
| before `clonesize --bigfiles` | 3.90 s (3.16-5.22) | 39.4 s | 5 MB |
| after `du -sk` | 21.23 s (17.86-50.07) | 8.88 s | 4 MB |
| after `clonesize --depth 6` | 32.41 s (25.65-40.33) | 266.2 s | 103 MB |
| after `clonesize --bigfiles` | 5.81 s (4.99-5.87) | 40.9 s | 4 MB |
| after `clonesize --index` (private) | 11.00 s (6.24-16.14) | 43.9 s | 17 MB |
| after `clonesize --index --no-private` | 6.51 s (2.78-8.06) | 19.7 s | 17 MB |
| after `tools du index build` (private, SQLite included) | 10.05 s (5.44-26.38) | 35.2 s | 63 MB |
| after `tools du index update --paths src/utils` | 0.68 s (0.17-1.49) | 0.11 s | 45 MB |

GenesisPlayground (296,082 files, 26,513 directories):

| arm | wall | CPU (user + sys) | peak RSS |
|---|---|---|---|
| before `du -sk` | 5.15 s (3.91-6.40) | 1.84 s | 4 MB |
| before `clonesize --depth 6` | 6.37 s (5.11-6.65) | 59.6 s | 32 MB |
| before `clonesize --bigfiles` | 1.29 s (1.16-1.42) | 12.2 s | 4 MB |
| after `du -sk` | 8.10 s (5.71-9.17) | 2.79 s | 4 MB |
| after `clonesize --depth 6` | 7.34 s (6.55-8.90) | 64.6 s | 33 MB |
| after `clonesize --bigfiles` | 1.57 s (1.44-2.55) | 10.9 s | 4 MB |
| after `clonesize --index` (private) | 5.64 s (5.33-6.74) | 19.1 s | 6 MB |
| after `clonesize --index --no-private` | 1.34 s (1.18-2.01) | 5.70 s | 6 MB |
| after `tools du index build` (private, SQLite included) | 6.37 s (3.43-11.14) | 17.5 s | 51 MB |
| after `tools du index update --paths cs2d-web` | 0.21 s (0.16-0.35) | 0.12 s | 45 MB |

What the numbers say:

- **`--depth`, `--bigfiles` and `du` did not move** beyond the load: the after run was the noisier
  one (wall up, CPU within each other's ranges), and the scan code is the same.
- **PRIVATESIZE is the price of the "shared" figure.** `--index` with it against without it:
  2.2× the CPU on GenesisTools (43.9 vs 19.7 s) and 3.4× on GenesisPlayground (19.1 vs 5.7 s,
  ranges not overlapping), 1.7× and 4.2× the wall. The design guessed 1.3 to 2× wall. It stays on
  by default (it is the delete-decision number); `--no-private` is the fast path.
- **Against what it replaces:** a full index build costs 7.6× less CPU than `clonesize --depth 6`
  on GenesisTools (35 vs 266 s) and 3.4× less on GenesisPlayground, at a third of the wall time,
  and then every answer is a SQLite read. `du -sk` is single-threaded and spends less CPU but 2×
  the wall, and keeps nothing.
- **SQLite is not the cost:** ingest plus commit took 36 ms for 8,156 rows (GenesisTools) and
  12 ms for 2,585 rows (GenesisPlayground). The databases are 1.1 MB and 0.45 MB. The stored share
  is 7.1% and 9.8% of the directories, which matches the 1 MiB cutoff estimate (about 10%).
- **An update is two orders of magnitude cheaper than a build:** 0.11 s of CPU against 35 s on
  GenesisTools. Inside the tool it took 26 to 69 ms (10 to 39 ms of walk for 1,224 files) in three
  runs at load 31, 0.10 to 0.20 s wall with Bun's start; the 0.68 s median above is load noise.
- **Memory:** the C walk peaks at 17 MB on 115k directories (one 96-byte node per directory,
  nothing per file), against 103 MB for `--depth 6`. The Bun side adds about 45 MB.

Acceptance targets from the design (2026-10-13 explore note, section J):

| target | measured | verdict |
|---|---|---|
| `--no-private` within 1.3× `--bigfiles` wall (GenesisTools) | 6.51 vs 5.81 s (1.12×) | met |
| private within 2× `--bigfiles` wall | 11.00 vs 5.81 s (1.89×) | met, barely |
| private under ⅓ of `--depth 6` wall | 11.00 vs 32.41 s (0.34×); the full build 10.05 s (0.31×) | met for the build, at the line for the walk |
| peak RSS under 100 MB on GenesisTools | 63 MB (the C walk 17 MB) | met |
| one-region update under 0.5 s median | 0.21 s (GP); 0.68 s (GT, noise; 0.10 to 0.20 s re-run) | met at normal load |

**Identical totals, old binary against new, back to back** on GenesisPlayground (21:55):
`--depth 2 --threads 8` byte-identical in every scalar and in all 197 nodes compared by path (the
node ORDER differs between any two runs, because ids follow discovery order); `--bigfiles` output
identical (296,100 files listed).

**A finding the benchmark trees could not show: a `$HOME` walk hung.** The first `$HOME` run
(21:40, `taskpolicy -b`) stopped at 11.4M files: all 8 workers sat in `open()` under
`~/Library/Containers` at 0% CPU (`sample` showed eight `__open` frames). That is macOS holding the
open of another app's data until a privacy prompt is answered. `--bigfiles` and `--depth` walk the
same way and would hang the same way. `--index` now has a stall watchdog on its progress tick: a
worker whose folder makes no progress for `--stall-seconds` (10) is given up, the folder is
flagged blocked (32), its job counts as done and a replacement worker continues. Cost on a normal
walk: one lock round-trip per listing batch per worker. Measured at 21:58 on GenesisPlayground,
the walker before and after the watchdog interleaved, 7 rounds each, load 14 to 15 with the
second `$HOME` build running at background priority: CPU median 10.84 s before, 9.21 s after
(ranges 9.97-13.92 and 8.76-15.71), wall median 3.78 s and 4.23 s, the same root total
(15,065,477,120) in all 14 runs. No cost visible above the noise. Test hook:
`CLONESIZE_TEST_BLOCK_DIR` parks one folder's `open()` forever.

Correctness is pinned by `src/du/lib/index/index.test.ts` (18 tests): every stored row equals a
recursive `lstat` oracle, the root equals `clonesize` `naive_bytes`, and an update after add,
grow, delete, rename, promote and demote equals a fresh build row for row (a negative control
that drops the ancestor delta fails it).

### 2026-10-13 22:13 — One `$HOME` data point (`tools du index build`, background priority)

Run once, 21:56 to 22:12, with `taskpolicy -b` (the nightly task's priority), the database in
session scratch, `fseventsd` calm (30 MB, 0.5% CPU), load `12.07` → `11.30` (1-minute; the
15-minute average went 20.9 → 31.7 while other sessions built). From a terminal without the
"data of other apps" permission, so the privacy gate was in the way.

| result | value |
|---|---|
| files / directories | 14,157,311 / 1,972,357 |
| stored rows | 129,905 (6.6%), 1,842,453 folded below 1 MiB |
| allocated / logical / private | 782.6 GB / 1,784.6 GB (sparse VM images) / 598.6 GB |
| big files (≥ 8 MiB) | 10,337 |
| database | 20.0 MB (the design estimated about 24 MB) |
| wall / CPU | 915.6 s (walk 912.8 s) / 706 s (7.4 user, 698.7 sys) |
| ingest + commit | 1.85 s for 129,905 rows |
| peak RSS | 242 MB (the largest process; the target was under 500 MB) |
| blocked / read errors / denied | 57 / 199 / 1 |
| skipped | `~/Library/CloudStorage`, `~/Library/Mobile Documents` |

- **Background priority is slow:** 15.5k files/s against 250k to 280k in the foreground runs above.
  At this rate the nightly build takes about 15 minutes, inside the 45-minute task timeout.
- **The privacy gate:** 57 folders were given up after 10 s each (Parallels `.pvm` bundles and
  Xcode bundles in `~/Documents`, `~/.claude.bkp/projects/*`, containers), all still parked in
  `open()` minutes later. 199 read errors were `open` answering `EINTR` under
  `~/Library/Containers` and `~/Library/Group Containers` (379 and 28 log lines over both runs),
  plus 10 `ETIMEDOUT` from `getattrlistbulk`. The Disk Manager should run the build from an app
  that holds Full Disk Access; the result names every blocked folder.
- **Queries on this database** (in process, median of 5): a folder with its children and top 10
  files 1.3 to 2.7 ms, the 50 largest files 0.9 ms, the 50 largest folders by own bytes 77 ms (a
  correlated sum over 130k rows). Through the CLI, 0.06 to 0.25 s wall, mostly Bun's start.

## 2026-10-13 22:51 — `--index` review fixes: blocked folders cannot exhaust the walker

From the CLI review (vault `GenesisTools.native/DiskManager/2026-10-13-Review-CLI.opus.md`, M1):
the watchdog replaced every given-up worker, up to 512, so a pending privacy prompt in front of
`~/Library/Containers` (1,195 entries here) could still use up the pool and hang the walk. Now
the second given-up child of a folder (never the walk root) gives up that folder's queued and
later children without opening them, at most 64 threads may be stuck, and at that cap, once no
live worker is left, the queue is given up so the walk ends with every folder listed. All of one
tick's give-ups are gated before replacements start. The end row gains `workers`.

- **Fake blocking opener** (`CLONESIZE_TEST_BLOCK_NAME_PREFIX`): 100 blocked siblings, 4 threads,
  `--stall-seconds 1`: 100 blocked, 8 workers, 1 s (before: one replacement per blocked folder,
  104 workers). Cap test (`CLONESIZE_TEST_MAX_STUCK=2`, 8 blocked folders in 8 parents): ends.
- **Cost on a normal walk** (the gate check is one atomic load per pushed folder while nothing is
  gated): GenesisPlayground, before and after interleaved, 7 rounds each, load 17 → 11. CPU median
  10.54 s before, 10.07 s after (ranges 9.12-13.37 and 9.51-13.41); wall 2.85 s and 2.83 s; the
  same root total (15,064,064,000) in all 14 runs. No cost visible.
- **TypeScript side, no walk cost:** a recursive update drops paths inside another recursive path
  and checks parent ≥ Σ children before committing (H3); excludes are canonical (L6); the
  free-space floor is `max(1 GiB, 2 × database + 256 MiB)` instead of 8 GiB (M8); `query` reports
  blocked folders (M7).

## 2026-10-14 — PR #515: consistent index reads and deferred recursive updates

This round changes TypeScript query/update logic, not the native walk. Query and diff responses now use one
SQLite read transaction; queued paths retain recursive intent through an additive queue-only migration; leaf
attribution searches the descendant prefix interval; historical diffs treat a missing snapshot side as unknown
rather than borrowing a later tombstone. The v1 read schema fixture remains unchanged.

`timeout 600 /usr/bin/time -l bun scripts/test.ts src/du/lib/index/index.test.ts` on the same worktree:

| run | tests | wall | user CPU | system CPU | peak RSS |
|---|---|---|---|---|---|
| before | 27 passed | 9.02 s | 3.10 s | 0.49 s | 84,688,896 B |
| after | 31 passed | 7.98 s | 2.70 s | 0.32 s | 78,282,752 B |

Load averages were 30.99 / 18.24 / 13.74 before and 8.35 / 10.91 / 12.80 after. The test sets differ and load
fell, so these are verification costs, not evidence of a speedup. Both runs ended with `[test] suite complete`.
The native oracle and fresh-build comparisons pass, including a recursive queue drain that previously skipped
stored descendants. A historical missing row is now approximate with `after: null`; native scan totals do not change.

The benchmark launcher also ran three `index-c-noprivate` rounds on an isolated one-file fixture: every round
reported `alloc=4096 files=1`, exit 0 and 2 MB peak RSS. CPU and wall values rounded to 0.00 s; this checks launcher
and environment inheritance, not scan performance. Load was 10.41 / 11.77 / 13.24. The full native benchmark matrix
was not repeated because no C walk code changed.

## 2026-10-14 — PR #515 round 2: canonical root paths and bounded big-file collection

The native index walker joins children without adding a second separator to `/`. Each worker keeps a heap of at
most `bigFileLimit` entries, and the merge uses the same bound. A zero limit allocates no candidate records or paths;
`big_total` still counts all qualifying files. Allocation bytes descending and path ascending remain the selection order.

Both `timeout 600 src/du/native/bench.sh 515-r2-before` and `timeout 600 src/du/native/bench.sh 515-r2-after` completed
with exit 0. These are the standard warmup/run counts and the same worktree/dependency targets:

| case | before wall | after wall | before system CPU | after system CPU |
|---|---:|---:|---:|---:|
| T1 flat | 4.153 s | 3.676 s | 54.917 s | 39.022 s |
| T1 depth2 | 3.948 s | 4.616 s | 53.931 s | 48.943 s |
| T2 flat | 4.179 s | 4.574 s | 53.508 s | 51.645 s |
| T2 depth2 | 4.632 s | 4.361 s | 53.676 s | 48.107 s |
| T1 cache-cold | 4.247 s | 4.010 s | 57.748 s | 46.761 s |
| T1 cache-warm | 0.4861 s | 0.3832 s | 5.8423 s | 4.1337 s |

Load averages started at 5.03 / 7.94 / 9.57 and ended at 26.62 / 15.80 / 12.52 before; after started at
24.00 / 12.38 / 11.41 and ended at 39.11 / 24.81 / 16.70. Other test suites/builds were active. The flat/depth
modes do not use the changed index collector, and the working tree gained code and logs between measurements:
90,544 versus 90,561 files scanned. These numbers are a harness record, not evidence of a speedup or byte parity.

For byte parity, both binaries scanned one unchanged invented fixture: 4,096 files across eight directories,
4–16 KiB per file, one worker, no private-size query, directory floor 0 and big-file floor 0. Directory rows,
big-file rows and end totals were identical at limits 0, 7 and 50,000 (only `walk_ms` was excluded). All runs exited 0.
At load 12.66 / 17.49 / 15.49, `/usr/bin/time -l` reported these peak resident sizes:

| limit | before RSS | after RSS | returned big files |
|---|---:|---:|---:|
| 0 | 2,785,280 B | 1,851,392 B | 0 |
| 7 | 2,768,896 B | 1,867,776 B | 7 |
| 50,000 | 3,489,792 B | 3,506,176 B | 4,096 |

CPU times rounded to 0.00 s on this small fixture; single-run RSS values are descriptive, not a statistical claim.
The regression harness directly observes worker count and capacity at limits 0, 1, 7 and 80 over 128 qualifying
files, and a multi-worker test compares the global result with an independent allocated-byte/path sort. A redirected
fixture root tests `/` exclusions, mount guards, queued paths and stored file paths without walking the real root.

## 2026-10-15 — PR #515 round 1: a scan rooted at `/` skips foreign mounts

`add_foreign_mounts` treated a root of `/` (`tlen` 1) like any longer root. The check `mp[tlen] == '/'` then reads
the second character, so a mount such as `/Volumes/Backup` looked outside `/` and the walk could enter that volume.
A root of `/` now treats every other absolute mount as inside it. A longer root still needs the boundary slash, so
`/Users` does not include `/UsersExtra`.

This changes what a `/` scan counts. `skipped_mounts` gains every mount whose filesystem id differs from `/`. Totals
for a `/` scan are not required to match the old binary. A scan whose root is not `/` keeps the same containment, so
its totals stay the same.

The index harness compiles `clonesize.c` with `clang -O2 -pthread` and runs the `foreign` mode. That mode calls
`add_foreign_mounts("/")` against the live mount table: every different-fsid mount other than `/` is registered, up
to the 512 cap, and a scratch directory registers nothing outside itself. `bun scripts/test.ts src/du/lib/index/index.test.ts`
(with the two other touched suites) exited 0: 101 pass, 0 fail. The foreign check requires `foreign>=1`, `missing=0`
and `leaked=0`. `src/du/native/bench.sh` was not run. The change is the mount list for root `/`, and a bench must not
walk `/`.

## 2026-10-22 18:57 — Cloud-backed content is measured by stat only by default (dataless files, File Provider domains)

Opening a dataless file makes `fileproviderd` download it. Before this change the default scan pruned only
`~/Library/CloudStorage` and `~/Library/Mobile Documents` by name, so Desktop and Documents synced to iCloud (and a
scan rooted inside a provider folder) were walked with the normal open + `F_LOG2PHYS_EXT` path for every shared file.
`clonesize ~/Desktop --freeable` and the same for `~/Documents` each hit a 45 s timeout on this Mac.

What changed in `clonesize.c`:

- Every walk (scan, `--bigfiles`, `--index`) requests `ATTR_CMN_FLAGS` (bit 0x00040000, between MODTIME and FILEID),
  so each entry layout gains a u32 at offset 52 and every later field moves by 4. The Bun engine's shim
  (`cs_getattrbulk`) gains it at offset 36.
- A file is cloud-backed when it has `SF_DATALESS`, or when it sits under a File Provider domain root (the
  `com.apple.file-provider-domain-id` xattr). Only the places a root can sit pay for a `getxattr`: children of a home
  folder, of `.../Library/CloudStorage`, `.../Library/Mobile Documents`, and the scan root with its ancestors.
- Default: a cloud-backed file is counted from the listing (allocated size into `naive`, and in full into the unique
  totals) and never opened. A dataless folder is counted and never entered. Each walk thread sets
  `IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES` to off. `--include-cloud` lifts all of it.
- `--bigfiles` leaves dataless files out (`dataless_skipped`); `--index` flags a dataless folder `IDX_F_CLOUD` and
  does not enter it; a new `--cloudfiles` mode lists the downloaded cloud files for `tools du downloaded`.

Which totals move: only trees that hold cloud-backed content. There, clone sharing between cloud-backed files is no
longer deduped (they count at their full allocation, as `du` does), and `files_opened` drops to 0 for them. Every
total on a tree without cloud-backed content is unchanged. Checked old binary against new, back to back, at the same
moment (the repo is a live tree, so the T1 numbers of the two bench runs below differ between runs):

| Target | old vs new |
|---|---|
| T1 (repo) `--json` | identical `files_listed` 331921, `files_opened` 115978, `naive` 10743083008, `unique` 8786771088, `unique_allocated` 9595559936, `shared` 1147523072 |
| T2 (node_modules) `--json` | identical, `naive` 1680945152, `unique` 1238311583 |
| T2 `--index --threads 8` | 784 rows identical once node ids (scheduling order) are removed |
| T1 `--bigfiles --min-bytes 1000000` | 1176 files, same paths, `dataless_skipped` 0 |

`src/du/native/bench.sh` (system CPU is the metric; the load average was 20 to 88 throughout, so wall time is noise):

| Mode | before (sys s) | after (sys s) |
|---|---|---|
| T1 flat | 33.48 | 32.98 |
| T1 depth2 | 30.44 | 30.31 |
| T2 flat | 7.91 | 9.30 |
| T2 depth2 | 7.08 | 6.66 |
| T1 cache-cold | 28.31 | 27.66 |
| T1 cache-warm | 17.86 | 17.51 |

Load: before 35.00 at start, 88.66 at end; after 20.09 at start, 69.52 at end. Old against new in one hyperfine run
(load 60): `--index` T2 2.66 s against 2.39 s system, `--bigfiles` T1 6.95 s against 5.16 s. No regression shows
above the noise; the flags attribute is one more u32 per entry in the same kernel call.

Cloud folders with the new binary (counts by lstat only: `find -x <dir> \( -flags +dataless -prune -type f -print \)`):

| Folder | wall | opened | dataless files before / after | local KB before / after |
|---|---|---|---|---|
| ~/Desktop (iCloud) | 0.01 s | 0 | 889 / 889 | 3840 / 3840 |
| ~/Documents (iCloud) | 0.10 s | 0 | 8949 / 8949 | 159140 / 159140 |
| ~/Library/CloudStorage/Dropbox | 0.23 s | 0 | 52753 / 52753 | 0 / 0 |
| Tresorit Drive mount root | 0.00 s | 0 | 24 dataless folders, none entered / 24 | — |

## 2026-10-22 19:27 — `tools du evict` without a Swift compiler

No scan code changed: the C engine, the Bun engine and their totals are untouched, so no benchmark was rerun.
`evict` now picks its helper: the compiled `cloudctl` when it exists or `swiftc` can build it, otherwise
`native/cloudctl.js` through `osascript -l JavaScript`. Developer tools are detected with `xcode-select -p`,
because `/usr/bin/swiftc` exists on every Mac and opens the "install the tools" dialog when they are missing.

Parity, status of every downloaded ~/Desktop file plus two control paths: 278 rows from each helper, 0 differing.
The JS helper must pass the keys as an `NSMutableArray`; a JS array bridges to an empty key list, and single-key
reads leave out the upload error that the batched Swift read returns.

| Check | Swift helper | osascript helper (helper moved aside, fake `xcode-select` exiting 2) |
|---|---|---|
| `evict ~/Desktop --all --top 1000`, dry run | 45 eligible (180 KB), 231 refused | 45 eligible (180 KB), 231 refused (194 not uploaded, 37 not iCloud) |
| `evict --apply` on a probe file created in iCloud Drive | — | evicted: 176 blocks → 0, flags `compressed,dataless` |

## 2026-10-22 21:52 — PR #558 review: the Bun planner counts dataless folders once, and `evict` has a deadline

No hot-loop code changed: the C engine is untouched, and in the Bun engine only the planning walk (a few hundred
directory listings on the main thread) moved, so no benchmark was rerun. One total moves, in the Bun engine only:
`cloud_backed.dataless_dirs` goes down to the C engine's count. The planner counted a dataless folder when it listed
its parent, so a frontier leaf was counted again by the worker that recursed it, and once more on every later
planning round. It now counts only the dataless folders of interior directories, which no worker lists.

The planning walk also runs with dataless materialization off, and a dataless scan root is never listed. The scan
then finds nothing, as the C engine's guarded open of that root does. `cloudctl` runs stop after 60 s plus 2 s per
path, and the call fails with that reason (an `evict` names that some files may already be evicted).

## 2026-10-23 14:34 — Review follow-ups: partner and big-file queries reset the cloud policy

No hot-loop code changed and no total moves, so no benchmark was rerun. The cloud policy lives in globals
(`g_skip_cloud`, `g_walk_cloud_roots`). `clonesize_run_json` and `clonesize_cloudfiles_json` set it on every call,
but `clonesize_partners_json` and `clonesize_bigfiles_json` did not. A partner query after an `includeCloud` scan in
the same process inherited `g_skip_cloud = 0`: the dataless checks were skipped, `cloud_thread_guard` did nothing, and
cloud-backed files were opened. Both FFI entries now set the stat-only policy first. The CLI keeps its `--include-cloud`
for `--partners-of` and `--bigfiles`, because `main()` calls the inner functions directly.

Check (`cloud.test.ts`, "partners never inherit --include-cloud"): on the fake File Provider fixture, a partner query
after an opened scan reported `files_opened: 5` before the fix and 0 after it. The CLI keeps the flag: `--partners-of`
on the same kind of fixture opens 0 files without `--include-cloud` and 2 with it.

`tools du evict` now takes its top N from the iCloud Drive files only, and counts the other providers' files in one
line. `--apply` exits 1 when a selected file, or one named by `--path`, was not evicted. The C engine, the shim and the
binary are not compiled on a Mac without Xcode or the Command Line Tools: an error names `xcode-select --install`, and
clang never opens the install dialog.

## 2026-10-27 20:20 — `tools du size`: plain `du -sk`, cacheable with `--max-cache-age`

No scan code changed: the C engine and the Bun engine are untouched, so no benchmark was rerun. `tools du size
<paths...>` runs the system `du -sk` on each path and prints `{ "<path>": KiB }`; totals equal `du -sk` by
construction (checked on `src/du`: 1036 KiB both ways). `--max-cache-age <s>` serves a size another caller measured
within that age from `~/.genesis-tools/du/cache/sizes/`. The genesis-tools-mods Session files row uses it for the
worktree sizes, which one session walked every 5 minutes at 3 to 17 s each on a full, loaded disk. Measured with
load 33: a first answer 0.23 s for two small folders, a cached one 0.19 s (the Bun start).


## 2026-10-27 22:15 — Size wrapper failure and relative-path cache checks

The C and Bun scan engines are unchanged. This repair changes only the system-du wrapper and its cache rules, so the native scan benchmark is not repeated. No CPU or scan-speed improvement is claimed.

A generated two-file fixture totals 132 KiB with the actual system `du -sk`. The corrected wrapper returns the same 132 KiB for a relative argument. A second call with the absolute argument returns the same value from the shared cache. Both calls together invoke the real measurement process once. The fixture and cache use a session-owned temporary root.

Two regressions fail against the old production source. The corrected checks reject failed, empty and malformed output, accept a genuine zero, retry a failure, and share the relative and absolute cache entry. All 152 scoped du tests pass. All 63 plugin tests also pass. Separate synthetic transcript checks execute the real shell fallback for oversized-row reload, chunk boundaries, UTF-8 bytes and truncated output. They do not read real transcripts.

## 2026-10-28 02:38 — `tools du size`: callers that miss together share one walk

The scan engines and the `du -sk` wrapper are unchanged, so no benchmark was rerun and the totals cannot move. `folderKb` now passes `shareInFlight` to `cached()`: when a caller accepts a cached size (`--max-cache-age` above 0), identical calls that miss at the same time run one `du -sk` and the others wait for its answer (`singleFlight`, src/utils/storage/single-flight.ts, a file lock plus a 10 s shared answer). The genesis-tools-mods Session files row now walks a worktree about 10 s after an install, build, checkout, clean or recursive removal in it, accepting only a size measured since that command, so several sessions that watch one worktree ask together. `--max-cache-age 0` still runs its own walk.

## 2026-10-30 19:45 — `tools du size` answers from the engine's listing walk, `du -sk` only as the fallback

The scan engines are untouched; this adds one entry to the native core, `clonesize_dusize_json(root, threads)`, and
no scan total can move. It is the `--bigfiles` listing walk (`big_process_dir`, one parallel getattrlistbulk pass, no
file opened, no PRIVATESIZE) with a sum-only mode (`g_big_sum_only`): the allocated bytes of every regular file, a
hard-linked inode counted once (its names are kept per thread as `LinkRec`s and merged by fileid at the end), `kib`
rounded up as du does. `folderKb` (`src/du/lib/size-command.ts`) walks natively first and runs `du -sk` only when the
walk cannot answer: the path is a file, the dylib cannot compile (no Xcode tools), or the root could not be read
(`dirs` 0). Differences from du, by design: a foreign mount inside the root is pruned where du crosses it, and a
symlink's own blocks are not counted (du counts a few hundred bytes per link). The walk also prunes cloud-provider
roots and dataless directories, so it can return an incomplete total for a tree that contains them.

Why: the mods' Session files row asks `tools du size <worktree> --max-cache-age 1800` and the cache answers in 0.13 to
0.49 s, but every cold walk was the system `du`, single-threaded: 29 of 42 calls in a quiet 3 hours took 1.7 to 10 s on
the 5 GB web app worktrees, 220 process-seconds. The dedupe scan's `naive_bytes` is the same figure as du, but that
scan opens every candidate for its extents: 13.65 s cold (sys 140 s over 16 threads) against du's 5.5 s on
a 5 GB web app worktree (interleaved, load 5.8 to 13.6, 19:18).

Totals, native against `du -sk` on the same tree, same minute (`compare.ts` in the session scratch, Bun 1.4.2):

| tree | files | dirs | native KiB | du KiB | hard-linked inodes | native | du |
|---|---|---|---|---|---|---|---|
| fixture (hard links ×2, a 5 MB sparse file, a symlink) | 6 | 4 | 1,280 | 1,280 | 1 | 1.45 s (includes the dylib compile) | 2 ms |
| `src/du` | 48 | 4 | 1,104 | 1,104 | 0 | 0 ms | 2 ms |
| `node_modules` (warm) | 87,854 | 9,169 | 1,796,992 | 1,796,992 | 0 | 247 ms | 392 ms |
| a 5.4 GB web app worktree, run 1 | 369,151 | 43,725 | 5,671,548 | 5,671,548 | 0 | 1.36 s | 3.73 s |
| the same, run 2 | 369,151 | 43,725 | 5,671,548 | 5,671,548 | 0 | 1.26 s | 3.37 s |

Load average 6.4 to 11.8 during the worktree runs (19:43). The byte totals agreed on every tree. The parity test is
`cache.test.ts` "the native walk prints what du -sk prints" (darwin only): a fixture with two hard links of one file, a
sparse file and a symlink, `duSize(root).kib` against `du -sk`, and `folderKb` serving the same figure. `bench.sh` was
not rerun: the hot loop of the scan is unchanged, and `bench.sh` measures the scan.

## 2026-10-31 02:14 — `tools du size`: the native walk runs as a child under a deadline, and a short walk sends the ask to du

Four review fixes to the 2026-10-30 19:45 entry. The scan engine (`process_dir`) is untouched; the changes are in the
listing walk (`big_process_dir`) and `main()`.

- `clonesize --dusize <dir>` prints the `clonesize_dusize_json` reply, and `folderKb` (`src/du/lib/size-command.ts`)
  runs it as a child under du's 120 s deadline instead of calling the dylib in process. open() on a protected folder
  can wait for the user's answer to a privacy prompt, and only a process can be killed out of that wait. On expiry
  `du -sk` runs. The FFI `duSize` and its binding are gone.
- The reply carries `skipped_cloud`: the cloud-provider roots (`Library/CloudStorage`, `Library/Mobile Documents`)
  and dataless folders the walk did not enter, where du does. `folderKb` asks du when it is above 0, and also when
  `read_errors` or `denied_dirs` is above 0 (before, only `dirs` 0 did, so a partial total was cached).
- The listing's progress line is not printed in sum-only mode (a tree past 200,000 files printed it to the caller's
  stderr, where du prints nothing).

Which totals move: only `tools du size`, and only for two kinds of tree. A root that contains a cloud-provider folder
or a dataless folder answered the native walk's total without those folders and now answers du's: a fixture with a
300 KB file under `Library/CloudStorage/Provider-a`, a 100 KB file under `Library/Mobile Documents/x` and a 50 KB file
under `Library/Caches` answered 52 KiB and now 448 KiB, the same as `du -sk`. A root with a denied or unreadable folder
answered the partial walk and cached it; it now asks du, which fails the same way, so the answer is null and is not
stored. Every other tree is unchanged: `src/du` 928 KiB and `node_modules` 1,468,800 KiB, native equal to du.

Spawn cost against the in-process call and du, interleaved, 5 rounds per target, 02:01, load 42 (median ms):

| target | in-process FFI | `--dusize` child | `du -sk` |
|---|---|---|---|
| `src/du` (46 files) | 0 | 6 | 7 |
| `node_modules` (worktree) | 284 | 176 | 528 |
| the worktree (about 104,000 files) | 323 | 308 | 800 |

The child costs about 6 ms of spawn, and its KiB equalled the FFI's and du's on every target. hyperfine at 02:08 to
02:10: `--dusize` on the worktree 298 ms (system 2.27 s over 16 threads), `du -sk` 1.24 s (system 0.55 s).

`bench.sh` (system CPU, mean of 5): before (01:56, load 18.2 at the start, 155 after the matrix) T1 flat 26.3 s, T1
depth2 24.4 s, T2 flat 28.6 s, T2 depth2 30.1 s, T1 cache-warm 3.29 s; after (02:05, load 26.5 at the start, 105 after
the matrix) 39.5 s, 42.3 s, 35.2 s, 24.3 s, 3.17 s. At that load the two runs cannot be compared, so the old and the
new binary ran interleaved on the same tree, 6 rounds each, 02:10 to 02:11, load 122 to 175 (median system CPU):
scan T1 old 36.2 s (30.1 to 41.5), new 39.8 s (34.3 to 51.6), ranges overlapping with an unchanged hot loop; the
`--bigfiles --min-bytes 1048576` listing (the loop that changed) old 3.73 s, new 3.38 s. The T1 byte totals of
`bench.sh` moved between its two runs (`files_listed` 89,903 to 103,965, `naive_bytes` +166.8 MB) because the tree
did: the test wrapper installed `apps/eve/node_modules` (14,061 files, 163 MB) at 02:02. The old and the new binary
on the same tree at 02:08 printed identical scan totals.

## 2026-10-31 14:33 — `tools du size`: a mounted volume inside the root sends the ask to du

<!-- updated 2026-10-31 16:42: an absent skipped_mounts reads as unknown since 5025922ac7, not as 0 -->
The listing walk does not cross a foreign mount inside its root (`add_foreign_mounts`, then `is_excluded` in
`big_process_dir`), while `du -sk` crosses it. That hole was the one kind of skipped subtree no counter named, so a
root holding another volume passed every completeness check of `nativeDuSize` and `folderKb` cached the short total.
Sum-only mode now counts each mount it does not enter (`g_big_mounts_skipped`), the `--dusize` reply carries it as
`skipped_mounts`, and `nativeDuSize` answers null when it is above 0, so du measures such a root. A reply from an
older binary has no field: `parseDuSize` reads it as unknown (null), and `nativeDuSize` answers null for every value
but 0, so du measures every root such a binary is asked about.

Which totals move: only `tools du size`, only for a root with a mounted volume below it, which now answers du's figure
instead of the walk's. `--dusize /System/Volumes` reports `skipped_mounts` 7; a plain folder reports 0. Every other
tree is unchanged: the worktree printed 1,732,216 KiB from the old and the new binary.

Cost: one atomic add on the excluded branch only, which the hot loop reaches once per mount. The old and the new
binary ran interleaved on the worktree (104,185 files), 5 rounds each, 14:33, load 10.5: system CPU old 2.96, 4.62,
2.26, 2.32, 1.85 s; new 2.77, 4.01, 2.12, 2.01, 1.79 s. The ranges overlap, as expected for an unchanged loop.

## 2026-10-31 15:36 — the listing walk joins child paths without a doubled slash

`big_process_dir` built each child as `dirpath + "/" + name`. A root given with a trailing slash (`/System/Volumes/`)
or the root `/` then produced `/System/Volumes//Data`, which matches no entry of the foreign-mount list, so the walk
crossed into the mounted volume: `--dusize /System/Volumes/` walked the whole Data volume (stopped after 8 s with a
permission error inside it) where `--dusize /System/Volumes` reports `skipped_mounts` 7 in 2 ms. Both joins (the
folder queue and the `--bigfiles` file paths) now use `idx_child_path`, which adds a slash only when the parent does
not end in one, and both spellings report `skipped_mounts` 7 with no file.

Which totals move: only a root written with a trailing slash, or `/`, that holds a mounted volume; it now stops at the
mount. A root without a trailing slash builds the same paths as before: the worktree printed 1,799,828 KiB from the
old and the new binary, and the `--bigfiles --min-bytes 1048576` listing was byte-identical apart from `walk_ms`.

Cost, old and new binary interleaved on the worktree (104,567 files), 15:36, load 47 to 65 (system CPU): `--dusize`
old 2.33, 1.83, 1.59, 1.66, 2.01 s; new 1.74, 1.90, 1.76, 1.70, 1.77 s. `--bigfiles` old 2.69, 1.68, 1.95 s; new
3.09, 1.87, 1.71 s. The ranges overlap at that load; the join does the same work with one branch more.

## 2026-11-01 22:17 — every `--exclude` is honored: a grown, sorted array instead of 256 fixed slots

`g_excludes` was a fixed array of 256 (`MAX_EXCLUDES`). The library entry `clonesize_run_json` (the bun:ffi path of
`tools du clonesize`) copied the first 256 and ignored the rest without a word, and the CLI parser counted the dropped
ones but refused only in `--index` mode. Another session hit it: with 1,032 excludes the walk visited 7 M files instead
of 2.57 M and reported 72 GB instead of 14.3 GB.

Now the array grows on demand (`excludes_add`, doubling from 64 slots), is sorted once before the walk
(`excludes_seal`), and the per-folder check (`is_excluded` in the scan and listing walks, the index walk) is a
`bsearch` with `strcmp`: the same exact-string match as the old loop, in O(log n) instead of O(n) per folder.
`clonesize_run_json` frees the array before it returns. Before, the stale pointers into the FFI caller's freed
buffers stayed behind, and `clonesize_bigfiles_json` resets no excludes, so it could read them. When the array cannot
grow, the CLI exits 1 and the library returns NULL, each with a message. The `--index` refusal and the matching
256-path check in `buildIndex` (`src/du/lib/index/build.ts`) are gone. `--prune-name` dropped every name past its 64
slots the same way; the CLI now exits 2 on the 65th and `big_run_json` returns NULL.

Which totals move: only a scan given more than 256 excludes, which now prunes every listed folder. Fixture with
`keep/` (64 KiB), `victim/` (128 KiB), 299 excludes that match nothing and `victim/` as the 300th: the old binary
scanned 2 files, 196,608 bytes; the new one 1 file, 65,536 bytes. With 256 or fewer, nothing moves: on T1 (90,129
files, 22:11) the old and the new binary printed the same `files_scanned`, `naive_bytes` and `unique_bytes` with 0
and with 256 excludes, and the new binary with 1,032 excludes that match nothing printed the same again. At 22:16,
after the test wrapper had installed `apps/eve/node_modules` (14,061 files), old and new printed 104,189 files,
1,791,614,976 naive, 1,332,210,085 unique, 1,586,642,944 unique allocated, 204,972,032 shared, and the new binary
with 1,032 excludes the same. That install is also why the `bench.sh` T1 totals below differ between the two runs.

Did the match need to be smarter? Excludes that match nothing but share the longest prefix with real paths
(`<T1>/node_modules/.gt-bench-exclude-NNNN`) are the worst case for a linear scan. A third binary, `linear`, is the
new code with the old loop in place of the `bsearch`. The cost is userland, so user CPU is the metric; system CPU
moved 12 to 24 s between rounds that did identical work. Each run includes a zsh wrapper that reads the list into
argv. Interleaved, 6 rounds, T1 with 104,189 files and 11,183 folders, 22:15 to 22:16, load 164 to 232:

| Binary and excludes | User CPU per run | System CPU median |
|---|---|---|
| old, 0 | 0.08 s (all 6) | 20.9 s |
| new, 0 | 0.08 s (all 6) | 17.4 s |
| old (linear), 256 | 0.10 to 0.11 s | 17.5 s |
| new, 256 | 0.08 to 0.09 s | 19.6 s |
| linear, 1,032 | 0.17 to 0.18 s | 15.8 s |
| new, 1,032 | 0.09 to 0.11 s | 18.4 s |

hyperfine on the same arms at 22:09 to 22:11 (T1 at 90,129 files and 9,735 folders, load 128 to 181, 5 runs) gave
the same order: user 0.072, 0.073, 0.095, 0.075, 0.159 and 0.085 s. The linear scan of 1,032 excludes costs about
0.08 s of CPU per 11,000 folders, about 7 µs per folder, so a tree with 300,000 folders spends about 2 s on it. That
is small next to the system CPU of such a scan, but it grows with every exclude and every folder, and the binary
search removes it for one `qsort` per scan. With no excludes the hot loop is unchanged: `(g_nexcludes || g_nforeign)`
still skips the call.

`bench.sh` (system CPU, mean of 5; T1 grew between the runs, see above):

| Benchmark | before (22:06, load 107 to 200) | after (22:13, load 97 to 187) |
|---|---|---|
| T1 flat | 15.98 s | 19.31 s |
| T1 depth2 | 16.50 s | 18.05 s |
| T2 flat | 16.75 s | 9.03 s |
| T2 depth2 | 16.30 s | 15.20 s |
| T1 cache-warm | 2.79 s | 2.34 s |

At that load the two runs move both ways by up to 46% on unchanged loops, so the interleaved rounds above are the
comparison that counts. The tests are `clone-controls.test.ts` "clonesize excludes: every one is honored, past the
256th" (bun:ffi and the CLI binary) and `index.test.ts` "L7" (the `--index` walk through `buildIndex`). A planted 256
cap in `excludes_add` failed all three.

## 2026-11-12 06:20 — transparent compression accounting and native listing metadata

The native and Bun engines now map a compressed file's `..namedfork/rsrc` payload instead of mapping its logical
data fork. Compressed clones therefore contribute their physical payload once. A compressed file with no mapped
resource fork retains its reported allocation as a conservative upper bound. `compressed` reports per-file count,
logical bytes and allocated bytes before clone deduplication. Compressed files are no longer classified as sparse.
The index walk collects the same compression totals without extra syscalls, persists them through an additive
migration and propagates region-update deltas. The listing walk now returns its existing flags plus an inline
`ATTR_CMNEXT_CLONEID`, retaining bigint nanosecond mtime at the TypeScript boundary.

The fixed matrix ran before edits (`cold-compress-before`) and after the native changes (`cold-compress-final`),
on the Mac checkout at HEAD `029ddd1431eab453e4c2b75bbf5cbde491d3b158` with uncommitted changes. Five timed runs
per matrix arm, warmup one, three cache-arm runs. System CPU is primary. The load average changed from 19.23 to
53.21 during the before run and 10.75 to 142.35 during the final run, peaking at 167.29 after its matrix.

| Arm | Before wall mean | Before system CPU | Final wall mean | Final system CPU |
|---|---|---|---|---|
| T1 flat | 3.379 s | 23.244 s | 3.302 s | 23.369 s |
| T1 depth2 | 3.261 s | 20.617 s | 5.366 s | 16.733 s |
| T2 flat | 0.674 s | 4.439 s | 0.925 s | 4.558 s |
| T2 depth2 | 0.644 s | 4.329 s | 0.693 s | 4.967 s |
| T1 cache-cold | 3.131 s | 17.277 s | 3.407 s | 26.942 s |
| T1 cache-warm | 2.274 s | 13.668 s | 2.671 s | 20.473 s |

These sequential numbers cannot resolve a regression against that load swing. T1 also changed under concurrent
work: files scanned 331254 to 331525, naive bytes 12366901248 to 12390436864, and large sparse files disappeared
between those snapshots. A later old/new pair both saw the same 39725252608 sparse bytes, confirming that this
was live-tree drift rather than compressed files being reclassified. Ordinary uncompressed-file semantics remain
unchanged. The added compression object is intentional, and compressed resource-fork totals deliberately change.

A separate three-round interleaved control on `node_modules`, rotating which arm ran first, measured system CPU:
old scan 2.86/2.37/3.26 s, new scan 2.87/5.14/3.82 s; old listing 0.80/0.47/0.76 s, new listing 0.71/0.49/0.75 s.
The ranges overlap and do not establish a speed change. Every old/new scan had exactly 82284 accounted files,
82352 listed files, 1644765184 naive bytes, 1210277704 mapped unique bytes, 1418579968 allocated unique bytes,
and 226185216 shared bytes. Listing candidates were identical: 174 files, 798580736 allocated bytes.

Fixture truth, recorded before and after the fix: two clones of a compressed 12600000-byte text file have
212992 naive bytes. The old binary reported zero unique bytes; the new one reports 104638 mapped and 106496
allocated unique bytes, zero sparse files, and `compressed: {files:2, logical_bytes:25200000, allocated_bytes:212992}`.
C subprocess, C FFI and independent Bun paths are covered. An index regression reopens its SQLite database to
assert persisted compression totals, then rewrites the file plain and checks that an update rolls the count to zero.

Clone ownership control: one plain source and its plain clone occupied 12603392 unique allocated bytes. Compressing
only the source increased this to 12709888. Refreshing the partner as a clone of the compressed source reduced the
pair to 106496. This is why the read-only suggestion counts no shared or unknown allocation as reclaimable.
The suggestion samples the first and middle 1 MiB with the shared selected writer's algorithm and uses the same
age, extension, open-file, hard-link, flag and size filters as transparent plan. It emits only estimates and commands.
The optional `du-cold-compress` registration is disabled, daily, low priority; no live task was registered or run.

Raw outputs are retained in the supplied session scratch under `compress/du/`: `bench-before.log`,
`bench-final.log`, `compare.json`, `pair-before.json`, `pair-after.json`, `ownership-*.json`, and `tests-final.log`.

## 2026-11-12 06:27 — resource-fork reserved tails and final checks

The compressed-clone regression also found forks whose logical length was 104638 but whose allocated size was
135168. Both clones' `stat` and bulk attributes agreed; a scan capped at EOF counted only 106496 unique allocated
bytes. Mapping through `max(resource_size, resource_blocks * 512)` captures those reserved extents. C and Bun now
agree with reported allocation in that case too. The retained original pair now has mapped and allocated unique
bytes both 106496, since the compressed mapping deliberately includes its reserved tail. Inline compressed files
with zero blocks are counted as compressed, with zero allocation, and never called sparse.

The fixed matrix was rerun after this correction (`cold-compress-resource-reserve`, five main runs and three cache
runs). Load average was 35.74 at start, 107.51 after the main matrix and 109.43 at end. System CPU / wall mean:
T1 flat 24.519 / 4.068 s; T1 depth2 31.062 / 3.920 s; T2 flat 7.190 / 0.724 s; T2 depth2 5.239 / 0.812 s;
T1 cache-cold 33.714 / 4.018 s; T1 cache-warm 25.859 / 3.090 s. The reserve change runs only for compressed files;
this live checkout had none in the earlier control. These loaded sequential measurements do not establish a
regression or improvement; the interleaved unchanged-tree totals above remain the semantic control.

The suggestion's content estimate was compared to full LZFSE compression on 35 copied real files, five per kind.
Absolute aggregate saving errors were Claude plain 11.69%, Claude with images 18.11%, tool results 2.21%, Codex
11.66%, Grok 7.00%, logs 2.49%, JSON 5.65%. All category aggregates are within 20%; individual-file errors can be
larger. This tests content sampling, while live-root eligibility and external clone ownership remain separate filters.

Final Mac tests at HEAD `721e2af6ba1e936f1d9f7262d0f38039cc84d475` plus uncommitted changes:
`bun scripts/test.ts src/du/lib/clone-controls.test.ts src/du/lib/bigfiles.test.ts src/du/lib/index/index.test.ts
src/du/lib/format.test.ts src/macos/lib/clones/daemon-tasks.test.ts` completed 119 tests, 587 assertions, exit 0
(`[test] suite complete (exit 0)`). `bunx tsgo --noEmit --pretty false` exited 0 after concurrent HEAD advanced to
`f8f8a369b5d1052095ae5d61ebf067c83b8e1c9e`, with uncommitted changes. Biome checked 17 touched TypeScript
files, no changes needed. `git diff --check` on owned paths was clean. A broader cloud suite cannot write its
existing File Provider xattr fixture on this OS, returning EPERM before the scanner runs; no cloud test was weakened.

## 2026-11-13 23:41 — `--bigfiles` discovery bounds (`--ext`, `--keep-prefix`, `--compressed-only`)

`tools compress transparent` listed every regular file of each root with `--min-bytes 0` and filtered by size,
extension and age in TypeScript, so its memory followed the whole tree. The listing walk now takes three filters,
applied where a record would be kept: `--ext EXT` (repeatable, any case, the text after the last dot), `--keep-prefix
P` (a name starting with P is kept whatever its size, extension or flags: the `.cold-*` transaction remnants), and
`--compressed-only` (only UF_COMPRESSED files, for `tools du` compressed listings). The walk itself is unchanged: every
directory is still read, `files_listed` still counts every regular file, and a run without the new flags keeps its
output. The scan modes (`bench.sh` matrix) do not run this code, so the matrix was not rerun.

Measured on this worktree (`.` = the repo with `node_modules`, 106172 regular files), `/usr/bin/time -l`, two
interleaved runs per arm, load average 138.74 (very loaded). Unbounded `--min-bytes 0`: 106172 records, 20736494 JSON
bytes, max RSS 48.3 MB and 48.6 MB, system CPU 2.51 s and 2.44 s. Bounded as the transparent plan now asks
(`--min-bytes 65536 --ext jsonl --ext json --ext txt --ext log --ext md --keep-prefix .cold-`): 121 records, 22812
JSON bytes, max RSS 4.1 MB and 4.0 MB, system CPU 2.51 s and 2.07 s. The kernel walk dominates the system time in
both arms; the saving is the records the caller no longer receives, parses and keeps.

## 2026-11-13 23:43 — partner query maps compressed holders through their resource fork

`--partners-of` scanned the target with the scan walk (phase 1), which maps a UF_COMPRESSED file through
`..namedfork/rsrc`, and then mapped every candidate holder in phase 2 through its data fork. A data fork of a decmpfs
file never meets the target's fork extents, so two compressed clones were counted as shared by the scan while the
partner query named no holder. Both phases now choose the mapped payload in one function (`open_mapped_payload`): the
resource fork, with its reserved tail, for a compressed file, the data fork otherwise, and nothing for an inline
compressed file. The scan branch only moved into that function, so scan totals must not move.

Semantic control on this worktree (`--json .`, 106172 files, old and new binaries interleaved, two runs each, load
average 68.77 at start, 67.50 at end): files_scanned 106098, files_opened 93531, naive_bytes 1801003008, unique_bytes
1360890153, unique_allocated_bytes 1619451904, apparent_bytes 1502120086, shared_bytes 181551104 and every group's
naive_bytes are identical in both arms. System CPU old 22.42 s and 23.14 s, new 23.33 s and 22.25 s: noise at this
load. The partner change runs only for compressed files in phase 2, which this tree does not hold.
Regression: `src/du/lib/clone-controls.test.ts` now asks the partner query for a third compressed clone and expects
both other clones; on the old engine it returned no partner file.

## 2026-11-18 — display compression savings in volume and index queries

The human output derives per-file compression savings from the existing logical and allocated totals.
The change runs after a scan or database query. It adds no filesystem calls, index columns or walker counters.
The native benchmark was not rerun. The volume formatting fixture uses 4,000,000 logical and 1,000,000 allocated
bytes across two files and expects 3.0 MB saved before clone deduplication.

The suggestion command also uses the writer's duration parser. Explicit zero and compound durations reach
all three consumers, including the Disk Manager hint. Invalid durations fail before candidate discovery.

## 2026-12-29 17:06 — fewer threads by default, and `--performance auto`

The default was one thread per core. APFS answers `ATTR_CMNEXT_PRIVATESIZE` and `F_LOG2PHYS_EXT` under one lock, so the
extra threads waited in the kernel: more CPU for a slower scan. Thread curve of the old binary on this checkout (about
half a million entries, extent cache warm), medians of 3 interleaved rounds, load average 201 falling to 47:

| Threads | `clonesize --freeable` wall / CPU | `--index` wall / CPU | `--index --no-private` wall / CPU | `--dusize` wall / CPU |
|---|---|---|---|---|
| 1 | 4.55 / 4.36 s | 4.10 / 3.94 s | 2.52 / 2.49 s | 2.67 / 2.54 s |
| 2 | 3.38 / 5.68 s | 3.07 / 5.50 s | 1.53 / 3.02 s | 1.60 / 2.99 s |
| 4 | 3.25 / 8.77 s | 2.54 / 8.54 s | 1.06 / 3.85 s | 1.10 / 3.87 s |
| 8 | 3.87 / 19.77 s | 2.99 / 19.74 s | 0.95 / 4.98 s | 0.85 / 5.32 s |
| 16 | 4.77 / 35.28 s | 3.93 / 36.62 s | 0.92 / 8.18 s | 0.92 / 7.52 s |

Now a scan uses 1, 2 or 4 threads and a listing walk 2, 4 or 8, by level; `auto` follows the load (README, "How it
works"). `index build` defaults to 2 threads (4 with `--no-private`, before: 8), `index update` to 2 (4 for an index built with `--no-private`; before: 4).
Old and new binary, medians of 5 interleaved rounds, load average 46 to 49, so `auto` ran at `low` most of the time:

| Command | Old wall / CPU | New `auto` wall / CPU |
|---|---|---|
| `clonesize --freeable` | 4.82 / 40.24 s | 4.63 / 4.38 s |
| `--dusize` | 0.80 / 6.90 s | 1.91 / 2.63 s |

`--performance fast` on the same tree: 3.04 / 8.10 s. A listing walk on a busy Mac is slower in wall time by design.

Semantic control: totals must not move. `clonesize --json` (files, naive, unique, allocated, private, extents, shared)
and `--dusize` gave the `balanced` totals in 300 of 300 runs each with `CLONESIZE_TEST_PACE_MS=1`, which changes the
level every millisecond so that workers park and wake all the time. `performance.test.ts` keeps 40 such runs.

## 2026-12-29 22:58 — `index build --incremental`: a state per folder, and `tools du growth`

A walk that starts from the last one's state: an unchanged folder costs one `lstat()` instead of an `open()` and a
listing of every file in it. Home folder with 1,663,000 folders and 12,065,000 files, `/private/tmp` with 517,000
folders and 4,271,000 files, `--index --no-private`, single runs, load average 10 to 20:

| Walk | Threads | Home wall / CPU | `/private/tmp` wall / CPU |
|---|---|---|---|
| Everything listed | 4 | 75.9 / 129 s | 20.9 / 36.1 s |
| From the state (97% of the folders reused) | 1 | 128 to 131 / 34 s | |
| | 2 | 64 / 33 to 36 s | |
| | 4 | 33 to 35 / 34 to 37 s | 8.9 / 9.9 s |
| | 8 | 24.9 / 52 s | |

One walker waits for the disk, not for a lock: the wall time halves with every doubling up to 4 and the CPU time stays.
So `growth` uses 8 walkers when a person waits and 2 in the background.

What did not help, so nobody tries it again:

- **Listing the parent for its children's change times** (no `lstat()` per folder): 50.7 s against 35 s. A listing pays
  for every file in the folder too, and macOS answers it no faster than the single calls.
- **FSEvents replay** (`FSEventStreamCreate` from the last event id): 11 s for the last 10 minutes, 29 s for a longer gap
  and 82 s for a day's worth, all of it one busy core in `fseventsd`. On a Mac where agents change folders all day it
  costs more than the walk.
- **Private sizes with 8 walkers**: 78 s wall and 187 s CPU for all four roots, because `PRIVATESIZE` waits for one lock.
  A folder that is only listed again for a growing file now keeps its private sum and adds the growth in place, which
  nobody shares: 40 to 58 s wall and 78 to 160 s CPU (load average 20 to 25). The first full walk with private sizes and 2 walkers took 337 s.

A walk without a state costs what it did: `--index --threads 2` on this checkout, old and new binary alternating, 5 rounds,
load average 16: median CPU 4.74 s before and 4.35 s after, `--no-private` 2.37 s and 2.31 s. The listing asks for one more
time stamp per entry.

Semantic control: `growth.test.ts` makes every kind of change (add, delete, move, new nested folders, a log that grows in
place, a disk image that grows) and compares the incremental index with a fresh full one, all sums of all folders. It fails
when the rule for fresh files, the rule for big files or the change-time check is taken out. Totals of a walk without
`--state-in` do not move.

## 2026-12-30 03:36 — `--bigfiles --dir-state`: the daily clones scan reads the folder states of `growth`

`--bigfiles` takes the state files of an `--index` walk. A folder whose change time still equals the recorded one and
whose largest file was below `--min-bytes` costs one `lstat()`; every other folder is listed. Old and new binary on the
roots of the saved clones plans, floor 100 KB, `taskpolicy -b`, load average 32 to 44, states two hours old, CPU seconds:

| Roots | Folders | Reused | Without states | With states |
|---|---|---|---|---|
| Android SDK and Gradle caches (2 rounds) | 16,624 | 95% | 2.05, 1.70 | 0.32, 0.26 |
| A: a repository of small apps, 3 checkouts (2 rounds) | 63,875 | 93% | 10.2, 8.3 | 1.8, 1.5 |
| B: an Angular app, 3 checkouts (2 rounds) | 69,775 | 95% | 10.8, 9.0 | 1.5, 1.1 |
| This repository, 9 checkouts (1 round) | 137,842 | 76% | 20.9 | 6.8 |
| C: a PHP backend, 23 checkouts (1 round) | 80,513 | 38% | 11.2 | 8.0 |
| D: a React Native monorepo, 11 checkouts (1 round) | 335,568 | 96% | 48.9 | 13.4 |

C had worktrees younger than the state, and a folder with a file written in the last day is always listed.

**The scan never used the native walk before this.** `collapse.ts` allowed it from a floor of 1 MB and every saved plan
uses 100 KB, so 13 of 13 plans took the in-process walk each night: 76 to 90% of the run was the walk, 0.3 to 2.4% hashing.
Two more reasons kept it away from the biggest tree: a folder with r and without x opens and then refuses its listing,
which counted as a read error and made the caller fall back. It is a denial now, in `--index` too. One plan end to end
(`collapseDuplicates` in a fresh process, hashes from the cache, CPU seconds):

| Plan | In-process walk | Native walk | Native walk with states |
|---|---|---|---|
| A | 18.6 | 12.1 | 2.8 |
| B | 9.4 | 4.6 | 1.1 |

The whole daily job (13 plans, 9.3 million files with the trees that `cross-projects` covers twice), dry run in the background class: 98 s of CPU and 4 min 17 s. The five
nights before took 340 to 494 s of CPU and 11 to 23 minutes. What is left waits for the disk: the first plan over D
took 94 s for its `lstat` calls, the second one over the same folders 20 s with the metadata in memory.

Semantic control: candidate lists (path, size, mtime, inode) with and without states are equal on all six trees, apart from
one file that was written between the two runs and one worktree that was checked out between them. The duplicate sets of
the three walks are equal, by clone family: the representative of a family is the first path of the walk, and the native
walk sorts. `dir-states.test.ts` covers every kind of change, and names the one that is missed on purpose.

## 2027-01-02 07:38 — folder states: big-file floor, region walks, failed listings

Four corrections of the `--index` walk. A folder with a file at or above the walk's `--big-file-floor` is listed
again. A region walk takes and writes no state file. A folder whose listing failed gives its private size to no later
walk. The pacer no longer subtracts from a first CPU reading that never came.

Scratch tree: 3060 folders, 36000 files. `--index --min-dir-bytes 0`, the old and the new binary interleaved, 9 runs
each. Load average 32 to 54, so read the spread, not the median alone. System CPU seconds, min / median / max:

| walk | before | after |
| --- | --- | --- |
| full | 0.22 / 0.26 / 0.37 | 0.19 / 0.30 / 0.35 |
| with its state | 0.00 / 0.00 / 0.00 | 0.00 / 0.00 / 0.01 |

The two ranges overlap: no difference is measured. Files, folders, allocated, logical and private bytes and the count of
reused folders (3061) are identical for both binaries.

## 2027-01-02 13:27 — folder states: shared bytes are read again

A folder that is listed again kept its private sum and added what its files grew. That was wrong for a folder with
shared bytes: a clone rewritten in place turns private without changing its size. Such a folder now reads its private
sizes again. A state whose child record has no parent is now refused as damaged.

Scratch trees: 3060 folders, 36000 files of 8 KB, all written the same day, so 2999 folders are listed again. Old and
new binary interleaved, 9 runs each with its state, one walker, load average 23 to 26. System CPU seconds, min /
median / max:

| tree | before | after |
| --- | --- | --- |
| every byte private | 0.12 / 0.13 / 0.15 | 0.12 / 0.13 / 0.14 |
| every byte shared (the worst case) | 0.11 / 0.13 / 0.19 | 0.14 / 0.15 / 0.26 |

A private tree pays nothing. The shared tree pays about 15% at the median, inside the spread. Files, folders,
allocated, logical and private bytes are identical for both binaries in both trees.
