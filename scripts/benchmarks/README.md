# scripts/benchmarks

Measurement scripts. One directory per area being measured, plus
[`baselines/`](baselines/) holding the recorded "before" numbers.

The measurement primitives live in [`src/benchmark/lib/`](../../src/benchmark/lib/) and are
imported as `@app/benchmark/lib`. Read that module's
[README section](../../src/benchmark/README.md#in-process-measurement-library) before writing a
script: it says what the spawn and fs counters can and cannot see.

## Conventions

Every script in this tree follows the same shape, so a reviewer can read a number without
re-deriving how it was produced.

1. **One directory per area.** `scripts/benchmarks/<area>/<script>.ts`. A script measures one
   thing and says what that thing is in a header comment.
2. **`--baseline` records, `--compare` checks.** `--baseline [name]` writes the current numbers
   through `recordBaseline`. `--compare [name]` measures again and prints `formatComparison`,
   exiting non-zero when the comparison fails. With neither flag the script just measures and
   prints.
3. **Emit both shapes.** A human table through `out.println`, and the machine result through
   `out.result(json)` so a later script can diff it. Never put JSON through the table path.
4. **Note `uptime`.** Load average changes wall time on this machine by more than most fixes do.
   Record it beside the numbers; `recordBaseline` already stores `os.loadavg()`.
5. **Interleave the arms.** Run A, B, A, B, not all of A then all of B, or a load change during
   the run becomes "the fix".
6. **N >= 5 for any timing metric**, and report min/median/max rather than one number. A single
   sample cannot support a confidence claim at all. Counts (spawns, fs calls) are deterministic
   and N = 1 is enough for them.
7. **CPU time and counts are the primary metrics.** Wall time is the noisy one. See
   [`docs/benchmarks-cpu.md`](../../docs/benchmarks-cpu.md) for the measured evidence.

## Existing trees

- [`clones/`](clones/) — the `tools du` / APFS clone-detection microbenches and their runners.
  Predates these conventions and uses relative imports rather than `@app/benchmark/lib`.
- [`agent-sessions/`](agent-sessions/) — `session-listing.ts` (the session list and each provider's discovery) and
  `read-backward.ts` (`readSessionBackward` on real Claude transcripts, the decision Stop hook's read; `--before
  <checkout>` runs an older commit's code beside the current one, with a check that both read the same entries),
  and `prefix-mark.ts` (the prefix check of the append-only transcript scans, CPU per MB over the largest Claude
  transcripts, every call a cache miss as after an append).
- [`widget/`](widget/) — `snapshot.ts` (one warm widget snapshot over the cached roster, as the resident watch takes
  it; `--dump` writes the snapshot for a parity diff between two commits) and `roster-read.ts` (one widget roster read,
  CPU per read over reads spaced so a live session appends between them). Both, and `prefix-mark.ts`, take
  `--record-run "<the change>"`, which appends the run to the baseline's history ([`baselines/`](baselines/README.md)).
- [`pre-push/`](pre-push/) — `pushed-tip.ts`: what the pre-push hook pays to check the pushed commit in a kept clone
  instead of the files on disk (`--arms setup`: the clean-checkout test, a worktree, a new clone and a moved clone;
  `--arms typecheck`: the typecheck in the clone against the same in a checkout).
- [`transcribe/`](transcribe/) — `speech-runtime.ts`: what half a minute of speech costs with the local Whisper model, by
  how its ONNX session is started (the GPU, CoreML, thread counts, with and without the busy wait). One fresh process per
  arm, and the text of each clip is the check value.
- [`placeholder-check/`](placeholder-check/) — `scan.ts`: one `scripts/ci/placeholder-check.sh` run on this checkout with the
  developer's needle list, the folded scan against one pattern per needle. It fails when the two reports differ.
- [`hub/`](hub/) — `big-session.ts`: what one very large session costs the hub. It answers the calls a selection
  sends (the transcript's last page, sub-agents, the Changes pane, decisions, the agents list, usage rows) through the
  resident server's doors, each in a fresh process (`big-session-child.ts`). `*.stallMs` and `together.maxStallMs`
  are the longest time the server's event loop answered nobody, `together.tailAnswerMs` how long the cheapest call
  waits behind the others, `together.failed` the calls that failed only beside the others. The session is the largest
  Claude transcript on this Mac, or `--session <id>`; `--before <checkout>` runs an older commit's code beside the
  current one. Run it before and after a change to a door, a transcript reader or the session-changes fold.
- [`io/`](io/) — what costs the disk, the CPU and memory without showing in `top`. `watch.ts` samples every process, the ones
  that live for a second too, and ranks the commands by bytes read, bytes written, CPU or memory. `pollers.ts` reads the
  logs of a day and says what was started how often. `polled.ts` runs the commands that apps and mods ask again and again on
  a clone of a large session, first, unchanged, after a new modification time and after one appended line; `--before
  <checkout>` measures an older commit too. Run it after a change to a transcript reader or a cache: "unchanged" and
  "touched" must cost the same, and "appended" nearly the same.
