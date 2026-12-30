---
paths:
  - "src/metrics/**"
  - "src/utils/metrics/**"
  - "scripts/benchmarks/metrics/**"
  - "plugins/genesis-tools-mods/hooks/metrics.ts"
---

# tools metrics (src/metrics/, src/utils/metrics/)

Loaded by Claude Code when you read, write or edit the metrics tool, its library, its benchmark or the mods plugin's
spool writer. The design: `.claude/plans/2026-11-11-MetricsTool.md`; the user docs and the measured numbers:
`src/metrics/README.md`.

- **Where the code is.** `src/utils/metrics/`: `types.ts` (the shapes), `dims.ts` (the dim-name guard and the event
  check), `sql.ts` (every SQL text built from a request), `store.ts` (`MetricsStore`, the only reader and writer of
  `metrics.db`), `spool.ts` (paths, the line format, the drain), `client.ts` (`metrics.record()`), `protocol.ts` (the
  RPC method table), `service.ts` and `service-client.ts`. `src/metrics/` is the CLI. The mods plugin's writer is
  `plugins/genesis-tools-mods/hooks/metrics.ts` (standalone, no engine types, since `src/metrics` imports it).
- **The spool line contract.** One JSON object per line, ending in `\n`: `{"v":1, project, metric, at, value, dims?,
  context?}`, `at` in epoch ms (set by the writer; an absent one reads as the drain's time), file name
  `<writer>-<local YYYY-MM-DD>.jsonl`. The drain takes whole lines only, and writes the events and the new offset in
  one transaction. A line `{"v":1,"define":{project, metric, unit?, description?, dims?}}` declares a metric (a
  plugin cannot call `define`), and a line `{"v":1,"checkpoint":{project, name, at?, commit?, repo?, note?, data?}}`
  adds or updates a checkpoint (an upsert, so a line read twice changes nothing). A change of the shape is a new `v`,
  and the drain keeps reading the old one.
- **Checkpoints** (`checkpoints` table, `checkpoints.ts` for the labels and spans): a checkpoint belongs to a project,
  its name is unique there and follows the project and metric name rule. The group key and `where` dim `checkpoint`
  is computed from `at` in `sql.ts` (a CASE over bound times and names, or one SELECT per span joined by UNION ALL
  when it is grouped with time buckets at most); `checkpoint.list` reads only, like `catalog`. Commands: `checkpoint
  add|list|rm`, `query --group-by checkpoint`, `--where checkpoint=<name>`, `--since|--until checkpoint:<name>`,
  `events --checkpoint`, `tail --checkpoint`.
- **Keep rules** (burst metrics; ADR 0168). `keep.ts` is the pass (one transaction per UTC day: totals written,
  checked against the events, only then the events deleted; `daily_state.removed_at` marks a removed day),
  `keep-query.ts` merges single events and `daily_totals` for a range with removed days, `histogram.ts` is the log
  histogram (keys `"0"`, `+b`, `-b`, the same in SQL). A range without removed days takes the plain path, so keep
  `store.query`'s first branch unchanged. A rule in force is the producer's `keep_json` with the owner's `keep_user`
  over it; `define` never writes `keep_user`. The daily pass calls `runMetricsKeepStep` (`utils/compress/daily.ts`).
  `query --context <name>` (`MetricQuery.context`) adds context numbers from events and totals (`addContext` in
  `keep-query.ts`); SQL gives every group then, and the rows are sorted and limited after. A query without it keeps
  its exact SQL.
  A change of `prune`'s params bumps `METRICS_PROTOCOL`: an older service strips unknown keys and would delete.
- **The dim-name rule.** A dim name matches `^[A-Za-z][A-Za-z0-9_]{0,39}$`, checked by `assertDimName` / `isDimName`
  in `dims.ts`, the one check between a name and SQL text. Every door calls it; values are always bound parameters.
  Build SQL only in `sql.ts`; a caller passes a `MetricQuery`, never SQL.
- **Diagnostics never mutate.** `list` and `status` (and the `catalog` and `status` methods) never start the service
  and never drain the spool.
- **The native-code gate.** Bun FFI or a compiled helper only when `bun scripts/benchmarks/metrics/ingest-query.ts
  --runs 5` measures a median query above 250 ms at 1 M events, or a door's ingest below 50 000 events per second.
  Run it before and after any change to `sql.ts`, `store.ts` or the drain, with the load average, and update the
  README's table.
