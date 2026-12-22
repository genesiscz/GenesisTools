---
status: Accepted
date: 2026-12-20
---

# The voice sampler names the window a line offers, and the dominant-stretch rule stays off by default

A transcript line becomes a voice sample (a "clean window") only when every interval of its audio is clean speech of
one voice group. One uncertain interval, or a fraction of a second of a second group, refuses the whole line. On the
five meetings with listening answers the automatic finish gave 52 clean windows to 5,942 lines, while 60 to 75 % of
each recording's measured audio is clean. The refusals were "interval-uncertain" 2,248, "not-single" 2,619 and
"short" 371. In the recording path an "uncertain" interval is a stretch of the line that no detector turn covers,
such as a silent edge or a pause.

The rule lived in `RecordingObservations.observe`, beside the sampler registry, so no sampler could change it, and
nobody had measured how many of the refused lines would be a correct sample.

## Decision

1. **A sampler names the window a line offers as its sample.** `VoiceSampler.offer` takes the line's span, the
   sampler's intervals and the line's one group, and returns a window (a stretch of samples and its voice group) or
   the reason it offers none. The base rule is the rule before this decision: the whole line, when the line is one
   voice group, at least 1.5 s long, and every interval is clean. `exclusive-turn`, `whole-line`, `clean-interior` and
   `bounded-window` keep it.
2. **The clean-window key binds the offered window.** `RecordingInputs` builds the key from the window's seconds. A
   window that is the whole line keeps the line's own seconds, so every key that a whole-line window gave before stays
   the same. A shorter window is converted with the track's clock.
3. **A second sampler, `dominant-stretch`, offers the longest stretch of the line's main voice.** The line's dominant
   group must speak alone for at least 80 % of the line's speech seconds. The stretch joins that group's clean
   intervals across at most 0.3 s of overlap, echo or silence, never across an interval of another group alone, and
   it must be at least 1.5 s long. Its matching windows are those of `exclusive-turn`, so the line embeddings do not
   change. It is registered in the sampler registry, `substitute(mode, { operation: "sample", adapter:
   "dominant-stretch" })` selects it, and `finish.ts run --sample dominant-stretch` replays with it.
4. **The automatic mode keeps `exclusive-turn`.** The new rule accepts 26 times more lines, but it adds wrong-person
   windows on the truth lines (see Results), and the gate for a new default allowed none.
5. **The measurement is committed.** `finish.ts run` writes the sampler's view of every heard line to
   `BENCH/finish/<label>/hearings/<meeting>.json`, and `scripts/benchmarks/meetings/diar/windows.ts` runs any
   sampler's `offer` on those intervals. A window of a truth line is wrong when its voice group belongs to another
   person. A group belongs to the truth person who speaks most of its exclusive seconds on the meeting's truth lines.
   The script reports the lines accepted, the truth lines accepted, the wrong windows, the wrong windows in a group
   whose person holds under two thirds of its truth seconds ("mixed"), and the replay's own count as a check.

## Results

All numbers were measured on the Mac, in the worktree of this change. The dumps come from
`finish.ts run --arm global` at `f3051ddd32` (the default sampler unchanged). The measurement is
`bun scripts/benchmarks/meetings/diar/windows.ts --labels <label> --sweep`.

1. The five answered meetings (rehearsal label `a-et`, `--record as-is`), 5,396 heard lines, 355 truth lines heard.
   The offline count of `exclusive-turn` is 52, equal to the replay's own count, per meeting.
   - `exclusive-turn`: 52 lines accepted, 6 truth lines accepted, 2 wrong (both mixed).
   - `dominant-stretch` (80 %, 1.5 s): 1,365 lines accepted, 148 truth lines accepted, 17 wrong (14 mixed).
   - Per meeting, accepted by the two rules and wrong of the new one: 2026-11-12 14:17: 10 and 292, 1 wrong;
     2026-11-19 16:48: 0 and 0; 2026-11-23 14:24: 13 and 387, 3 wrong; 2026-11-24 15:20: 16 and 246, 13 wrong;
     2026-12-04 20:07: 13 and 440, 0 wrong.
2. The variants on the same dumps (lines accepted, truth lines accepted, wrong, mixed):
   - 70 %: 1.0 s 1,753, 165, 21, 17; 1.5 s 1,517, 159, 21, 17; 2.0 s 1,303, 149, 21, 17.
   - 80 %: 1.0 s 1,574, 153, 17, 14; 1.5 s 1,365, 148, 17, 14; 2.0 s 1,178, 139, 17, 14.
   - 90 %: 1.0 s 1,339, 127, 11, 9; 1.5 s 1,153, 122, 11, 9; 2.0 s 994, 114, 11, 9.
3. The eight ledger meetings (blind label `a-blind-et`), 7,132 heard lines, 406 truth lines heard: `exclusive-turn`
   62 accepted, 6 truth accepted, 2 wrong; `dominant-stretch` 1,805, 160, 17. The three meetings that are not answered
   add 10 and 440 accepted lines and no wrong window.
4. Where the 17 wrong windows of the default stretch fall, listed line by line from the same dumps: 13 are in two
   voice groups of the meeting of 2026-11-24 15:20 whose truth seconds two people share (the first person holds 61 %
   and 50 % of them), and the present rule's 2 wrong windows are in the same two groups. Six of the 17 are on lines where one voice
   group speaks alone, two of them the present rule's own.
