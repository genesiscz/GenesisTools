---
status: Accepted
date: 2026-12-30 20:50
---

# Burst metrics keep their daily totals, not their single events

`metrics.db` had 4.3 GB and 7.9 million events. Three metrics (`mods.render`, `hook.status.cpu_ms`, `hook.status.wall_ms`) were 98% of them.
Their single events matter for days, their totals for years. Every other metric stays as it is.

## Decision

1. **A keep rule is per metric and opt-in.** A producer declares `keep` (days, the dims a total keeps, context numbers to add or take the
   largest of) in its `define`. The owner can set the days over it, or "for ever", with `tools metrics keep`; a repeated `define` never
   touches that.
2. **A day is removed only after its totals are written and agree** with its events in count and sum, in one transaction per UTC day. A crash
   leaves the events or the checked totals, never neither. Events written late into a removed day are added to its totals.
3. **A total carries a log-scale histogram** (a bucket per factor of 2^(1/8)), so percentiles stay, at most 4.5% off (across zero, at most 4.5% of the larger of the two values around it).
4. **A query over removed days reads both** and merges by group. What a total cannot tell (a dim it did not keep, an hour, a checkpoint inside
   the day) reads `(not kept)`, and a note says what is approximate or left out. A range without removed days takes the old path.
5. **The daily pass applies the rules.** It never rebuilds the file; `tools metrics prune --compact` does that on request.

## Numbers

A copy of the store of 2026-12-30: `prune --compact` moved 4.3 million events into 8,118 totals rows in 76 s, and the file went from 4.34 GB
to 1.77 GB. Count, sum, avg, min and max of six queries were equal before and after; p50, p90 and p99 were within 4.1%.

## Considered

- **Delete old events** (`prune --before`). Rejected: the results must go on being calculated.
- **One rule for every metric.** Rejected: most metrics are small and their single events are read for years.
- **Keep every dim in a total.** Rejected: `session` and `root` make a total per session and folder, almost as many rows as events.
- **Exact percentiles.** Rejected: they need every value, which is what the rule removes.
