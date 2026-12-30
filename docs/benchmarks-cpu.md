# CPU-hog benchmarks

State as of 2026-09-16 20:30. Every number below is a median over interleaved runs on this Mac,
recorded with the in-process harness in `src/benchmark/lib` (`sampleProcess`, `sampleSelf`,
`withSpawnCounter`, `withFsCounter`, `monitorLoopStalls`, `recordBaseline`, `compareToBaseline`
with an absolute `floor` per metric). Baselines are git-tracked JSON under
`scripts/benchmarks/baselines/<name>.json`; every script takes `--baseline` to record and
`--compare` to gate. CPU time and counts are the metrics; wall time on this machine swings with
the load average and is reported, never gated. The rule that came out of this work is the
"Never spin" section of `.claude/rules/code.md`; the detection side is `bun scripts/ci/lint-rules.ts`
(timers under 100 ms including identifier-bound constants, `sleepSync` in a loop, a Swift `.wait()`
without a timeout) and `tools doctor cpu` (two `ps -o cputime` samples, what burned a core in
between; opt-in, not in the default doctor suite).

PR #404 ships the measurement library, lint-rules, `tools doctor cpu`, wakeful ticks, `fs/watch`
waits, macos-resources batching, daemon/agent-sessions waits, and lazy CLI registration. Rows
marked **sibling** were measured on the campaign branch and land in other PRs (youtube WorkerPool
in #399, statusline in #400, notifications/app reap and Swift waits in #401). Do not read those
rows as "this PR fixed that."

## The incident that started it

A GenesisTools.app `--rpc` face whose `RunLoop.run(mode:before:)` had no input sources returned
at once, spun at 60% of a core for 1 h 03 m, and held the Launch Services registration, so every
notification click went to it and was swallowed. The reap that catches that shape is in the
notifications/app PR, not here.

## Results per area

| Area | Script | Before | After |
|---|---|---|---|
| Youtube pipeline workers (**sibling #399**) | `scripts/benchmarks/youtube/pipeline-idle.ts` | 48 workers polling SQLite every 250 ms: 182 idle claims/s, 0.50% CPU idle | one on-demand `WorkerPool`: 0 idle claims, 1 statement/s, 0.18% CPU; burst first start 18 ms to 0.3 ms, drain 24.7 ms to 6.2 ms |
| macos-resources TUI | `scripts/benchmarks/macos-resources/spawn-storm.ts` | one `ps` and `lsof` fork per process per tick: 10470 spawns/min, 4.50% CPU | one batched `ps` + `lsof` per refresh, windowed table: 120 spawns/min, 2.50% CPU, RSS 145 to 192 MB (accepted) |
| `tools watch --follow` | `scripts/benchmarks/fs/tools-watch.ts` | 50 ms stat loop, chokidar polling, watchers rebuilt per rescan: 1.6% idle CPU | native events, watchers added once, size sweep per `--seconds`: 0.8% idle CPU, new-file latency -37% |
| sub-100 ms polls and sync waits | `scripts/benchmarks/polls/*.ts` | agents request wait 44 reads/s at 10.5% CPU; codex control loop 48 exists checks/s; `waitFor` stall 1055 ms; teams launch stall 4144 ms; agents-bridge register 17 spawns | 1.3 reads/s at 0.9% CPU; 0 exists checks/s (wake on the file); stall 39 ms; stall 3 ms; 1 spawn |
| Claude Code statusline (**sibling #400**) | `scripts/benchmarks/statusline/current-statusline.ts` | shell script, ~75 processes per render: 826/743/883/823 ms median across four repos, ~660 ms user CPU | `tools ai statusline` in-process: 109/87/86/84 ms, ~103 ms user CPU, 2 or 3 child processes. Output is **byte-identical to the installed chain** (`statusline-graft.sh`, which is `~/.claude/statusline.sh` plus graft's line), ANSI colour included, against a real payload: `showDirty` defaults to false because the shell script computes the `*N` count and then wipes it, and `modelStyle` defaults to `"id"` because it prints `claude-opus-5`. Both are config switches, so the richer forms are one edit away |
| dev-dashboard serve mode (**sibling, not #404**) | `scripts/benchmarks/dashboards/idle-cost.ts` | preview (rolldown watch build parked for life): RSS 1038 MB, 79 threads, 0.22% idle CPU, ready in 2.3 s | static (one build in a child, then serve): RSS 287 MB, 53 threads, 0.20% idle CPU, ready in 2.8 s |
| Swift waits and depth caps (**sibling #401**) | `scripts/benchmarks/swift/{ax-tool-depth,notify-rpc}.ts` | unbounded `findByIdentifier`, `raiseElementWindow`, `DispatchGroup.wait`, notify RPCs with no deadline | cap 50, 10 s and 30 s waits, 8 s RPC deadline exiting 75: lookups -9 to -18% at depth 10 to 40, rpc hello/status/list -17 to -22% |
| ai-usage-poll daemon | `scripts/benchmarks/ai-usage/poll-duty.ts` over `~/.genesis-tools/logs/<day>.log` | 2026-09-15, clean pre-fix day: 890 polls over 14.87 h awake, 59.8 polls/h, median 929 ms, p90 9448 ms, duty cycle 5.1% | 60 s floor per account and a 60 s tick. **Re-measured 2026-09-17; the section below has the three arms.** The rate never moved: 59.8, 60.3 and 56.7 polls per awake hour across the three arms, because the tick was already 60 s. What moved is the median, 929 ms to 4093 ms, because the tick now also refreshes the resident `usage sessions` answer, on purpose |
| `tools ai usage sessions` (Genesis.app, every 35 s) | `/usr/bin/time -p`, `bun --cpu-prof` | 1.6 s wall, 1.2 s user + 1.3 s sys per call; 0.6 s of it 364 codex `thread_items` scans (one per rollout) | codex projection index built once per home and cached by database stamp: 1.3 s wall, 0.95 s user + 1.2 s sys; the codex part is under 1 ms |
| `cr … --resume <text>` (content search) | `PROFILE=agent-sessions` probe | 12.0 s wall, 12.5 s CPU: every candidate transcript parsed and commit-regexed to place matches the picker never shows | `candidatesOnly` search: ripgrep gate plus metadata rows, 2.0 s wall, 0.86 s CPU |
| `tools ai` import tree (DECISION 2, lazy imports) | `tools ts imports lazy src/ai/index.ts`, `bun src/ai/index.ts --help` x10 | 298 ms sum of self, 465 modules; user CPU 0.36 s under load 26 to 37 (0.29 s quiet) | the ai barrel (122 ms) and run-who (57.5 ms) imported at their use sites with the measured saving in a comment: user CPU 0.22 s under the same load |
| `tools claude` import tree (D9 from the bash-calls-guard session) | `tools ts imports lazy src/claude/index.ts`, `bun src/claude/index.ts --help` x10 | 406 ms sum of self; user CPU 0.40 s, wall 0.30 s at load 10 to 14 | vite (53.9 ms) lazy inside the preview server, cli-highlight (49.8 ms) behind a `createRequire` in the sync `highlightCode`, clipboardy (32.8 ms) and `@inquirer/prompts` (12.1 ms) at their use sites: 278 ms sum of self, user CPU 0.27 s, wall 0.18 s at the same load. Every other tool that imports those four utils gets the same cut. Not done: `history.ts` → DashboardApp barrel (61.7 ms) because `defineDashboardApp` runs at registration and needs argv-gated registration to move |
| `tools ai usage sessions --hours 24 --min 10`, the window (DECISION 4) | `bun --cpu-prof`, `PROFILE=claude-history`, JSON row diff | every call refreshed metadata for all 12,322 Claude sessions and decoded every row, then kept 53 in JavaScript: catalog 282 ms, discover-full 220 ms, sampled CPU 2521 ms, direct call 0.93 s user | `mtimeFrom` + `newest` reach the refresh and the SQL (`idx_session_metadata_provider_mtime`): catalog 91 ms, discover-full 72 ms, metadata parse 42 ms to 6 ms, sampled CPU 1374 ms, direct call 0.74 s user; the 53 rows are byte-identical |
| `cr … --resume 7404` snippet | probe with the real Claude adapter | hydrated search 16.7 s for 11 hits; snippet = the first 1200 chars of the matched record (often a table, not the hit) | ripgrep gate + one ripgrep pass for the snippet: 0.96 to 1.17 s for 20 hits, snippet centred on the hit, a prose hit preferred over one inside a uuid; the ripgrep gate also counts hits inside ids, which the record-text match did not (11 to 20 candidates) |

## Follow-ups landed 2026-09-16 22:30

| Area | Script | Before | After |
|---|---|---|---|
| argv-gated registration for `tools ai` and `tools claude` | `scripts/benchmarks/startup/cli-startup.ts`, 7 runs, median CPU, load 9 to 22 | every subcommand registered all 28 (claude) or 7 (ai) trees before commander read argv: `claude who --help` 0.300 s, `claude history --help` 0.300 s, `ai sessions --help` 0.230 s, `ai usage --help` 0.230 s | one tree per recognised subcommand: 0.200, 0.190, 0.070, 0.190 s. `--help`, no arguments and an unknown subcommand still load everything by design (`claude --help` 0.310 to 0.330 s, `ai --help` 0.220 s unchanged), and their output is byte-identical. Also lazy, each with its measured comment: the ai-proxy ref scanner's config loader and `AiConfigStore` (66 ms and 52 ms, paid on every `tools ai` run just to REGISTER the scanner), `AIConfig` (51.6), the config TUI (59.8), darwinkit NLP (25.5) and classification (26.8), `ensurePackage` (25.6), `ModelManager` (24.6) |
| `tools ai usage sessions --json`, the resident answer | `scripts/benchmarks/startup/cli-startup.ts`, JSON row diff | every ask walked 3,796 directories and stat'd 12k files: 2.300 s CPU, 1104 ms wall | the `ai-usage-poll` tick writes `~/.genesis-tools/ai/usage-sessions.json` and `--json` reads it when it is under 90 s old and answers the same query: 0.220 s CPU, 204 ms wall, 54 rows byte-identical against `--fresh`. The entry carries the query, so `--hours 1` can never be served rows computed for `--hours 24`; the tick refreshes only while something has asked within the hour |
| the second discovery walk | four interleaved pairs of 5 runs on `usage sessions --fresh`, load 10 to 14 | `synchronizeHistory` re-walked every root for its write pass, milliseconds after the caller's walk: 1.600 s CPU, 800 ms wall | the caller passes the generation it discovered under; when `begin` claims exactly one more, no other writer intervened and the walk is reused: 1.410 s CPU, 700 ms wall. The profiler shows two `sync.discover-full` spans of 31 ms and 84 ms become `sync.discover-full-skipped` marks. A concurrent writer still forces the full walk (`sync-optimistic.test.ts`) |
| the listing metadata projection | direct reads against the real index, 12,344 rows, 5 reads, median | `SELECT m.*` carried `all_user_text`, up to 20 KB a session and 27 MB in total, into a list that shows a title and a path: 78 to 82 ms | `listMetadata({ withUserText: false })`, column list read from `PRAGMA table_info` so a new column is carried automatically: 65 to 66 ms. Only `search` matches on that column, and the default is unchanged |
| the getattrlistbulk walker | `scripts/benchmarks/startup/import-cost.ts` | every importer of `fs/disk-usage.ts` paid for `bun:ffi` and the binding, including the Claude discovery reader, which imports `bytesEqualStreaming` and never walks: 36.5 ms | bound through `createRequire` at the first walk, because `walkFiles` is a sync generator: 20.0 ms. The bulk path is still taken (26 of 26 entries carry an inline clone id) |
| `cr … --resume 7404`, the gate's incidental hits | probe against the real index | 20 candidates where 11 mention the ticket; the loudest false source was not a uuid but `<total_tokens>14997404 tokens left</total_tokens>`, the running token counter in every transcript, plus base64 blobs and a stackoverflow id | the needle inside a longer alphanumeric run is incidental; those sort last and the 11 prose matches come first. Nothing is dropped, because ripgrep reports a bounded number of windows per file (raised 3 to 8), so "no prose hit among them" is evidence and never proof |

## Verified, no change needed

Three items from the campaign's follow-up list turned out to be already correct. Each is recorded
here so the next reader does not re-open it.

- **dev-dashboard connected-client polling.** The 2.1% measured on the live server came from a
  FOCUSED tab. TanStack Query 5.102.8 gates an interval refetch on `focusManager.isFocused()`
  (`queryObserver.js:163`) unless `refetchIntervalInBackground` is set, and no query in this repo
  sets it, so an unfocused dashboard tab issues no requests at all. The 28 `refetchInterval` sites
  are work a watching user asked for.
- **Idle-skip for the SSE producers and pollers.** `live-events-source.ts` returns early on
  `sseBroadcaster.subscriberCount() === 0`, `dev-dashboard/lib/live/producers.ts` and
  `ai-usage-producer.ts` check `hub.subscriberCount(...)`, and `system/poller.ts` checks
  `lastClientSeenAt` against a 60 s threshold. `port/lib/scanner.ts` only runs while a user is
  watching, and the indexer's polling watch is the explicit fallback a user configures, whose
  incremental sync is its own change detection. The remaining waste is the 2 s wake itself, and
  only an IOKit sleep/wake observer would remove that.
- **macos-resources RSS.** 145 to 192 MB after the rewrite (memoised windows, headless core).
  Accepted in exchange for 10470 to 120 spawns a minute; not chased.

## What the remaining `usage sessions` time is

After the codex fix and the window (decision 4), the profile of one call is, in order: the
discovery walk over `~/.claude/projects` (3,796 directories, 12,493 files) and one `stat` per
file to learn which sessions moved (about 200 ms under load, 60 ms quiet), the `listSources`
read of the 12,322-row `file_index` (37 ms warm, up to 250 ms cold per process, run once per
provider plus once inside the write transaction), the transcript tails of the window's rows
(35 ms), and process start (220 ms for the lazy `tools ai` import tree plus 110 ms for the
launcher hop). The metadata refresh and the metadata read now cover the window only. What would
cut further: a resident answer (the poll daemon writing the rows to a file the app reads), and
dropping the second discovery walk when the first one is seconds old.

## Re-measured 2026-09-17 02:50 — the ai-usage-poll daemon

`cfc1dc0b7` (60 s per-account floor, 60 s tick) and `bb07e6fa9` (the tick refreshes the resident
`usage sessions` answer) both landed on 2026-09-16, two hours apart. That gives three arms in
`~/.genesis-tools/logs/`, read from the `[ai-usage] daemon poll starting` and
`daemon poll completed` lines. "Duty cycle" is the share of wall time spent inside a poll; it is
not CPU, because `duration_ms` is wall time.

| Arm | Window | Polls | Awake h | Per awake hour | Median | p90 | Duty cycle |
|---|---|---|---|---|---|---|---|
| before both | 2026-09-15, full day | 890 | 14.87 | 59.8 | 929 ms | 9448 ms | 5.1% |
| 60 s floor only | 16th 17:57Z to 20:10Z | 133 | 2.20 | 60.3 | 813 ms | 6695 ms | 3.6% |
| both | 16th 20:10Z onward | 700 | 12.35 | 56.7 | 4093 ms | 16225 ms | 9.9% |

**Rates are per hour the daemon was AWAKE, and that correction matters.** Dividing by the raw
span made 2026-09-15 read 37.1 polls/h for a tick that was demonstrably 60 s, which looks like a
rate change when the machine was simply off for 9.1 h. `poll-duty.ts` now subtracts the excess of
every sleep gap above one nominal tick before computing the rate and the duty cycle.

**The poll count per day is not a usable metric on this machine, and the old row's baseline was
wrong in two ways.** The gaps between polls on 2026-09-15 were already a median of 60.0 s
(495 of 889 gaps are exactly 60 s), so the tick was 60 s before the change as well; the day only
holds 890 polls because the laptop was asleep for 9.1 h across 33 gaps longer than two minutes.
Per awake hour the rate is 56.7 to 60.3 in every arm. The old row also read 9.4 s as the median
when it is the p90 (the median was 929 ms), and "~12% of a core" does not reproduce: the awake
duty cycle was 5.1%.

Each poll is its own process (886 distinct pids for 890 polls), so a poll's cost is a process
start plus its work, and nothing accumulates between ticks.

**What did move is the per-poll duration, and that was the intent.** `session rows cache` with
`refreshed: true` appears 0 times on 2026-09-15 and on every poll afterwards, which is
`bb07e6fa9` keeping `~/.genesis-tools/ai/usage-sessions.json` warm. It costs the daemon a median
of about 3 s per tick and takes `tools ai usage sessions --json` from 2.300 s to 0.220 s of CPU
per call, measured in the row above. The 60 s floor on its own slightly lowered the median
(929 to 810 ms), which is what halving the live per-account fetches should look like.

⚠️ The "both" arm is 4.67 h of a quiet night, not a full day, and no log line counts per-account
upstream fetches, so the halving is inferred from the median and from the code, never measured
directly. Re-run the table after a full waking day for a like-for-like day arm:

⚠️ 2026-09-16 is not usable as a day arm for a second reason: its pre-fix hours ran a median of
3031 ms while 2026-09-15 ran 929 ms, with no code change between them. That day carried the
CPU-hog campaign's own load. The attribution above therefore rests on the two ADJACENT windows of
the same evening (813 ms, then 4093 ms) and on `session rows cache` appearing in the second and
not the first, never on a day-to-day median.

```bash
# The three arms above, in one command. --split is repeatable: N cuts give N+1 arms.
bun scripts/benchmarks/ai-usage/poll-duty.ts --from 2026-09-15 --to 2026-09-17 \
    --split 2026-09-16T17:56:48Z --split 2026-09-16T20:10:04Z

# One row per day instead, for a like-for-like day arm after a full waking day.
bun scripts/benchmarks/ai-usage/poll-duty.ts --from 2026-09-15 --to 2026-09-18
```

Positional dates name individual day files; `--from`/`--to` expand an inclusive range. The first
arm of the split form merges 2026-09-15 with the 16th before the fix, so read the per-day form
for the clean before-arm.

## 2026-09-24 18:32 — change-log sink cost in the PostToolUse hook

Measured what `recordFileToolChange` (Edit/Write) and `recordBashEdits` (Bash) add to
`src/agents/bin/hook-diff-post.ts`: sink off (no session id) against sink on (session id
present), plus a second Bash pair that isolates the sink alone from the capture/render pipeline
around it. Extends `scripts/benchmarks/hooks/hook-latency.ts`; the four original stages and
their budgets are untouched.

Command: `bun scripts/benchmarks/hooks/hook-latency.ts --runs 20 --json /tmp/hook-latency-changelog.json`

`uptime` right before the run: `18:32  up 12 days, 1:55, 24 users, load averages: 11.90 12.10
14.51`. This machine was carrying a load average around 11 to 14 during the whole run, well
above a quiet baseline, so the absolute ms figures below are noisy. The deltas are the
trustworthy signal, because every pair was measured interleaved (A, B, A, B, ...).

Stages, median over 20 interleaved pairs with 3 warmup pairs discarded, wall time in ms
(`/usr/bin/time -l` user/sys CPU alongside; its resolution is 10 ms, so treat those as
approximate, not precise):

- Edit, sink off (no session id): min 20.5, median 21.5, max 23.6; cpu user 10.0 / sys 0.0
- Edit, sink on (session id present): min 32.1, median 33.0, max 35.1; cpu user 10.0 / sys 10.0
- Bash `sed -i`, session absent (this also disables the whole capture/diff pipeline, not only
  the sink): min 21.6, median 22.6, max 25.4; cpu user 10.0 / sys 0.0
- Bash `sed -i`, session present (pipeline and sink both on): min 35.7, median 37.7, max 46.1;
  cpu user 10.0 / sys 10.0
- Bash, render only (`cat` on the watched file, `commandEditsFiles` false so the sink is
  skipped, session present): min 28.2, median 30.6, max 61.5; cpu user 10.0 / sys 10.0
- Bash, render plus sink (`sed -i` on the watched file, `commandEditsFiles` true, session
  present): min 36.9, median 38.5, max 75.7; cpu user 20.0 / sys 10.0
- Cold, fresh `GENESIS_TOOLS_HOME`, single sample, Edit sink on: 46.8 (first-ever call, pays
  `git init --bare`)
- Cold, fresh `GENESIS_TOOLS_HOME`, single sample, Bash render plus sink: 48.7 (same)

Deltas:

- Edit, sink on minus sink off: **11.5 ms**. Clean isolation: nothing else on the Edit/Write
  path reads the session id, so this delta IS the sink's added cost.
- Bash, session present minus absent: **15.1 ms**, but NOT a clean isolation. `runDiffPost`
  itself needs a session id to build its capture directory (the `safeSegment(payload.sessionId)`
  guard before `callDir` in `src/agents/lib/hooks/diff/run.ts`), so an absent session id skips the whole
  capture/diff pipeline, not only the sink. This number answers "what does having no session id
  save for Bash", not "what does the sink alone cost."
- Bash, render plus sink minus render only: **7.9 ms**. This is the clean isolation for Bash:
  both sides keep the session id and run the identical capture/render pipeline over the same
  watched file (`cat` vs `sed -i` only changes whether `commandEditsFiles` reads true); the only
  code that branches on that is `recordBashEdits` itself, so this delta IS the sink.

Honest read: 8 to 12 ms per call is "a few ms," not a spike, and it fits inside the existing
30 ms "post phase, no change" budget's headroom. It is not free either, and it does not come
from a fixed constant: it scales with how many `git hash-object` spawns the call needs.

Cost driver, steady state (this is NOT the one-time `git init --bare`, see below):
- Edit/Write (`recordFileToolChange` -> `recordChange`, `src/agents/lib/changes/log.ts`) hashes
  `before` and `after` as two SEPARATE `sink.hash()` calls: two unbatched `git hash-object -w
  --stdin` process spawns per call. That lines up with its delta (11.5 ms) running roughly 1.4x
  the Bash arm's single-spawn delta.
- Bash (`recordBashEdits` -> `recordScriptedEdits` -> `prehashed`) batches every blob of one
  call through ONE `git hash-object -w --stdin-paths` (`hashAll`), so a call touching 1 file
  pays for exactly one spawn, not two.

Cold start: the very first call against a fresh `GENESIS_TOOLS_HOME` additionally pays
`ensureRepo`'s `git init --bare` (`src/agents/lib/changes/objects.ts:16-28`) on top of the
steady-state cost above. Single-sample observations, not a confidence claim: Edit sink-on cold
was 46.8 ms against a 33.0 ms warm median (about +14 ms for the one-time init); Bash render plus
sink cold was 48.7 ms against a 38.5 ms warm median (about +10 ms). The interleaved measurements
above are already warm by construction: each arm reuses one `GENESIS_TOOLS_HOME` across all 23
calls per pair (3 discarded warmups plus 20 measured), so `git init --bare` runs once during a
discarded warmup and never lands in the reported min/median/max.

Controls, all 6 held:
- Positive (session present): Edit sink on, Bash session-present, and Bash render-plus-sink each
  left 23 rows (one per call, warmups included) in their session's `changes.jsonl`.
- Negative (session absent, or `commandEditsFiles` false): Edit sink off, Bash session-absent,
  and Bash render-only each left no session directory at all under their `GENESIS_TOOLS_HOME`.

One existing, unrelated stage ran over its own budget during this run: "pre phase: guard plus
capture" at 114.7 ms against its 110 ms budget. That stage and its budget are untouched by this
work; the machine's load average (11 to 14) is the more likely explanation than a regression.

## 2026-09-24 18:57 — Edit/Write hashing batched: sink cost 11.5 ms to 7.1 ms

`recordFileToolEdit` now hands `before` and `after` to `prehashed()`, so an Edit or Write stores
both blobs through ONE `git hash-object -w --stdin-paths` instead of two `--stdin` spawns (the
driver named in the section above). The same run also carries the new `toolUseId` field on every
row. Same command, same harness, 20 interleaved pairs, 3 warmups discarded.

`uptime`: `18:57 up 12 days, 2:19, 25 users, load averages: 11.33 15.22 14.78` (still loaded).

- Edit, sink off: min 23.3, median 24.8, max 30.5
- Edit, sink on: min 29.7, median 31.8, max 87.4
- Edit delta, sink on minus off: **7.1 ms** (was 11.5 ms). It now matches the Bash arm.
- Bash, render plus sink minus render only: **7.7 ms** (was 7.9 ms; unchanged code, within noise).
- Cold first call, fresh home: Edit 44.1, Bash 51.9 (single samples, `git init --bare` once).
- All six positive and negative controls held again (23 rows on, no session directory off).

Read: one `git` spawn per call is now the whole steady-state cost on both paths, about 7 ms.

## Rerunning

```bash
bun scripts/benchmarks/macos-resources/spawn-storm.ts --compare
bun scripts/benchmarks/fs/tools-watch.ts --compare
bun scripts/benchmarks/polls/agents-request-wait.ts --compare --runs 3
bun scripts/benchmarks/statusline/current-statusline.ts --compare --command "tools ai statusline run --claude"
bun scripts/benchmarks/hooks/hook-latency.ts --runs 20 --json /tmp/hook-latency.json

# Startup and import cost (no baseline file: print, change, print again, note `uptime`)
bun scripts/benchmarks/startup/cli-startup.ts "claude who" 7 bun src/claude/index.ts who --help
bun scripts/benchmarks/startup/import-cost.ts "@genesiscz/utils/ai/AIConfig.ts"
```

Sibling PRs own youtube/dashboard/swift scripts; those commands are not in this tree.

Run one script at a time: two benchmarks in flight skew each other, and a load average above
about 30 on this machine turns every timing metric into noise (note `uptime` before each run).
## 2026-10-08: consumed-prefix verification budget

Transcript folds avoid reparsing their consumed records. They still verify every consumed byte when the file's
size, mtimeNs or ctimeNs changes: partial boundary markers cannot detect a rewrite in the middle. One operation
hashes the old prefix once, then extends that SHA with the exact newly committed bytes. An unchanged verified
file generation reuses the digest, including recently written files. Metadata-equal mutations are outside this
fast-cache contract.

Measured on Bun 1.3.13 in the resident `agentsToolChangesDoor.match/run` handler, with a valid 234,720,477-byte
transcript and six interleaved processes (three per arm; nine samples per phase; cold warmup excluded):

| Phase | Median process CPU before verification | Median process CPU with verification | Samples per arm |
| --- | ---: | ---: | --- |
| Unchanged | 24.588 ms | 25.238 ms | Nine samples per arm |
| Append | 23.173 ms | 113.522 ms | Nine samples per arm |
| Immediately unchanged after append | 20.504 ms | 17.294 ms | Nine samples per arm |
| After simulated 3.5-minute pause | 17.165 ms | 15.932 ms | Three samples per arm |

All ten output payloads per process were byte-identical and no blob store was created. Socket transport and the
live app were excluded. The pause advances the clock and invokes the fold sweep; it does not sleep for 3.5 minutes.

The refresh budget must include approximately 90 ms additional CPU per verification of a changed 223 MiB prefix
on this machine. At one such append per second that is about 9% of one core for verification alone. It is O(consumed
bytes), not a constant-cost live append. Repeated unchanged reads retain the warm path; multiple different consumed
prefixes and concurrently written files can each pay this cost. The earlier two-hash implementation cost roughly
130 ms for a 163 MB prefix; the current single-pass prefix alone costs about 63–64 ms for that size. No append CPU
parity or safe append-generation guarantee is claimed.

## 2026-10-10 20:59 — Widget roster: resident and event-driven instead of a discover process every 16 s

Before: `tools hub widget watch` started `bun src/hub/index.ts widget discover` from its 5 s safety tick, at most
once per 15 s. Each one was a new process with every cache cold: 2.2–3.9 s of CPU and 340–516 MB RSS per run.
After: the resident roster worker refreshes only the index scopes a file event names (`roster-index.ts`), watched
with `createWatcher` on every provider's session roots, then reads the roster. A run waits at least 4 s after the
previous one, and at least 10x its wall time and 20x its CPU time; a refresh that wrote no index row skips the read.
The safety tick is 30 s (a roster read and a snapshot) and the full catalog refresh runs every fourth tick.

Measured with `scripts/benchmarks/widget/roster.ts` (in-process CPU per update, 5 interleaved rounds, load 191):

| Arm | Median CPU | Notes |
| --- | ---: | --- |
| `discoverProcess` (old, per run) | 2643 ms | 356 MB RSS per process |
| `residentFull` | 349 ms | the full catalog refresh plus a read |
| `residentClaude` | 306 ms | one Claude transcript changed |
| `residentRead` | 147 ms | a listed lead's sub-agent changed, and the safety tick |

Side by side, the base commit's watch and the new watch ran in the same 5 minutes against the real index (scratch
state roots, 60 s warm-up excluded, three runs at load 80–190; `/usr/bin/time -l` counts the discover children):

| Run | Base total CPU / 5 min | New total CPU / 5 min | New steady CPU/min | Latency p50 / p90, base → new |
| --- | ---: | ---: | ---: | --- |
| ab1 | 76.3 s (17 discovers, 57.9 s) | 19.3 s | 3.38 s | 4.1 / 14.9 s → 3.6 / 12.0 s |
| ab2 | 77.8 s (20 discovers, 60.9 s) | 24.6 s | 4.35 s | 4.2 / 11.0 s → 2.3 / 7.5 s |
| ab3 | 80.7 s (18 discovers, 62.1 s) | 19.7 s | 3.33 s | 6.6 / 16.0 s → 3.9 / 9.6 s |

Latency is the age of a session's new `activityAt` when the snapshot carrying it was emitted. `hub widget
snapshot` with the watch's roster cache: 619 ms CPU and 222 MB, against 2992 ms and 405 MB cold (5 interleaved).
Parity: `roster.ts --parity` (old discover then read, new scoped refresh then read, old again) found 0 rows or
parents that differ from both old reads, over 145 entries, three times.

What remains per run is mostly the agents tree of large live leads: `readTaskNotifications` verifies the consumed
prefix of a changed transcript (2026-10-08 section above), and the lead of this campaign was 306 MB with 170 agents.

## 2026-10-11 04:52 — Widget roster: the full refresh arm measured without listing reuse

The `residentFull` arm of `scripts/benchmarks/widget/roster.ts` ran right after `discoverProcess`, whose refresh left
fresh listing markers, so its `refreshWidgetIndex({all})` reused them (15 s and 30 s reuse windows) and the 349 ms
above measured little more than a read. The arm now runs inside `withoutListingReuse`
(`src/utils/agent-sessions/listing-freshness.ts`), which makes every listing in the benchmark process refresh; other
processes still reuse the markers. The Widget's own full refresh runs every 120 s and cannot count on a recent one.

Rerun, 5 interleaved rounds, load 22–30:

| Arm | Median CPU | Min / max |
| --- | ---: | --- |
| `discoverProcess` (old, per run) | 2256 ms | 2127 / 3014 ms, 342 MB RSS per process |
| `residentFull` | 709 ms | 655 / 1487 ms: the full catalog refresh, no reuse, plus a read |
| `residentClaude` | 134 ms | 129 / 186 ms |
| `residentRead` | 93 ms | 86 / 102 ms |

The full refresh costs about twice the earlier figure and still about a third of a discover process. The 5-minute
side-by-side totals above stand as measured: they timed the real watch as it runs, with whatever reuse the other
processes on the machine offered it.

## 2026-11-05 06:29 — Meeting OCR: the cost of one kept frame, and the language-correction verdict

The meeting recorder reads each kept frame with Vision OCR (`recognizeText` in `@genesiscz/utils/macos/ocr`, run by
the shared darwinkit helper). Three scripts in `scripts/benchmarks/meetings-ocr/` measure it; CPU time is the metric,
wall time on this Mac is noise (the runs below were taken at load averages between 166 and 266).

- `bench.ts --runs 3 --compare` against the baseline of 63044e75fb, as the recorder calls it (one frame at a time,
  accurate, the meeting's languages): warm call 178 ms wall (185 before), the helper's CPU per warm call 230 ms (260
  before), one cold call 396 ms (360 before, +10%, inside the tolerance), over the 537 frames of one meeting's
  `ocr.jsonl`. PASS.
- `keep.ts --runs 3`, the whole keep path of one frame (PNG to JPEG through `sips`, OCR, one `ocr.jsonl` row), before
  and after it moved into the shared `FrameOutput`: inline 229 ms wall and 205 ms helper CPU, shared 228 ms and 200 ms,
  0 text mismatches, 2 spawned children per frame in both arms.
- `correction.ts` (commit 0823c5556b), Vision's language correction on and off over 40 frames of one meeting (cs-CZ and
  en-US), both arms in one Swift process, interleaved per frame: Vision CPU per frame 447 ms on, 185 ms off (total
  29.0 s against 7.0 s). Without correction 9.1% of the corrected words are missing and 7.4% are new; the words a
  dictionary knows fall from 81.2% to 79.8%. Verdict: correction stays on (off loses 2.9% of the dictionary words), so
  the darwinkit `languageCorrection` option is not added.

Not built yet (spec section 3 of the meetings OCR work): the skip rules (no OCR when the changed region holds no text,
an OCR-only change threshold) and the crop to the changed region. They are the next CPU saving; when they land, rerun
`bench.ts --compare` and add the numbers here. (Built and measured on 2026-11-05: the next section.)

Rerun:

```bash
bun scripts/benchmarks/meetings-ocr/bench.ts --runs 3 --compare
bun scripts/benchmarks/meetings-ocr/keep.ts --runs 3
bun scripts/benchmarks/meetings-ocr/correction.ts
```

## 2026-11-05 07:40 — Meeting OCR: the skip rules and the changed-area read, measured

Built on feat/2026-11-05-meetings-ocr-skip-crop (e4c2f55dff skip rules, fcd35cc843 changed-area read). The native
recorder already reports where a kept "change" frame differs from the last kept frame of its display (`motionBoxes`,
frame pixels, FrameSampler.swift), and both recorders keep frames from the capture result, which carries them, so
ax-tool did not change. Three new keys of the recorder's live `ocr` settings, in the meetings config as `capture.ocr`
beside `capture.threshold`: `threshold` (an OCR-only change threshold), `skipTextless` (a fast read of the changed areas
decides that they hold no text), and `region` (`frame` or `changed`). A skipped row copies the previous text of its
display and says `skipped`; a changed-area row says `regions` and keeps its blocks in whole-frame coordinates.

`scripts/benchmarks/meetings-ocr/region.ts --runs 3 --frames 16` feeds 2 × 16 consecutive frames of one meeting (the two
busiest displays) through `FrameOutput`, one arm per setting, interleaved per frame. The motion boxes are recomputed
from the JPEGs by `motion.ts`, a port of the Swift check. "Text kept" is the share of the `full` arm's lines that the
arm's row holds, the same or with a bigram similarity of 0.8 or more. ⚠️ The load was 36 at the start and 195 at the
end of this run, so the CPU numbers are not reliable; the counts and the text shares do not depend on the load.

- `full` (the defaults): 146 ms helper CPU per frame, 1 spawn per frame.
- `full-again` (the same settings a second time, the noise floor): 148 ms, text kept 98.3% on average (66.7% at worst).
  Two whole reads of one frame do not give the same lines.
- `threshold-5`: 95 ms (-35%), 12 of 32 frames skipped, text kept 84.5% (26.7% at worst). A change below 5% can still
  hold most of a frame's text (a scrolled chat, a new slide line), so the saving loses real text.
- `skipTextless`: 149 ms (+2%), 1.44 spawns per frame, no frame skipped. Every changed area either held text before or
  held text now on this meeting.
- `region: changed`: 182 ms (+25%), 3.8 spawns per frame, 14 of 32 frames read by area, text kept 84.6% (0% at worst).
- The causes, measured on one 2880×1205 frame (load about 100): a whole read gave 13 lines for 140 ms, a crop of half
  the frame gave 121 lines for 1010 ms, a quarter 144 lines for 490 ms, 3% of the frame 14 lines for 110 ms. Vision
  reads a wide frame at a reduced size, so a crop is read at a higher pixel density: it finds small text that the whole
  read misses, and it costs more. Every call costs about 110 ms or more, whatever the crop's size. The joined change
  box of a frame covered a median 84% of it, the motion boxes themselves 16.6%, so the area read crops up to four
  areas apart, and four calls cost more than one whole read.
- The coordinates are right: on two real frames, the crop lines whose text the whole read also found overlap its boxes
  with a median IoU of 0.73 (52 of 56 pairs at 0.5 or more).

Verdict: all three keys default off (`threshold` 0, `skipTextless` false, `region` "frame"), and a recording made with
the defaults writes the same `ocr.jsonl` rows as before (no `skipped`, no `regions`). The threshold is the only saving
that pays in CPU, and it loses text, so it is an opt-in for a recording where text does not matter. The finding worth
following up is the quality one: a whole read of a wide display misses most of its small text (13 lines against 121 to
144 in its parts). A tiled read (two or four tiles per frame) would find that text at a known cost per frame; that is
a separate change with its own bench.

The other benches after the change (the shared `recognizeText` path did not change for its callers):

- `bench.ts --runs 3 --compare` against the baseline taken at e4c2f55dff (load 47 to 56; the baseline is in
  `scripts/benchmarks/baselines/meetings-ocr.json`): warm call 167 ms wall (270 before), 270 ms helper CPU per warm call
  (260 before, +3.9%), cold call 418 ms (442 before). PASS. Load 38 at the start, 35 at the end.
- `keep.ts --runs 3` (load 33 to 36): inline 235 ms wall and 225 ms helper CPU, shared 253 ms and 220 ms, 2 spawned
  children per frame in both arms, 2 of 30 frames with a different text length between the two arms (Vision's own
  variance, as the noise floor above shows).

Rerun:

```bash
bun scripts/benchmarks/meetings-ocr/region.ts --runs 3 --frames 16 [--detail]
bun scripts/benchmarks/meetings-ocr/bench.ts --runs 3 --compare
bun scripts/benchmarks/meetings-ocr/keep.ts --runs 3
```

## 2026-11-05 08:41 — Meeting OCR: small text on a wide display, measured

Where Vision runs. A kept frame's OCR goes `FrameOutput.read` (`src/utils/screen-recorder/frame-output.ts`) →
`visionOcr` → `recognizeText` (`src/utils/macos/ocr.ts`) → `getDarwinKit().vision.ocr({ path, languages, level })`.
The request runs in the darwinkit helper (`darwinkit serve`, `@genesiscz/darwinkit` 0.8.0), a plain child of the
recording process. Its `VisionProvider.recognizeText` makes one `VNRecognizeTextRequest` per call and sets three
properties: `recognitionLevel` (accurate), `usesLanguageCorrection = true` and `recognitionLanguages` (the meeting's,
`cs-CZ, en-US` by default). It sets no `minimumTextHeight` (its default is 0, automatic, request revision 3 on this
macOS) and no region of interest. An accurate read that finds nothing is read again at the fast level. The darwinkit
door takes only `path`, `languages` and `level`. ax-tool's recorder reads no text.

Which display loses text. In the meeting the earlier benches used, a 3440×1440 display at 1x is kept at 2880×1205 by
`capture.resolutionCap` (2880). Its whole reads hold a median of 13 lines per `ocr.jsonl` row. The built-in Retina
display (kept at 2880×1861) holds 100, and a 2560×1440 display at 1x holds 162.

`scripts/benchmarks/meetings-ocr/small-text.ts --runs 3 --frames 8 --displays 2,1,4` reads 8 consecutive kept frames of
each display (from the middle of the meeting) with 14 arms, interleaved per frame, the order turned per frame and run.
The Vision arms run in one long-lived Swift process (`small-text-arms.swift`, one job per line), with darwinkit's
settings unless the arm changes one; their CPU is that process's getrusage over the job. `darwinkit-whole`, `changed`
and `tiles-2-crops` go through the real darwinkit helper (`ps cputime`, 10 ms resolution, plus the CPU of the `sips`
children). A tile is a vertical strip, left to right, 3% of the width wider on each inner side, read as a region of
interest. The reference is `halves`: the left and the right half, each read with today's settings. Line recall is the
share of the reference's folded lines that an arm's read holds (the same, or a bigram similarity of 0.8 or more). Word
recall is the share of the reference's words (a multiset). Line recall undercounts, because Vision splits a text into
lines differently in each crop. CPU per frame is the median over the 3 runs of each run's mean. "Weighted" uses the
meeting's own frames per display (184, 209 and 144 of 537 rows); today's weighted read costs 188 ms. Bun 1.4.2. Load:
median 16, maximum 41.9. The repeat at 08:35 (load median 58, maximum 127) gave the same recalls and 4% to 8% more CPU
(`tiles-2-no-correction` 1.20 times today, `tiles-3-no-correction` 1.43 times).

| Arm | 2880×1205: lines | line / word recall | CPU ms | Retina: word recall, CPU ms | 2560×1440: word recall, CPU ms | Weighted CPU ms (× today) | Weighted line / word recall |
|---|---|---|---|---|---|---|---|
| `darwinkit-whole` (today) | 12 | 1.5% / 2.0% | 81 | 85.9%, 165 | 62.7%, 358 | 188 (1.00) | 39.6% / 50.9% |
| `whole` (Swift, same settings) | 12 | 1.5% / 2.0% | 80 | 85.9%, 158 | 62.8%, 353 | 184 (0.98) | 39.6% / 51.0% |
| `minimumTextHeight` 0.02 | 12 | 1.5% / 2.0% | 77 | 86.5%, 155 | 62.7%, 351 | 181 (0.96) | 40.4% / 51.2% |
| `minimumTextHeight` 0.01 | 12 | 1.5% / 2.1% | 77 | 85.9%, 157 | 62.6%, 351 | 182 (0.97) | 39.5% / 50.9% |
| `minimumTextHeight` 0.005 | 12 | 1.5% / 2.0% | 78 | 85.9%, 157 | 62.7%, 348 | 181 (0.96) | 39.6% / 50.9% |
| `no-correction` | 13 | 1.5% / 1.9% | 39 | 85.9%, 74 | 61.3%, 117 | 73 (0.39) | 38.9% / 50.5% |
| `fast` | 136 | 0.4% / 4.9% | 423 | 60.8%, 76 | 34.6%, 180 | 223 (1.18) | 21.6% / 34.6% |
| `tiles-2` | 300 | 70.4% / 86.6% | 1145 | 90.6%, 219 | 93.9%, 485 | 607 (3.23) | 80.4% / 90.1% |
| `tiles-3` | 377 | 78.9% / 92.2% | 1288 | 90.6%, 239 | 93.0%, 529 | 676 (3.60) | 79.8% / 91.8% |
| `tiles-2-no-correction` | 304 | 70.1% / 86.2% | 332 | 90.0%, 121 | 92.5%, 198 | 214 (1.14) | 80.1% / 89.4% |
| `tiles-3-no-correction` | 376 | 77.7% / 91.0% | 406 | 89.9%, 136 | 92.6%, 224 | 252 (1.34) | 79.1% / 91.0% |
| `changed` (`region: "changed"`) | 14 | 7.4% / 10.1% | 186 | 87.3%, 187 | 67.4%, 255 | 205 (1.09) | 43.7% / 55.5% |
| `tiles-2-crops` (`sips` + darwinkit) | 268 | 47.7% / 65.9% | 1218 | 69.7%, 391 | 55.0%, 546 | 716 (3.81) | 48.8% / 64.5% |
| `halves` (the reference) | 325 | 100% / 100% | 1139 | 100%, 205 | 99.8%, 473 | 597 (3.18) | 99.9% / 99.9% |

- `minimumTextHeight` is not the cause. 0.02, 0.01 and 0.005 give the same lines and CPU as the default on every
  display.
- Language correction is not the cause either; it is the cost. Without it a read finds the same text (0 to 1.5 points
  fewer reference words) for 29% to 55% of the CPU (40% for a whole read, weighted).
- The fast level finds 136 lines on the wide display, but only 4.9% of the reference words: its text is not the small
  text read correctly.
- Tiles find the small text: 87% (two) and 92% (three) of the reference words on the wide display, against 2% today.
  The other displays lose text in a whole read too: the 2560×1440 display keeps 63% of the reference words today and
  93% with tiles.
- The CPU follows the text Vision finds: on the wide display about 3.8 ms per line with correction and 1.1 ms without
  (`tiles-2` and `tiles-2-no-correction`). Today's read of that display is cheap because it finds almost nothing.
- A resize is not the fix. Two frames of the wide display, scaled to 1440, 2048, 2560 and 3440 wide and read whole,
  gave 3 to 26 lines (one read each), against about 300 for the halves. So `capture.resolutionCap` does not help this
  display. A real capture at 3440 wide was not measured.
- A `sips` PNG crop and a region of interest read nearly alike in one process (169 against 151 and 222 against 221
  lines, one tile of two frames). The crops arm through darwinkit still found only 66% of the reference words on the
  wide display, against 87% for the region arm; the cause was not found.
- The changed-area read does not find the small text (10% of the reference words on the wide display): it reads few
  areas, and the rest of its text is the previous whole read.
- One warm-up waited more than 4 minutes inside Vision's text recognizer while darwinkit loaded the same models (one
  observation). The bench now warms its Swift process first, and each job has a 180 s deadline.

Verdict. The bar was: at least 80% of the reference within about 1.5 times today's CPU per kept frame.
`tiles-2-no-correction` meets it on the meeting: 1.14 times today's weighted CPU (0.82 times the 260 ms of Vision in
`KEPT_FRAME_CPU_MS`), 89% of the reference words and 80% of its lines. `tiles-3-no-correction` meets it on words
(1.34 times, 91%) and misses it on lines by one point (79%). On the wide display alone they cost 4.1 and 5.0 times its
own whole read (332 and 406 ms against 81 ms). Both need `usesLanguageCorrection = false` and a region of interest (or
a crop) per tile, and darwinkit 0.8.0's `vision.ocr` offers neither, so a winner needs a new native binary. The tile
read that ships today (`tiles-2-crops`: `sips` crops read by darwinkit with correction on) costs 3.81 times and finds
65% of the words, so it misses the bar. Nothing is built: no setting and no new default.

Follow-up, in this order: darwinkit's `vision.ocr` gains `languageCorrection` (a boolean) and `regions` (normalized
boxes, each read with its own `regionOfInterest`, the boxes answered in whole-image coordinates); then a meetings
setting `capture.ocr.tiles` (1 is today's whole read) beside `threshold`, `skipTextless` and `region`. Before the
default changes, rerun `correction.ts` on tile reads: the earlier verdict (correction stays on, 06:29) was taken on
whole reads, and on tiles correction costs 2.7 to 2.8 times the weighted CPU (3.2 to 3.5 times on the wide display)
for 0.7 to 0.8 points of the weighted reference words.

Rerun:

```bash
bun scripts/benchmarks/meetings-ocr/small-text.ts --runs 3 --frames 8 --displays 2,1,4
```

## 2026-11-05 15:05 — Meeting OCR: shipped region tiles on a second meeting

darwinkit 0.8.1, `small-text.ts --meeting /Users/Martin/.genesis-tools/meetings/2026-11-05_14-02-playwright --runs 3 --frames 4`. The meeting is read only; frames are copied to scratch, all OCR text stays in memory, and retained summaries contain counts only. Every existing arm is retained; `darwinkit-tiles` adds the shipped `FrameOutput` → `recognizeText({ read: "tiles" })` path. Four consecutive frames per display, three repeats, rotated arm order. Reference: the first repeat of `halves`, as above. CPU is the median of repeat means; native arms count helper CPU plus crop-child CPU, with 10 ms resolution; this excludes Bun CPU.

Tile count follows the frame aspect ratio: two strips at width / height >= 2, one region otherwise. Each inner edge extends 3% of full-image width. Correction is off for these region reads. Bounds are already full-image coordinates; duplicate lines are merged spatially. Ordinary displays therefore keep one read rather than the fixed two-region Swift experiment.

Columns below give reference-word recall (%) / helper CPU per kept frame (ms). Weighted values use this meeting's frame counts: display 4 = 67, display 2 = 102, display 1 = 68, total 237. This is a sample of one second meeting, not ground-truth transcription accuracy.

| Arm | Display 4, 2880×1205 | Display 2, 2560×1440 | Display 1, 2880×1861 | Weighted recall % / CPU ms |
|---|---:|---:|---:|---:|
| `whole` | 1.4 / 74.9 | 75.0 / 195.2 | 93.2 / 357.0 | 59.4 / 207.6 |
| `mth-0.02` | 1.4 / 63.0 | 75.0 / 194.3 | 92.1 / 352.5 | 59.1 / 202.6 |
| `mth-0.01` | 1.4 / 66.6 | 75.1 / 197.8 | 93.2 / 343.0 | 59.5 / 202.4 |
| `mth-0.005` | 1.4 / 63.2 | 75.1 / 196.8 | 93.2 / 345.8 | 59.5 / 201.8 |
| `no-correction` | 1.1 / 39.8 | 73.3 / 78.9 | 92.5 / 133.8 | 58.4 / 83.6 |
| `fast` | 3.5 / 486.9 | 65.3 / 121.9 | 65.3 / 209.8 | 47.8 / 250.3 |
| `tiles-2` | 76.6 / 1188.4 | 96.2 / 287.9 | 94.5 / 432.9 | 90.2 / 584.1 |
| `tiles-3` | 85.3 / 1340.9 | 96.4 / 322.3 | 95.1 / 446.4 | 92.9 / 645.9 |
| `tiles-2-no-correction` | 76.2 / 391.6 | 96.8 / 152.5 | 94.1 / 195.1 | 90.2 / 232.3 |
| `tiles-3-no-correction` | 84.5 / 481.2 | 96.3 / 178.6 | 94.3 / 210.7 | 92.4 / 273.4 |
| `halves` | 100.0 / 1203.3 | 99.6 / 271.4 | 100.0 / 410.1 | 99.8 / 574.6 |
| `darwinkit-whole` | 1.4 / 70.0 | 65.0 / 182.5 | 93.2 / 365.0 | 55.1 / 203.1 |
| `darwinkit-tiles` | 76.2 / 400.0 | 64.4 / 80.0 | 92.5 / 137.5 | 75.8 / 187.0 |
| `changed` | 8.7 / 196.6 | 67.2 / 205.2 | 93.2 / 352.5 | 58.1 / 245.0 |
| `tiles-2-crops` | 71.3 / 1685.7 | 82.9 / 439.0 | 69.8 / 563.9 | 75.9 / 827.3 |

Verdict: meetings defaults to `capture.ocr.read: "tiles"`. Weighted word recall rises from 55.1% to 75.8% (+20.7 points), and CPU falls from 203.1 to 187.0 ms (0.92×), meeting the recall-gain and <=1.5× CPU gate. On the ultrawide display alone it costs 400 vs 70 ms (5.71×) for 76.2% vs 1.4% recall; ordinary displays save CPU but gain no recall. Users can select `frame`. The shared OCR API and generic recorder retain their frame default, and oversized-image vertical cropping is unchanged.

Load: first 75.3, median 51.4, max 98.2, last 33.4; Bun 1.4.2. CPU remains sensitive to machine load. One earlier 8-frame, 3-repeat attempt timed out on vision.ocr after 60 s and produced no valid summary. Measurement also exposed a helper-discovery bug: a loose darwinkit match selected the Swift helper because the scratch directory contained darwinkit-ocr. The matcher now identifies the executable basename, missing helpers fail the bench, and completed repeats save count-only checkpoints. The table uses only the successful rerun with the corrected matcher. Swift whole and darwinkit whole differ on display 2 (75% vs 65% recall); the cause is unknown, and the default comparison uses the shipped native whole arm.

## 2026-12-30 16:57 — Transcript scans: a bounded prefix check and a store that outlives the process

The 2026-10-08 budget above accepted O(consumed bytes) per append at 223 MB. Sessions reached 2.86 GB, so the check now hashes the first 16 MB
whole and one 4 KB block per MB after it (ADR 0166), and the byte scans of `file-scan.ts` are stored in `ai/cache/transcript-scans.db`.

Bun 1.4.2, load 7 to 12, one run per row unless noted; "disk" is `ri_diskio_bytesread` of the process and its children, so a warm file cache hides
reads of the old code.

| Case | Before | After |
| --- | --- | --- |
| One appended line in a 2,856 MB transcript (`readTaskNotifications`, 5 appends) | 219 ms CPU | 5.5 to 7.2 ms CPU |
| The same file in a new process | 667 ms CPU, 2,856 MB disk | 15 ms CPU, 0 MB disk |
| `hub agents --json --since 7d --limit 150`, new process, cold | 15.9 s CPU, 13,960 MB disk | 1.4 s CPU, 5 to 8 MB disk (3rd run: 8) |
| The same, warm file cache | 6.7 s CPU | 1.4 s CPU |
| `hub agents --session` of that session, for its workers | 2.2 s CPU, whole tree | `--workers`: 0.32 s CPU, no transcript opened |

Parity: 1,497 rows of the tree, old against new code on the live sessions, 1,495 equal; the 2 others belong to a session that wrote between the
runs. A CPU profile of the new process has no `scanFileMatches` left. The first process after the change pays one full scan (16 GB here).
The start of the hooks did not change (57 against 58 ms CPU, 11 interleaved runs).

## 2026-12-30 17:11 — A new time on a transcript is no new transcript

Claude Code sets a new modification time on the transcript of every open session once an hour and writes nothing. The spend monitor, the spend series
cache and the turn index took "same size, new time" for a rewrite and read the file from its start: 814 MB in one second for one session at 17:00,
then the next one. They keep a prefix mark now (`prefixMarkOf`) and compare it first.

Bun 1.4.2, load 6 to 9, a clone of a 720 MB transcript in an empty home, CPU of one run each:

| Command | Unchanged | After a touch, before | After a touch, now |
| --- | ---: | ---: | ---: |
| `ai-spend monitor --json` | 266 ms | 842 ms, and the cache written again | 266 ms, no write |
| `ai sessions tail <id> --json` | 245 ms | 807 ms | 245 ms |
| `hub insights <id> --json` | 1,968 ms | 2,761 ms | 1,912 ms |

A cache row from before has no mark, so the first touch after the change still costs one whole read.