5. The meeting of 2026-11-19 16:48 has nobody remote. Its opposite channel is never measured, so all 725 heard lines
   are refused as "opposite-unmeasured" before any sampler rule applies.
6. The rehearsal of the five answered meetings at `f3051ddd32` with the default unchanged (label `a-et`) equals the
   baseline `fold5-mine` line by line: lines without a name 121, guesses 2,242, confirmed 1,243, open questions 121,
   truth 355 right and 4 wrong of 367, changed person-confirmed lines 0. The blind run of eight meetings (label
   `a-blind-et`, `finish.ts score`) equals `blind-fold3`: applied names right 50, wrong 10; guesses right 120, wrong
   23; questions 105.
7. With `--sample dominant-stretch`, the rehearsal (label `a-ds`, at `dbd21cc84e`, the same sampler code) gives
   1,365 clean windows in the replay itself (292, 0, 387, 246 and 440), equal to the offline count, and the same
   names as the baseline line by line: lines without a name 121, guesses 2,242, open questions 121, truth 355 right
   and 4 wrong, changed person-confirmed lines 0. The blind run of eight meetings (label `a-blind-ds`, at
   `3b56478c83`; the last three meetings at `74746b0db7`, which changes one test only) gives 1,805 clean windows in the
   replay, equal to the offline count, and scores like `blind-fold3`: applied names right 50, wrong 10; guesses right
   120, wrong 23; questions 105. No line of the eight meetings changes its disposition or its name.

## Rejected

- **`dominant-stretch` as the automatic default.** The gate was at least five times more lines on the five answered
  meetings, no added wrong-person window on the truth lines, a rehearsal with no changed person-confirmed line and
  at most 4 wrong truth names, and a blind run with at most 10 wrong applied names and 23 wrong guesses. Every
  condition holds except the second: 17 wrong-person windows against the present rule's 2.
- **A looser or a stricter variant.** No variant of share 70, 80 or 90 % and shortest stretch 1.0, 1.5 or 2.0 s keeps
  the wrong windows at the present rule's 2. The fewest are 11, at 90 %, of which 9 are in the two mixed groups.
- **Forgive only silence.** Six of the 17 wrong windows are on lines whose speech is one voice group alone, and four
  of those six are not the present rule's. A rule that accepts a one-voice line with silent edges adds them too.

## Consequences

- The automatic finish behaves as before: the default sampler, its windows and its keys are unchanged (Results 6).
- What blocks the stretch rule is the voice grouping, not the window: most wrong windows lie in groups that hold two
  people, which a sampler cannot see. A purity signal for a group, or voice turns inside a line, would let the rule be
  measured again with the same script.
- A stretch window's key binds the stretch. The voice library still embeds the whole line and checks the key against
  the line's seconds, so a stretch key gives no library sample until the sample cut follows `Hearing.window`. ADR
  0072's consequence ("learning and clean-window selection still require the original strict conditions") holds for
  the default.
- `Hearing` carries report-only fields for the measurement: `window`, `intervals` (with the group ids of `group`) and
  `otherRefusal`.

## Note, 2026-12-22 00:10: the same windows on ear truth

The 17 wrong windows of the results above were counted on ear truth and record truth together, and record truth is
often another person's (ADR [0091](0091-meetings-main-voice-guess-and-ear-truth.md)). The same dumps scored apart, with
a voice group that belongs to the person of its other ear-named lines
(`bun scripts/benchmarks/meetings/diar/windows.ts --labels a-ds`, at `fed3e4ca11` with the ledger of 2026-12-22, five
meetings, 5,396 lines). Accepted, right, wrong and unjudged:

- `exclusive-turn`: ear 2, 2, 0, 0; record 4, 3, 1, 0.
- `dominant-stretch`: ear 55, 55, 0, 0; record 92, 45, 10, 37. Of the record lines whose answer named that line alone:
  14, 11, 0, 3. No variant of `--sweep` has a wrong window on ear truth.

So the window rule is right on every line that a person heard. Result 4 above is withdrawn: the ear-named lines of
each of the four voice groups of 2026-11-24 15:20 (27 lines) name one person, and the "second person" of two groups
came from record lines (`windows.ts --labels a-ds --groups`).

The rule stays off for two other reasons.

- It teaches nothing yet. The voice library embeds the whole line and checks the key against the line's seconds, so a
  stretch that is shorter than its line gives no sample.
- A sample is taken from a line of the record, and 10 of the 55 lines that ear truth can judge carry a wrong name
  (`windows.ts --labels a-ds --samples`). The guard of ADR 0091 leaves 0 wrong where the ear-named lines vote in it.
  Those same lines are the judge, so that 0 proves little. When only the answers vote, as in a meeting that nobody
  checked by ear, 6 of 46 samples are wrong. The gate is 0.

## Note, 2026-12-22 05:18: the rule is on

[ADR 0100](0100-meetings-sample-from-the-clean-part.md) cuts the sample from the offered part and turns
`dominant-stretch` on in the automatic mode. It replaces decision 4 here. A sample of a part supports guesses only.
